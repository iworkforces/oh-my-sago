import { expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { finishedTasks, isNotice, unknownNoticeHeaders } from "../src/client/notices.js";
import { omoTaskTtlMs, readOmoConfig, stoppedSince } from "../src/client/omo-files.js";
import { defaultIdleHoldBounds } from "../src/client/sessions.js";
import { omoReturnedHooks, routedLegacyHooks } from "../src/hooks.js";
import { restrictOmoToolPrompt } from "../src/session/omo-tool-prompt.js";
import { retainedNotices } from "../src/toast.js";
import { runScenario } from "./fixtures/run-scenario.js";

interface ConfigCase {
  readonly directory: string;
  readonly env: Readonly<Record<string, string>>;
}

const dispatchOutcome = z.object({
  status: z.string(),
  sent: z.number(),
  http: z.number().optional(),
  reply: z.string().optional(),
  failure: z.object({ message: z.string(), status: z.number().nullable() }).optional(),
});
const omoBundle = z.object({
  taskTtlMs: z.number(),
  reads: z.array(
    z.object({
      disabledHooks: z.array(z.string()),
      taskTtlMs: z.number().nullable(),
      tdd: z.boolean().nullable(),
      agents: z.record(z.string(), z.record(z.string(), z.unknown())),
    }),
  ),
  notices: z.array(z.string()),
  minIdleMs: z.number(),
  toolPrompt: z.string(),
  patchPrompt: z.string(),
  dispatches: z.record(z.string(), z.record(z.string(), dispatchOutcome)),
  staleChecks: z.record(z.string(), z.record(z.string(), z.unknown())),
  hooks: z.array(z.string()),
});

/**
 * Runs the installed OmO's own config reader over the cases, with what else its bundle exposes, how
 * its idle dispatcher reads a bridge's answers to a prompt, and the hooks its factory returns.
 */
async function readWithOmo(root: string, cases: readonly ConfigCase[]) {
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      fileURLToPath(new URL("./fixtures/omo-config-scenario.ts", import.meta.url)),
    ],
    {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { PATH: process.env["PATH"] ?? "", HOME: root, TMPDIR: root },
      stdin: new Blob([JSON.stringify(cases)]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode, stderr).toBe(0);
  return omoBundle.parse(JSON.parse(stdout));
}

/** The details of the warnings logged while `run` runs, which the console doesn't show. */
function warningsDuring(run: () => void): unknown[] {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    run();
    return warn.mock.calls.map(([, details]: unknown[]) => details);
  } finally {
    warn.mockRestore();
  }
}

function writeConfig(directory: string, name: string, config: string): void {
  mkdirSync(join(directory, ".omo"), { recursive: true });
  writeFileSync(join(directory, ".omo", name), config);
}

function disabledHooks(directory: string, env: Readonly<Record<string, string>>): string[] {
  return [...readOmoConfig(directory, env).disabledHooks].sort();
}

/** The user's config file and projects' across profiles, with a symlinked one OmO leaves out. */
function nestedConfigs(root: string): { home: string; outer: string; inner: string } {
  const home = join(root, "home");
  const outer = join(root, "projects", "outer");
  const inner = join(outer, "inner");
  writeConfig(
    home,
    "omo.jsonc",
    '\uFEFF{\n  // the user\'s\n  "[opencode]": { "disabled_hooks": ["user-hook", 1,], "background_task": { "taskTtlMs": 600000 } },\n  "disabled_hooks": ["root-hook"],\n}',
  );
  writeConfig(
    outer,
    "omo.json",
    JSON.stringify({
      "[opencode]": { disabled_hooks: ["opencode-hook"], background_task: { taskTtlMs: "slow" } },
      "[codex]": { disabled_hooks: ["codex-hook"] },
      profiles: {
        work: {
          disabled_hooks: ["profile-root-hook"],
          "[opencode]": {
            disabled_hooks: ["profile-opencode-hook"],
            background_task: { taskTtlMs: 7_200_000 },
          },
        },
        other: { "[opencode]": { disabled_hooks: ["other-hook"] } },
      },
    }),
  );
  writeConfig(
    join(root, "projects"),
    "omo.json",
    JSON.stringify({ "[opencode]": { disabled_hooks: ["above-hook"] } }),
  );
  const linked = join(root, "linked");
  writeConfig(
    linked,
    "omo.json",
    JSON.stringify({ "[opencode]": { disabled_hooks: ["linked-hook"] } }),
  );
  mkdirSync(inner, { recursive: true });
  symlinkSync(join(linked, ".omo"), join(inner, ".omo"));
  return { home, outer, inner };
}

