import {
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import type { SessionInfo } from "@opencode/client";
import { allowAgentScratch, registerScratch, scratchRules } from "../src/domains/scratch.js";
import { cliVersion } from "./fixtures/cli-host.js";
import { runScenario } from "./fixtures/run-scenario.js";

type Rules = NonNullable<SessionInfo["permissions"]>;
type Rule = Rules[number];

const rule = (action: string, effect: Rule["effect"], resource = "*"): Rule => ({
  action,
  resource,
  effect,
});
const scratch = [...(await scratchRules())];
const temporary = realpathSync(join(tmpdir(), "opencode"));
const [anything, denial] = [rule("*", "allow"), rule("edit", "deny")];
/** A user's own rules for the scratch directory, which are no part of the exception. */
const same = ["*", "**"].map((name) => rule("edit", "allow", join(temporary, name)));
/** A refusal that names what the edit would have changed. */
const naming = (target: string): unknown => expect.stringContaining(target);
const editing = ["read", "write", "edit", "patch", "execute"];
const reading = ["read", "execute"];

test.each<[string, Rules, boolean]>([
  ["OmO's denials", [anything, denial, denial], true],
  ["OpenCode's denial of everything", [rule("*", "deny"), rule("read", "allow"), denial], true],
  ["edits the user allows", [anything, denial, rule("edit", "allow"), denial], true],
  ["a question about another action", [anything, rule("shell", "ask"), denial], true],
  ["a question about edits", [anything, denial, rule("edit", "ask"), denial], false],
  ["a question about everything", [rule("*", "ask"), denial], false],
  ["a denial of some edits", [anything, rule("edit", "deny", "*.env"), denial], false],
])("an agent under %s gets the exception unless the user limits edits", (_name, rules, granted) => {
  expect(allowAgentScratch(rules, scratch)).toEqual(granted ? [...rules, ...scratch] : rules);
});

/** Requests that carry tools. One that offers others than the session's turns loses their cache. */
const requests = ["context", "generate", "compaction"];
const each = <Value>(value: Value): Value[] => requests.map(() => value);

/** omsago's hooks for a session in `directory`, under its agent's rules and then its own. */
async function scratchHooks(
  agent: Rules,
  session: Rules,
  { directory = "/app", project = "/" } = {},
) {
  const hooks = new Map<string, (event: object) => Promise<void>>();
  const hook = async (name: string, handler: (event: object) => Promise<void>) => {
    hooks.set(name, handler);
    return { dispose: async () => undefined };
  };
  const host = {
    location: { directory, project: { directory: project } },
    agent: { list: async () => ({ data: [{ id: "agent", permissions: agent }] }) },
    session: { get: async () => ({ permissions: session }), hook },
    permission: { hook },
  };
  await Reflect.apply(registerScratch, undefined, [host]);
  return hooks;
}

/** What each request offers after the hook, under its agent's rules and then its session's. */
async function offer(
  agent: Rules,
  session: Rules,
  {
    execute = "Use `file(path)` instead of Node's `fs`.",
    ...location
  }: { readonly execute?: string; readonly directory?: string; readonly project?: string } = {},
) {
  const hooks = await scratchHooks(agent, session, location);
  return Promise.all(
    requests.map(async (name) => {
      const tools = Object.fromEntries(editing.map((tool) => [tool, { description: execute }]));
      await hooks.get(name)?.({ sessionID: "session", agent: "agent", tools });
      return {
        tools: Object.keys(tools),
        guided: tools["execute"]?.description.includes(temporary),
      };
    }),
  );
}

test.each<[string, Rules, Rules, string[], boolean]>([
  ["a denial without the exception", [anything, denial], [], editing, false],
  ["an agent OmO keeps from editing", [anything, denial, ...scratch], [], reading, true],
  ["OmO's `task`", [anything, denial, ...scratch, anything], [denial, ...scratch], reading, true],
  ["another agent in such a child", [anything], [denial, ...scratch], reading, true],
  ["edits allowed in OmO's config", [rule("edit", "allow"), ...scratch], [], editing, false],
  ["a user who allows all", [anything, denial, ...scratch, anything], [], editing, false],
  [
    "a user who allows some files",
    [anything, denial, ...scratch, rule("edit", "allow", "docs/*")],
    [],
    editing,
    false,
  ],
  [
    "a user who denies some files",
    [anything, denial, ...scratch, rule("edit", "deny", "*.env")],
    [],
    reading,
    false,
  ],
  [
    "a user who allows the same directory",
    [anything, denial, ...scratch, ...same],
    [],
    editing,
    false,
  ],
  [
    "a user who denies other directories",
    [anything, denial, ...scratch, rule("external_directory", "deny")],
    [],
    reading,
    false,
  ],
])(
  "a request under %s offers the edit tools it would without the exception",
  async (_name, agent, session, tools, guided) => {
    expect(await offer(agent, session)).toEqual(each({ tools, guided }));
  },
);

test("only a request that can write scratch files is told about them", async () => {
  const rules = [anything, denial, ...scratch];
  const quiet = each({ tools: reading, guided: false });
  // Without `full_codemode`, a script has no `file`.
  expect(await offer(rules, [], { execute: "Run JavaScript." })).toEqual(quiet);
  // OpenCode checks a file in the session's directory or project by its relative path.
  expect(await offer(rules, [], { directory: temporary })).toEqual(quiet);
  expect(await offer(rules, [], { directory: "/" })).toEqual(quiet);
  expect(await offer(rules, [], { project: dirname(temporary) })).toEqual(quiet);
  expect(await offer(rules, [], { directory: join(temporary, "app") })).toEqual(
    each({ tools: reading, guided: true }),
  );
});

test("the exception covers scratch files, but no edit that reaches a project through them", async () => {
  using kept = mkdtempDisposableSync(join(temporary, "omsago-kept-"));
  using made = mkdtempDisposableSync(join(tmpdir(), "tmp."));
  using other = mkdtempDisposableSync(join(tmpdir(), "omsago-project-"));
  const project = realpathSync(other.path);
  const at = (path: string) => join(kept.path, path);
  for (const directory of ["clone/.git/worktrees/copy", "copy", "worktree", "opened"])
    mkdirSync(at(directory), { recursive: true });
  const repository = join(project, ".git", "worktrees", "worktree");
  writeFileSync(at("worktree/.git"), `gitdir: ${repository}\n`);
  writeFileSync(at("copy/.git"), "gitdir: ../clone/.git/worktrees/copy\n");
  symlinkSync(project, at("directory"));
  symlinkSync(join(project, "missing.txt"), at("file"));
  symlinkSync("later.txt", at("latest"));
  // OpenCode reads a backslash as a slash, so its rules take what this holds for scratch files too.
  using slashed = mkdtempDisposableSync(`${temporary}\\`);
  symlinkSync(join(project, "a.txt"), join(slashed.path, "link"));
  const opened = { directory: at("opened") };
  // The path macOS reaches its temp directory by, where that differs from the real one.
  const spelled = join(tmpdir(), "opencode", at("opened/a.txt").slice(temporary.length));

  const edit = async (file: string, agent: Rules, session: Rules = [], location = {}) => {
    const hooks = await scratchHooks(agent, session, location);
    const resources = [at("a.txt"), file];
    const event = { sessionID: "session", agent: "agent", action: "edit", resources };
    const evaluated = { ...event, effect: "allow", message: "" };
    await hooks.get("evaluate")?.(evaluated);
    return evaluated;
  };
  const confined = [anything, denial, ...scratch];
  for (const file of [
    join(made.path, "a.txt"),
    at("new/directory/a.txt"),
    at("clone/a.txt"),
    at("copy/a.txt"),
    at("latest"),
  ])
    expect((await edit(file, confined)).effect, file).toBe("allow");
  for (const [file, named, location] of [
    [at("directory/new/a.txt"), join(project, "new", "a.txt")],
    [at("file"), join(project, "missing.txt")],
    [at("worktree/src/a.txt"), repository],
    // OpenCode checks the removal of a worktree as an edit of its directory, and takes any other
    // worktree in there along.
    [at("copy"), at("copy")],
    [kept.path, kept.path],
    [join(slashed.path, "link"), join(project, "a.txt")],
    [spelled, at("opened/a.txt"), opened],
  ] as const) {
    const refused = { effect: "deny", message: naming(named) };
    expect(await edit(file, confined, [], location), file).toMatchObject(refused);
    expect(await edit(file, [anything], [denial, ...scratch], location)).toMatchObject(refused);
    // Without the exception, a user's rule would ask about this one.
    const asked = [anything, denial, rule("edit", "ask")];
    expect((await edit(file, asked, scratch, location)).effect, file).toBe("ask");
    // The user allowed these. A saved approval, as under the first rules, shows only in the effect.
    const asking = [anything, rule("edit", "ask")];
    // The backslash counts as a slash, so this one names every path.
    const paths = rule("edit", "allow", "*\\*");
    for (const rules of [
      asking,
      [...asking, ...same],
      [anything],
      [...confined, anything],
      [...confined, paths],
    ])
      expect((await edit(file, rules, [], location)).effect, file).toBe("allow");
  }
});

test("OmO's read-only agents write scratch files, and other files only where the user allows them", async () => {
  const result = await runScenario("./read-only-agents-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  const denied = "Permission denied: edit";
  expect(JSON.parse(result.stdout)).toEqual({
    runtime: cliVersion(),
    delegated: { scratch: "written", project: denied, elsewhere: denied, guided: true },
    continued: { scratch: "written", project: denied, elsewhere: denied, guided: true },
    displayName: { scratch: "written", project: denied, elsewhere: denied, guided: true },
    renamed: { scratch: "written", project: denied, elsewhere: denied, guided: true },
    opened: { scratch: "written", project: denied, elsewhere: denied, guided: true },
    userAllowed: { scratch: "written", project: "written", elsewhere: "written", guided: false },
    userDenied: { scratch: denied, project: denied, elsewhere: denied, guided: false },
    configDenied: { scratch: denied, project: denied, elsewhere: denied, guided: false },
    parentAsked: { scratch: denied, project: denied, elsewhere: denied, guided: false },
    places: {
      spelled: "written",
      made: "written",
      resolved: "written",
      clone: "written",
      worktree: naming("/workspace/.git/worktrees/worktree"),
      link: naming("/workspace/probe.txt"),
      obsolete: naming("/obsolete"),
      guided: true,
    },
    unrestricted: {
      spelled: "written",
      made: "written",
      resolved: "written",
      clone: "written",
      worktree: "written",
      link: "written",
      obsolete: "removed",
      guided: false,
    },
  });
}, 110_000);
