import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type ParseError, parse } from "jsonc-parser";
import type { OhMyOpenCodeConfig } from "oh-my-opencode";
import { z } from "zod";
import { matches, nativeAction } from "../domains/permissions.js";
import { driftedContract } from "../drift.js";
import { NativeAction, PermissionEffect, permissionEffects } from "../enums.js";

const omoConfigKey = {
  Profiles: "profiles",
  OpenCode: "[opencode]",
  DisabledHooks: "disabled_hooks" satisfies keyof OhMyOpenCodeConfig,
  BackgroundTask: "background_task" satisfies keyof OhMyOpenCodeConfig,
  TaskTtlMs: "taskTtlMs" satisfies keyof NonNullable<OhMyOpenCodeConfig["background_task"]>,
  SisyphusAgent: "sisyphus_agent" satisfies keyof OhMyOpenCodeConfig,
  Tdd: "tdd" satisfies keyof SisyphusAgentConfig,
  Agents: "agents" satisfies keyof OhMyOpenCodeConfig,
  Tools: "tools" satisfies keyof AgentOverride,
  Permission: "permission" satisfies keyof AgentOverride,
} as const;

/** Keys OmO strips from every level of a config file as it loads the file. */
const strippedKeys: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
type SisyphusAgentConfig = NonNullable<OhMyOpenCodeConfig["sisyphus_agent"]>;
type AgentOverride = NonNullable<NonNullable<OhMyOpenCodeConfig["agents"]>[string]>;
/** The flags of OmO's `sisyphus_agent` section, each of which OmO drops unless it is a boolean. */
const sisyphusFlags: ReadonlySet<string> = new Set([
  "disabled",
  "default_builder_enabled",
  "planner_enabled",
  "replace_plan",
  "tdd",
] satisfies (keyof SisyphusAgentConfig)[]);

const configObject = z.record(z.string(), z.unknown());
const effectName = z.enum(permissionEffects);
const hookList = z.array(z.unknown());
/** OmO's record of a session's continuation, where its stop guard notes each stop. */
const continuationMarker = z.object({
  sources: z.object({ stop: z.object({ state: z.string(), updatedAt: z.string() }).optional() }),
});
/** OmO takes its config profile from an OpenCode config directory under `profiles/<name>`. */
const profileDirectory = /(?:^|[\\/])profiles[\\/]([^\\/]+)[\\/]*$/;
/** OmO's default `TASK_TTL_MS`, also the minimum retention period for orphaned launches. */
export const omoTaskTtlMs: number = 30 * 60_000;
/** OmO looks for a project's config file in at most this many directories, from the project's up. */
const projectDepth = 256;

function configRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = configObject.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * A parsed value as OmO rebuilds it while loading a config file: each object from its own entries,
 * without the keys OmO strips, so a JSON `__proto__` key leaves no prototype behind.
 */
function ownEntries(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => ownEntries(entry));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !strippedKeys.has(key))
      .map(([key, entry]) => [key, ownEntries(entry)]),
  );
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    // OmO skips a project's config path it cannot inspect, as it does a symlink.
    return true;
  }
}

/** A directory's OmO config file; OmO skips a project's that is, or sits in, a symlink. */
function configFile(omo: string, project: boolean): string | undefined {
  if (project && isSymlink(omo)) return undefined;
  return ["omo.jsonc", "omo.json"]
    .map((name) => join(omo, name))
    .find((path) => existsSync(path) && !(project && isSymlink(path)));
}

function userConfigDir(home: string, env: NodeJS.ProcessEnv): string {
  const prefixes = ["OMO", "SENPI", "PI"];
  const configured = prefixes
    .map((prefix) => env[`${prefix}_CODING_AGENT_DIR`]?.trim())
    .find(Boolean);
  if (configured === undefined || configured === "") return join(home, ".omo");
  const agentDir = resolve(configured);
  for (const prefix of prefixes) {
    const flag = env[`${prefix}_CONTEXT_FILES_AGENT_DIR_ONLY`]?.trim().toLowerCase();
    if (flag !== undefined && ["1", "true", "yes", "on"].includes(flag)) return agentDir;
    if (flag !== undefined && ["0", "false", "no", "off"].includes(flag)) return join(home, ".omo");
  }
  const settings = ["settings.jsonc", "settings.json"]
    .map((file) => join(agentDir, file))
    .find(existsSync);
  const contextFiles =
    settings === undefined ? undefined : configRecord(readConfig(settings)?.["contextFiles"]);
  return contextFiles?.["agentDirOnly"] === true ? agentDir : join(home, ".omo");
}