/** Config files OmO's parser rejects though Bun's reads them, and one too far up for OmO. */
function brokenConfigs(root: string): { home: string; deep: string } {
  const hooks = (hook: string) => JSON.stringify({ "[opencode]": { disabled_hooks: [hook] } });
  const home = join(root, "home");
  const top = join(root, "top");
  const first = join(top, "d");
  const deep = join(first, ...Array.from({ length: 255 }, () => "d"));
  writeConfig(home, "omo.jsonc", '{ "[opencode]": { "disabled_hooks": [\'quoted-hook\'] } }');
  writeConfig(top, "omo.json", hooks("far-hook"));
  writeConfig(first, "omo.json", hooks("kept-hook"));
  writeConfig(
    join(first, "d"),
    "omo.jsonc",
    '{ "[opencode]": { "disabled_hooks": ["hex-hook"] }, "size": 0x10 }',
  );
  writeConfig(deep, "omo.json", `${hooks("extra-hook")}}`);
  return { home, deep };
}

/** A queue wait a later file drops, beside settings OmO drops as invalid. */
function mixedConfigs(root: string): { home: string; project: string } {
  const home = join(root, "home");
  const outer = join(root, "outer");
  const project = join(outer, "project");
  writeConfig(
    home,
    "omo.json",
    JSON.stringify({
      "[opencode]": { disabled_hooks: ["user-hook"], background_task: { taskTtlMs: 7_200_000 } },
    }),
  );
  writeConfig(
    outer,
    "omo.json",
    JSON.stringify({
      categories: 5,
      "[opencode]": {
        disabled_hooks: ["sibling-hook"],
        background_task: { defaultConcurrency: 2, taskTtlMs: 1000 },
      },
      profiles: { work: 5 },
    }),
  );
  writeConfig(
    project,
    "omo.json",
    JSON.stringify({
      "[opencode]": { disabled_hooks: "solo-hook" },
      profiles: { work: { "[opencode]": ["listed-hook"] } },
    }),
  );
  return { home, project };
}

/** `sisyphus_agent` sections in the user's file and its profile, and in nested projects' files. */
function tddConfigs(root: string) {
  const section = (value: unknown) => JSON.stringify({ "[opencode]": { sisyphus_agent: value } });
  const home = join(root, "home");
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  const dropped = join(inner, "dropped");
  const scalar = join(inner, "scalar");
  const kept = join(inner, "kept");
  const reserved = join(inner, "reserved");
  const unsafe = join(outer, "unsafe");
  writeConfig(
    home,
    "omo.json",
    JSON.stringify({
      "[opencode]": { sisyphus_agent: { tdd: false } },
      profiles: {
        work: { "[opencode]": { sisyphus_agent: { replace_plan: true } } },
        prototype: { "[opencode]": { sisyphus_agent: { tdd: true } } },
      },
    }),
  );
  writeConfig(
    outer,
    "omo.json",
    JSON.stringify({
      sisyphus_agent: { tdd: false },
      "[opencode]": { sisyphus_agent: { planner_enabled: true } },
    }),
  );
  writeConfig(inner, "omo.json", section({ tdd: false, planner_enabled: "yes" }));
  writeConfig(dropped, "omo.json", section({ tdd: "no" }));
  writeConfig(scalar, "omo.json", section(5));
  writeConfig(kept, "omo.json", section({ tdd: "no", note: "kept" }));
  writeConfig(reserved, "omo.json", section({ tdd: "no", prototype: true }));
  // Below `outer`, whose section leaves tdd on: JSON's `__proto__` gives the parsed section a
  // prototype, and OmO keeps the section's own entries.
  writeConfig(unsafe, "omo.json", '{"[opencode]":{"sisyphus_agent":{"tdd":false,"__proto__":[]}}}');
  return { home, outer, inner, dropped, scalar, kept, reserved, unsafe };
}

/** Agents denied edits in each place OmO reads agents from, and in values it drops or overrides. */
function agentConfigs(root: string) {
  const deny = { permission: { edit: "deny" } };
  const home = join(root, "home");
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  writeConfig(
    home,
    "omo.json",
    JSON.stringify({
      agents: { explore: deny, oracle: { tools: { write: false } }, metis: deny },
      "[opencode]": {
        agents: {
          Momus: { permission: { "*": "deny" } },
          atlas: { permission: { edit: "ask", bash: "deny" }, tools: { edit: false } },
          prometheus: { permission: { edit: "no" }, tools: { write: "false" } },
        },
      },
      profiles: {
        work: { agents: { atlas: { permission: { apply_patch: "deny" } } } },
        play: { "[opencode]": { agents: { explore: { permission: { edit: "allow" } } } } },
      },
    }),
  );
  // OmO keeps the user's denials, whichever level of its file a project allows the edits on.
  writeConfig(
    outer,
    "omo.json",
    JSON.stringify({
      agents: {
        oracle: { permission: { write: "allow" } },
        Momus: { permission: { "*": "allow" } },
      },
      "[opencode]": {
        agents: { metis: { permission: { edit: "ask" } }, hephaestus: deny, librarian: deny },
      },
    }),
  );
  const allow = { permission: { edit: "allow" } };
  writeConfig(
    inner,
    "omo.json",
    JSON.stringify({ "[opencode]": { agents: { metis: deny, librarian: allow } } }),
  );
  return { home, outer, inner };
}
test("OmO's disabled hooks add up across its config files' opencode blocks and the profile's", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-config-"));
  const root = realpathSync(fixture.path);
  const { home, outer, inner } = nestedConfigs(root);

  expect(readOmoConfig(inner, { HOME: home, OMO_PROFILE: "work" })).toEqual({
    disabledHooks: new Set(["user-hook", "above-hook", "opencode-hook", "profile-opencode-hook"]),
    taskTtlMs: 7_200_000,
    tdd: true,
    editDenials: new Set(),
  });
  const otherProfile = { HOME: home, OPENCODE_CONFIG_DIR: join(root, "profiles", "other") };
  expect(disabledHooks(inner, otherProfile)).toEqual([
    "above-hook",
    "opencode-hook",
    "other-hook",
    "user-hook",
  ]);
  // OmO's own wait applies unless a config file sets a longer one.
  expect(readOmoConfig(inner, otherProfile).taskTtlMs).toBe(omoTaskTtlMs);
  // OmO reads the home directory's file as the user's, and looks for no project's above it.
  expect(disabledHooks(inner, { HOME: outer })).toEqual(["opencode-hook"]);
});

test("OmO skips a config file its parser rejects, and looks for a project's 256 directories up", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-broken-"));
  const root = realpathSync(fixture.path);
  const { home, deep } = brokenConfigs(root);

  expect(disabledHooks(deep, { HOME: home })).toEqual(["kept-hook"]);
});

test("OmO's last sisyphus_agent section decides tdd, which is on unless it says false", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-tdd-"));
  const root = realpathSync(fixture.path);
  const { home, outer, inner, dropped, scalar, kept, reserved, unsafe } = tddConfigs(root);
  const tdd = (directory: string, env: Readonly<Record<string, string>> = { HOME: home }) =>
    readOmoConfig(directory, env).tdd;

  expect(tdd(home)).toBe(false);
  // A later section without `tdd` turns it back on; one outside `[opencode]` counts for nothing.
  expect(tdd(outer)).toBe(true);
  expect(tdd(inner)).toBe(false);
  // OmO drops a section left with no valid flag, and keeps one that holds anything else.
  expect(tdd(dropped)).toBe(false);
  expect(tdd(scalar)).toBe(false);
  expect(tdd(kept)).toBe(true);
  // OmO strips keys such as `prototype` as it loads a file: they keep no section and no profile.
  expect(tdd(reserved)).toBe(false);
  expect(tdd(home, { HOME: home, OMO_PROFILE: "prototype" })).toBe(false);
  expect(tdd(unsafe)).toBe(false);
  // The selected profile's blocks come after every file's own.
  expect(tdd(inner, { HOME: home, OMO_PROFILE: "work" })).toBe(true);
  const bare = join(root, "bare");
  expect(tdd(bare, { HOME: bare })).toBe(true);
});