/**
 * OmO's config files in the order it layers them: the user's, then each project's from the
 * outermost one below the home directory down to the directory's own.
 */
function configFiles(
  directory: string,
  env: NodeJS.ProcessEnv,
): { readonly user: readonly string[]; readonly projects: readonly string[] } {
  const realpath = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const home = resolve(env["HOME"] ?? env["USERPROFILE"] ?? process.cwd());
  const homes = [home, resolve(userInfo().homedir)];
  const realHomes = new Set(homes.map(realpath));
  const projects: (string | undefined)[] = [];
  let current = resolve(directory);
  for (let depth = 0; depth < projectDepth; depth += 1) {
    if (homes.includes(current) || realHomes.has(realpath(current))) break;
    projects.push(configFile(join(current, ".omo"), true));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const found = (files: readonly (string | undefined)[]) =>
    files.filter((file) => file !== undefined);
  return {
    user: found([configFile(userConfigDir(home, env), false)]),
    projects: found(projects.reverse()),
  };
}

function readConfig(path: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    console.warn("omsago: Could not read OmO's config", { path, error });
    return undefined;
  }
  const errors: ParseError[] = [];
  const config: unknown = parse(text.startsWith("\uFEFF") ? text.slice(1) : text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  // OmO reports a config file with any parse error, and goes on without it.
  return errors.length === 0 ? configRecord(ownEntries(config)) : undefined;
}

/** What of OmO's config for a directory the bridge follows. */
export interface OmoConfig {
  /**
   * The hooks OmO's config disables. OmO reads the list in each config file's `[opencode]` block
   * and the active profile's, drops it anywhere else in a file, and an entry that is not a name,
   * and adds up every list left.
   */
  readonly disabledHooks: ReadonlySet<string>;
  /**
   * How long to keep an unpaired launch before checking for an orphan. Use the largest of OmO's
   * default and any configured `background_task.taskTtlMs`. Live tasks can wait indefinitely.
   */
  readonly taskTtlMs: number;
  /**
   * Whether OmO's `sisyphus_agent.tdd` is on. OmO keeps the last `sisyphus_agent` section it reads
   * whole, so a later section without `tdd` turns it back on, and no section at all leaves OmO's
   * default, which is on.
   */
  readonly tdd: boolean;
  /**
   * The agents, in lower case, whose edits OmO's config denies. OmO denies its read-only agents the
   * same and merges the two, so only the config tells that the user wants the denial as well.
   */
  readonly editDenials: ReadonlySet<string>;
}

/**
 * The `tdd` flag of one view's `sisyphus_agent` section, or nothing when OmO drops the section. OmO
 * drops a flag that is not a boolean, and the section too once that leaves nothing in it; a section
 * it keeps without `tdd` has the default, which is on.
 */
function sectionTdd(value: unknown): boolean | undefined {
  const section = configRecord(value);
  if (section === undefined) return undefined;
  const entries = Object.entries(section);
  const kept = entries.filter(
    ([key, flag]) => !sisyphusFlags.has(key) || typeof flag === "boolean",
  );
  if (entries.length > 0 && kept.length === 0) return undefined;
  const tdd = section[omoConfigKey.Tdd];
  return typeof tdd === "boolean" ? tdd : true;
}

type Effects = Readonly<Record<string, PermissionEffect>>;

/** What an agent's `tools` or `permission` section sets, without the values OmO drops. */
function sectionEffects(
  section: unknown,
  effect: (value: unknown) => PermissionEffect | undefined,
): Effects {
  return Object.fromEntries(
    Object.entries(configRecord(section) ?? {}).flatMap(([key, value]) => {
      const set = effect(value);
      return set === undefined ? [] : [[key, set]];
    }),
  );
}

const permissionEffect = (value: unknown) => effectName.safeParse(value).data;
const toolEffect = (enabled: unknown) =>
  typeof enabled === "boolean"
    ? enabled
      ? PermissionEffect.Allow
      : PermissionEffect.Deny
    : undefined;

/**
 * The agents whose edits the `views` deny, given in the order OmO merges them. The last view that
 * sets a tool or a permission decides it, and then an agent's permissions outrank its tools. OmO
 * finds an agent's section in any case.
 */
function deniedEdits(
  views: readonly (Readonly<Record<string, unknown>> | undefined)[],
): OmoConfig["editDenials"] {
  const agents = new Map<string, { readonly tools: Effects; readonly permission: Effects }>();
  for (const view of views)
    for (const [name, section] of Object.entries(configRecord(view?.[omoConfigKey.Agents]) ?? {})) {
      const override = configRecord(section);
      const earlier = agents.get(name);
      agents.set(name, {
        tools: {
          ...earlier?.tools,
          ...sectionEffects(override?.[omoConfigKey.Tools], toolEffect),
        },
        permission: {
          ...earlier?.permission,
          ...sectionEffects(override?.[omoConfigKey.Permission], permissionEffect),
        },
      });
    }
  return new Set(
    Array.from(agents).flatMap(([name, { tools, permission }]) =>
      Object.entries({ ...tools, ...permission }).some(
        ([action, effect]) =>
          effect === PermissionEffect.Deny && matches(NativeAction.Edit, nativeAction(action)),
      )
        ? [name.toLowerCase()]
        : [],
    ),
  );
}

/**
 * Reads OmO's config for a directory as OmO reads it on setup: its user's config file
 * and each project's, parsed with the parser and options OmO uses. A test runs the installed OmO's
 * own reader over the same files, so an OmO release that reads them otherwise fails it.
 */
export function readOmoConfig(directory: string, env: NodeJS.ProcessEnv): OmoConfig {
  const profile = [
    env["OMO_PROFILE"],
    env["OCX_PROFILE"],
    profileDirectory.exec(env["OPENCODE_CONFIG_DIR"] ?? "")?.[1],
  ].find((name) => name !== undefined && name !== "");
  const files = configFiles(directory, env);
  const read = (paths: readonly string[]) =>
    paths.map((path) => readConfig(path)).filter((config) => config !== undefined);
  const own = read(files.user);
  const configs = [...own, ...read(files.projects)];
  const selected = (config: Record<string, unknown>) =>
    profile === undefined || strippedKeys.has(profile)
      ? undefined
      : configRecord(configRecord(config[omoConfigKey.Profiles])?.[profile]);
  const profiles = configs.map(selected);
  const block = (config: Readonly<Record<string, unknown>> | undefined) =>
    configRecord(config?.[omoConfigKey.OpenCode]);
  // OmO reads every file's `[opencode]` block, then every file's block in the selected profile.
  const views = [...configs.map(block), ...profiles.map(block)];
  const disabledHooks = new Set<string>();
  let taskTtlMs = omoTaskTtlMs;
  let tdd = true;
  for (const view of views) {
    const listed = hookList.safeParse(view?.[omoConfigKey.DisabledHooks]);
    if (listed.success)
      for (const hook of listed.data) if (typeof hook === "string") disabledHooks.add(hook);
    const ttl = configRecord(view?.[omoConfigKey.BackgroundTask])?.[omoConfigKey.TaskTtlMs];
    if (typeof ttl === "number") taskTtlMs = Math.max(taskTtlMs, ttl);
    tdd = sectionTdd(view?.[omoConfigKey.SisyphusAgent]) ?? tdd;
  }
  // Unlike the settings above, agents also count outside those blocks, each time before them. A
  // project can add a denial, but OmO keeps those of the user's own file whatever a project sets.
  const agentDenials = (layers: typeof configs) =>
    deniedEdits([
      ...layers,
      ...layers.map(block),
      ...layers.map(selected),
      ...layers.map(selected).map(block),
    ]);
  const editDenials = agentDenials(own).union(agentDenials(configs));
  return { disabledHooks, taskTtlMs, tdd, editDenials };
}

/**
 * Whether OmO's stop guard stopped a session's continuation since then. The guard notes the stop in
 * the session's continuation marker before it cancels the session's background tasks; a disabled
 * guard notes and cancels nothing.
 */
export function stoppedSince(directory: string, sessionID: string, since: number): boolean {
  const path = join(directory, ".omo", "run-continuation", `${sessionID}.json`);
  if (!existsSync(path)) return false;
  let marker: unknown;
  try {
    marker = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.warn("omsago: Could not read OmO's continuation marker", { path, error });
    return false;
  }
  const parsed = continuationMarker.safeParse(marker);
  if (!parsed.success) {
    driftedContract("continuation marker", { path });
    return false;
  }
  const { stop } = parsed.data.sources;
  return stop?.state === "stopped" && Date.parse(stop.updatedAt) >= since;
}