test("an agent OmO's config denies edits is known from every place OmO reads agents from", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-agents-"));
  const root = realpathSync(fixture.path);
  const { home, outer, inner } = agentConfigs(root);
  const denied = (directory: string, env: Readonly<Record<string, string>> = {}) =>
    [...readOmoConfig(directory, { HOME: home, ...env }).editDenials].sort();

  // The user's own entries: `ask` wins over the tool switched off, and OmO drops an unknown value.
  expect(denied(home)).toEqual(["explore", "metis", "momus", "oracle"]);
  // A project adds denials, and one nearer the directory can lift those, but never the user's.
  const own = denied(home);
  expect(denied(outer)).toEqual([...own, "hephaestus", "librarian"].sort());
  expect(denied(inner)).toEqual([...own, "hephaestus"].sort());
  expect(denied(home, { OMO_PROFILE: "work" })).toContain("atlas");
  expect(denied(home, { OMO_PROFILE: "play" })).not.toContain("explore");
});

test("omsago reads OmO's config files as the installed OmO does", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-reader-"));
  const root = realpathSync(fixture.path);
  const nested = nestedConfigs(join(root, "nested"));
  const broken = brokenConfigs(join(root, "broken"));
  const mixed = mixedConfigs(join(root, "mixed"));
  const tdd = tddConfigs(join(root, "tdd"));
  const agents = agentConfigs(join(root, "agents"));
  const agentDir = join(root, "custom-agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "settings.jsonc"), '{ "contextFiles": { "agentDirOnly": true } }');
  writeFileSync(
    join(agentDir, "omo.json"),
    JSON.stringify({
      "[opencode]": {
        disabled_hooks: ["background-notification", "todo-description-override"],
        background_task: { taskTtlMs: 3_000_000 },
      },
    }),
  );
  const cases: ConfigCase[] = [
    { directory: nested.inner, env: { HOME: nested.home } },
    { directory: nested.inner, env: { HOME: nested.home, OMO_PROFILE: "work" } },
    { directory: nested.inner, env: { HOME: nested.home, OCX_PROFILE: "work" } },
    {
      directory: nested.inner,
      env: { HOME: nested.home, OPENCODE_CONFIG_DIR: join(root, "profiles", "other") },
    },
    { directory: nested.inner, env: { HOME: nested.outer } },
    { directory: broken.deep, env: { HOME: broken.home } },
    { directory: mixed.project, env: { HOME: mixed.home, OMO_PROFILE: "work" } },
    ...[
      tdd.home,
      tdd.outer,
      tdd.inner,
      tdd.dropped,
      tdd.scalar,
      tdd.kept,
      tdd.reserved,
      tdd.unsafe,
    ].map((directory) => ({ directory, env: { HOME: tdd.home } })),
    { directory: tdd.inner, env: { HOME: tdd.home, OMO_PROFILE: "work" } },
    { directory: tdd.home, env: { HOME: tdd.home, OMO_PROFILE: "prototype" } },
    ...[agents.home, agents.outer, agents.inner].flatMap((directory) =>
      [{}, { OMO_PROFILE: "work" }, { OMO_PROFILE: "play" }].map((env) => ({
        directory,
        env: { HOME: agents.home, ...env },
      })),
    ),
    { directory: nested.inner, env: { HOME: nested.home, OMO_CODING_AGENT_DIR: agentDir } },
    {
      directory: nested.inner,
      env: {
        HOME: nested.home,
        SENPI_CODING_AGENT_DIR: agentDir,
        PI_CONTEXT_FILES_AGENT_DIR_ONLY: "yes",
      },
    },
    {
      directory: nested.inner,
      env: {
        HOME: nested.home,
        OMO_CODING_AGENT_DIR: agentDir,
        OMO_CONTEXT_FILES_AGENT_DIR_ONLY: "off",
      },
    },
  ];
  const { taskTtlMs: omoDefault, reads: theirs } = await readWithOmo(root, cases);
  const ours = cases.map(({ directory, env }) => readOmoConfig(directory, env));

  expect(ours.map((config) => [...config.disabledHooks].sort())).toEqual(
    theirs.map((config) => config.disabledHooks),
  );
  expect(theirs.map((config) => config.taskTtlMs)).toContain(7_200_000);
  // OmO's task prompts take TDD as on unless its config says otherwise.
  expect(ours.map((config) => config.tdd)).toEqual(theirs.map((config) => config.tdd ?? true));
  expect(theirs.map((config) => config.tdd)).toContain(false);
  const editKeys = ["*", "edit", "write", "patch", "apply_patch"];
  expect(ours.map((config) => [...config.editDenials].sort())).toEqual(
    theirs.map(({ agents: read }) =>
      Object.entries(read)
        .filter(([, permission]) => editKeys.some((key) => permission[key] === "deny"))
        .map(([name]) => name.toLowerCase())
        .sort(),
    ),
  );
  expect(ours.slice(-3).map(({ taskTtlMs }) => taskTtlMs)).toEqual([
    3_000_000,
    3_000_000,
    omoTaskTtlMs,
  ]);
  // omsago may let a launch wait longer than OmO lets its task wait, never shorter.
  const waits = ours.map((config, index) => ({
    ours: config.taskTtlMs,
    omo: theirs[index]?.taskTtlMs ?? omoDefault,
  }));
  expect(waits.filter((wait) => wait.ours < wait.omo)).toEqual([]);
}, 60_000);

test("omsago knows every header of the installed OmO's notices and waits as long for an idle", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-notices-"));
  const { notices, minIdleMs } = await readWithOmo(realpathSync(fixture.path), []);

  expect(notices.length).toBeGreaterThan(0);
  expect(notices.filter((notice) => !isNotice(notice))).toEqual([]);
  expect(notices.flatMap(unknownNoticeHeaders)).toEqual([]);
  // Each notice names the task that ended by its id, which releases the child running it.
  expect(notices.filter((notice) => finishedTasks(notice).length === 0)).toEqual([]);
  expect(minIdleMs).toBe(defaultIdleHoldBounds.minTaskMs);
}, 60_000);

test("the routed hooks omsago expects OmO to return are the ones the installed OmO returns", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-hooks-"));
  const { hooks } = await readWithOmo(realpathSync(fixture.path), []);

  // Hooks OmO returns that omsago does not route, such as the ones in `unsupportedLegacyHooks`,
  // are no part of the baseline.
  const routed = new Set(hooks.filter((hook) => routedLegacyHooks.has(hook)));
  const baseline = {
    omoReturnsButBaselineLacks: [...routed].filter((hook) => !omoReturnedHooks.has(hook)).sort(),
    baselineHasButOmoDoesNotReturn: [...omoReturnedHooks]
      .filter((hook) => !routed.has(hook))
      .sort(),
  };
  expect(
    baseline,
    `omoReturnedHooks in src/hooks.ts differs from the routed hooks the installed OmO returns. Update it, and the OmO version its comment names, together with the qualified OmO version.`,
  ).toEqual({ omoReturnsButBaselineLacks: [], baselineHasButOmoDoesNotReturn: [] });
}, 60_000);

test("OmO's cached tool inventory is filtered for each request", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-tools-"));
  const { toolPrompt } = await readWithOmo(realpathSync(fixture.path), []);
  expect(toolPrompt).toContain("- patch: Apply a patch.");
  expect(toolPrompt).toContain("- edit: Edit a file.");
  // The installed OmO's inventory is what this build reads, so filtering it reports no drift.
  const warnings = warningsDuring(() => {
    const patch = restrictOmoToolPrompt(toolPrompt, new Set(["patch", "grep"]));
    expect(patch).toContain("- patch: Apply a patch.");
    expect(patch).toContain("- grep: Search content.");
    expect(patch).not.toContain("- edit: Edit a file.");
    expect(patch).toContain("Use `patch` for ALL file edits and creations");
    const edit = restrictOmoToolPrompt(toolPrompt, new Set(["edit", "write"]));
    expect(edit).toContain("- edit: Edit a file.");
    expect(edit).toContain("- write: Write a file.");
    expect(edit).not.toContain("- patch: Apply a patch.");
    expect(edit).not.toContain("Specialized search available this turn:");
    const denied = restrictOmoToolPrompt(toolPrompt, new Set());
    expect(denied).not.toContain("## Available Tools");
    expect(denied).not.toContain("for ALL file edits and creations");
    expect(denied).toContain("Fixture agent role.");
  });
  expect(warnings).toEqual([]);
}, 60_000);

const fileOperations = "## File operations";
const advice = {
  edit: (tool: string) => `Use \`${tool}\` for ALL file edits and creations.`,
  reread: (tool: string) => `Do not re-read a file immediately after a successful \`${tool}\`;`,
  read: "Use `read` for ALL file inspection.",
  grep: "For text or filename search, use the `grep` tool",
  specialized: "Specialized search available this turn: `grep`.",
};

test("OmO's patch advice names the patch tool OpenCode offers and its re-read advice goes with it", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-patch-"));
  const { patchPrompt } = await readWithOmo(realpathSync(fixture.path), []);
  // The installed OmO says each of these before the filter changes it.
  expect(patchPrompt).toContain(advice.edit("apply_patch"));
  expect(patchPrompt).toContain(advice.reread("apply_patch"));
  expect(patchPrompt).toContain("- apply_patch: Apply a patch.");
  const warnings = warningsDuring(() => {
    const filter = (...offered: string[]) => restrictOmoToolPrompt(patchPrompt, new Set(offered));
    const patch = filter("patch");
    expect(patch).toContain(advice.edit("patch"));
    expect(patch).toContain(advice.reread("patch"));
    expect(patch).not.toContain("apply_patch");
    const applyPatch = filter("apply_patch");
    expect(applyPatch).toContain(advice.edit("apply_patch"));
    expect(applyPatch).toContain(advice.reread("apply_patch"));
    expect(applyPatch).toContain("- apply_patch: Apply a patch.");
    for (const editing of [patch, applyPatch]) {
      expect(editing).toContain(fileOperations);
      expect(editing).not.toContain(advice.read);
      expect(editing).not.toContain(advice.grep);
    }
    const neither = filter("read", "grep");
    expect(neither).not.toContain("apply_patch");
    expect(neither).not.toContain("for ALL file edits and creations");
    expect(neither).not.toContain("Do not re-read a file immediately");
    expect(neither).toContain(advice.read);
    expect(neither).toContain("- read: Read a file.");
  });
  expect(warnings).toEqual([]);
}, 60_000);

test("OmO's inspection and search advice goes with the read and grep tools OpenCode offers", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-inspect-"));
  const { patchPrompt } = await readWithOmo(realpathSync(fixture.path), []);
  for (const line of [advice.read, advice.grep, advice.specialized])
    expect(patchPrompt).toContain(line);
  expect(patchPrompt).toContain("- read: Read a file.");
  expect(patchPrompt).toContain("- grep: Search content.");
  const warnings = warningsDuring(() => {
    const filter = (...offered: string[]) =>
      restrictOmoToolPrompt(patchPrompt, new Set(["apply_patch", ...offered]));
    const read = filter("read");
    expect(read).toContain(advice.read);
    expect(read).toContain("- read: Read a file.");
    for (const line of [advice.grep, advice.specialized, "- grep:", "### Search"])
      expect(read).not.toContain(line);
    const grep = filter("grep");
    expect(grep).toContain(advice.grep);
    expect(grep).toContain(advice.specialized);
    expect(grep).toContain("- grep: Search content.");
    for (const line of [advice.read, "- read:"]) expect(grep).not.toContain(line);
    const neither = filter();
    for (const line of [advice.read, advice.grep, advice.specialized, "- read:", "- grep:"])
      expect(neither).not.toContain(line);
    // The patch advice keeps its heading whichever of the two stays.
    for (const kept of [read, grep, neither]) {
      expect(kept).toContain(fileOperations);
      expect(kept).toContain(advice.edit("apply_patch"));
    }
  });
  expect(warnings).toEqual([]);
}, 60_000);

test("an offer with no file tool leaves no file-operations heading and prose outside OmO's frame as written", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-no-files-"));
  const { patchPrompt } = await readWithOmo(realpathSync(fixture.path), []);
  const section = /^## File operations\n[\s\S]*?(?=^<)/m.exec(patchPrompt)?.[0] ?? "";
  expect(section).toContain(advice.edit("apply_patch"));
  const heading = "## Available Tools";
  const start = patchPrompt.indexOf(heading);
  const inventory = patchPrompt.slice(start, patchPrompt.indexOf("\n## ", start) + 1);
  const specialized = patchPrompt.split("\n").filter((line) => line.startsWith(advice.specialized));
  expect(specialized).toHaveLength(1);
  // The same advice in text no OmO frame holds is the user's own, whatever OpenCode offers.
  const warnings = warningsDuring(() => {
    const restricted = restrictOmoToolPrompt(`${section}${patchPrompt}`, new Set());
    expect(restricted.startsWith(section)).toBe(true);
    expect(restricted.endsWith("Fixture agent role.")).toBe(true);
    const frame = restricted.slice(section.length);
    for (const gone of [fileOperations, heading, advice.read, advice.grep, advice.specialized])
      expect(frame).not.toContain(gone);
    // Every other line OmO wrote stays.
    const dropped = new Set([...inventory.split("\n"), ...section.split("\n"), ...specialized]);
    expect(
      patchPrompt
        .split("\n")
        .filter((line) => line !== "" && !dropped.has(line) && !frame.includes(line)),
    ).toEqual([]);
  });
  expect(warnings).toEqual([]);
}, 60_000);

test("an inventory OmO lists in a form this build doesn't read reports drift once and stays as is", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-tools-drift-"));
  const { toolPrompt } = await readWithOmo(realpathSync(fixture.path), []);
  const heading = "## Available Tools";
  const start = toolPrompt.indexOf(heading);
  const inventory = toolPrompt.slice(start, toolPrompt.indexOf("\n## ", start) + 1);
  const offered = new Set(["patch"]);
  // OmO lists `(none)` when it has no tools, and a request without OmO's frame, such as a title
  // request, isn't OmO's inventory.
  const empty = toolPrompt.replace(inventory, `${heading}\n\n(none)\n\n`);
  const quiet = warningsDuring(() => {
    expect(restrictOmoToolPrompt(empty, offered)).toContain(`${heading}\n\n(none)\n`);
    expect(restrictOmoToolPrompt(inventory, offered)).toBe(inventory);
  });
  expect(quiet).toEqual([]);

  const regrouped = inventory.replace("### Search\n", "### Fixture Group\n");
  expect(regrouped).not.toBe(inventory);
  const drifted = toolPrompt.replace(inventory, regrouped);
  const reported = warningsDuring(() => {
    expect(restrictOmoToolPrompt(drifted, offered)).toContain(regrouped);
    expect(restrictOmoToolPrompt(drifted, offered)).toContain(regrouped);
  });
  expect(reported).toEqual([{ contract: "tool inventory", anchor: heading }]);
  const { notices } = await retainedNotices();
  expect(notices.filter(({ noticeID }) => noticeID === "contract\ntool inventory")).toHaveLength(1);
}, 60_000);

test("a tool group OmO adds after the known ones reports drift once and stays as is", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-tools-group-"));
  const { toolPrompt } = await readWithOmo(realpathSync(fixture.path), []);
  const heading = "## Available Tools";
  const start = toolPrompt.indexOf(heading);
  const inventory = toolPrompt.slice(start, toolPrompt.indexOf("\n## ", start) + 1);
  const offered = new Set(["patch"]);
  const filtered = restrictOmoToolPrompt(toolPrompt, offered);
  // A heading in another section of OmO's frame is not a tool group, whatever follows the inventory.
  const elsewhere = toolPrompt.replace(
    inventory,
    `${inventory}## Fixture Rules\n\n### Fixture Rule\n- Keep.\n\n`,
  );
  expect(elsewhere).not.toBe(toolPrompt);
  const quiet = warningsDuring(() => {
    expect(restrictOmoToolPrompt(elsewhere, offered)).toContain("### Fixture Rule\n- Keep.\n");
  });
  expect(quiet).toEqual([]);

  const group = "### Fixture Group\n- fixture: A tool in a group this build does not know.\n\n";
  const drifted = toolPrompt.replace(inventory, `${inventory}${group}`);
  expect(drifted).not.toBe(toolPrompt);
  const reported = warningsDuring(() => {
    // The known groups are filtered as before, and the unknown one stays as OmO wrote it.
    for (let repeat = 0; repeat < 2; repeat++)
      expect(restrictOmoToolPrompt(drifted, offered).replace(group, "")).toBe(filtered);
    expect(restrictOmoToolPrompt(drifted, offered)).toContain(group);
  });
  expect(reported).toEqual([{ contract: "tool inventory group", anchor: heading }]);
  const { notices } = await retainedNotices();
  expect(
    notices.filter(({ noticeID }) => noticeID === "contract\ntool inventory group"),
  ).toHaveLength(1);
}, 60_000);

test("OmO's idle dispatcher fails a prompt the bridge refuses through the client omsago hands it", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-dispatch-"));
  const { dispatches } = await readWithOmo(realpathSync(fixture.path), []);
  const dispatched = (http: number, reply?: string) => ({
    status: "dispatched",
    sent: 1,
    http,
    ...(reply === undefined ? {} : { reply }),
  });
  const failed = (message: string, status: number) => ({
    status: "failed",
    sent: 1,
    failure: { message, status },
  });
  const missing = "Unknown model omsago-test/missing";
  expect(dispatches).toEqual({
    // The SDK resolves a refusal with its error response, which the dispatcher counts as sent.
    ordinary: {
      malformed: dispatched(400),
      "unknown model": dispatched(404),
      admitted: dispatched(204),
      completed: dispatched(200, "msg_reply"),
      "refused reply": dispatched(404),
    },
    // The client OmO gets rejects it with the refusal's status and message, and still counts an
    // admission and a reply as sent. Every send reaches the bridge once.
    omo: {
      malformed: failed("Invalid prompt body", 400),
      "unknown model": failed(missing, 404),
      admitted: dispatched(204),
      completed: dispatched(200, "msg_reply"),
      "refused reply": failed(missing, 404),
    },
  });
}, 60_000);

// OmO calls the SDK's `session.get` apart from its session, where the SDK's own method throws, and
// takes the error for a session it cannot judge. So no busy session ever counted as stale.
test("OmO ends a background task that went silent through the client omsago hands it", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-stale-"));
  const { staleChecks } = await readWithOmo(realpathSync(fixture.path), []);
  const kept = (...requests: string[]) => ({
    status: "running",
    requests,
    released: 0,
    notified: 0,
  });
  expect(staleChecks).toEqual({
    ordinary: { silent: kept(), active: kept() },
    omo: {
      silent: {
        status: "cancelled",
        requests: ["GET /session/ses_omo_silent", "POST /session/ses_omo_silent/abort"],
        released: 1,
        notified: 1,
      },
      active: kept("GET /session/ses_omo_active"),
    },
  });
}, 60_000);

// OpenCode imports an update while the running version still serves, and closes that one before it
// sets the update up. What loads only during setup leaves OmO's agents missing for that long.
test("omsago's module loads OmO, before OpenCode sets omsago up", async () => {
  const result = await runScenario("./omo-entry-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
});

let noticeScenario: Promise<z.infer<typeof noticeReceipt>> | undefined;
const noticeReceipt = z.strictObject({
  absent: z.array(z.string()),
  unreadable: z.array(z.boolean()),
  others: z.array(z.string()),
  result: z.string(),
  execute: z.string(),
  edit: z.string(),
});
const installedNotices = (): Promise<z.infer<typeof noticeReceipt>> =>
  (noticeScenario ??= runScenario("./omo-notices-scenario.ts").then((result) => {
    expect(result.exitCode, result.stderr).toBe(0);
    return noticeReceipt.parse(JSON.parse(result.stdout));
  }));

test("OmO reports a skill folder it cannot read, and none that is simply not there", async () => {
  const { absent, unreadable, others } = await installedNotices();
  expect(absent).toEqual([]);
  expect(unreadable).toEqual([true, true]);
  expect(others).toEqual([]);
}, 60_000);

// OpenCode runs no call whose arguments it cannot parse, so a result that mentions invalid JSON is
// never about the call.
test("OmO doesn't tell the model to resend a call whose result mentions invalid JSON", async () => {
  const { result, execute, edit } = await installedNotices();
  expect({ execute, edit }).toEqual({ execute: result, edit: result });
}, 60_000);

test("OmO's continuation marker tells whether its guard stopped a session since a time", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "omsago-omo-marker-"));
  const directory = realpathSync(fixture.path);
  const markers = join(directory, ".omo", "run-continuation");
  mkdirSync(markers, { recursive: true });
  const at = Date.now();
  const marker = (state: string) =>
    JSON.stringify({ sources: { stop: { state, updatedAt: new Date(at).toISOString() } } });
  writeFileSync(join(markers, "ses_stopped.json"), marker("stopped"));
  writeFileSync(join(markers, "ses_cleared.json"), marker("idle"));

  expect(stoppedSince(directory, "ses_stopped", at)).toBe(true);
  expect(stoppedSince(directory, "ses_stopped", at + 1)).toBe(false);
  expect(stoppedSince(directory, "ses_cleared", at)).toBe(false);
  expect(stoppedSince(directory, "ses_unmarked", at)).toBe(false);
});
