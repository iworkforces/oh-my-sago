import { mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, sep } from "node:path";
import type { Config } from "@opencode-ai/sdk";
import type { Plugin } from "@opencode/plugin";
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { NativeAction, NativeTool, OmoAgentName, PermissionEffect } from "../enums.js";
import { NativePermissionHook, NativeSessionHook } from "../hooks.js";
import { matches, nativeAction, type NativePermission, sameRule } from "./permissions.js";
import { roleIDs } from "./planning.js";
import { reachesOutside } from "./scratch-files.js";

/**
 * The ids of the agents OmO keeps from editing files. Those whose edits the user's OmO config denies
 * as well, given by role in `denied`, are left out: OmO merges the two denials into one.
 */
export function readOnlyAgents(
  configured: Config["agent"],
  denied: ReadonlySet<string>,
): ReadonlySet<string> {
  const { Explore, Oracle, Metis, Momus } = OmoAgentName;
  return new Set(
    [Explore, Oracle, Metis, Momus]
      .filter((role) => !denied.has(role))
      .flatMap((role) => roleIDs(configured, role)),
  );
}

type Rules = readonly NativePermission[];

/** The directory OpenCode tells every agent to keep temporary files in, spelled as it does. */
async function scratchDirectory(): Promise<string> {
  const directory = join(tmpdir(), "opencode");
  await mkdir(directory, { recursive: true });
  return realpath(directory);
}

/**
 * Allows edits where agents are told to keep temporary files: in OpenCode's directory for them, and
 * in those `mktemp` makes, as OmO has them do. OpenCode checks a file by the path it was given, so
 * each place comes in both spellings of the temp directory: macOS reaches it through a symlink, and
 * its `mktemp` prints that one. Files of the session's own project are checked by their relative
 * path, so no rule covers a project kept in there. `?*` stands for any name, as `*` would, and tells
 * these rules from a user's own for the same place.
 */
export async function scratchRules(): Promise<Rules> {
  const temporary = tmpdir();
  const resources = new Set([
    join(await scratchDirectory(), "?*"),
    join(temporary, "opencode", "?*"),
    join(await realpath(temporary), "tmp.?*"),
    join(temporary, "tmp.?*"),
  ]);
  return Array.from(resources, (resource) => ({
    action: NativeAction.Edit,
    resource,
    effect: PermissionEffect.Allow,
  }));
}

function isScratch(rule: NativePermission | undefined, scratch: Rules): boolean {
  return scratch.some((place) => sameRule(rule, place));
}

/** Whether a rule names `file`. Like OpenCode, it ignores case in paths where file systems do. */
function covers({ resource }: NativePermission, file: string): boolean {
  return process.platform === "linux"
    ? matches(file, resource)
    : matches(file.toLowerCase(), resource.toLowerCase());
}

function contains(directory: string, path: string): boolean {
  const inner = relative(directory, path);
  return inner.split(sep)[0] !== ".." && !isAbsolute(inner);
}

async function agentRules(
  context: Plugin.Context,
  agentID: string,
  options?: { readonly signal: AbortSignal },
): Promise<readonly NativePermission[]> {
  const agents = await context.agent.list(
    { location: { directory: context.location.directory } },
    options,
  );
  return agents.data.find(({ id }) => id === agentID)?.permissions ?? [];
}

/** The rules that decide edits. OpenCode follows the last one that matches the file. */
function editRules(rules: readonly NativePermission[]): readonly NativePermission[] {
  return rules.filter(({ action }) => matches(NativeAction.Edit, action));
}

/**
 * An agent's `rules` and the scratch rules after them, unless one against edits must be the user's.
 * OmO and OpenCode deny their read-only agents every edit, so one that asks, or denies only some
 * files, comes from the user's config. A denial of every edit there looks like OmO's own.
 */
export function allowAgentScratch(rules: Rules, scratch: Rules): NativePermission[] {
  const restricted = editRules(rules).some(
    ({ resource, effect }) =>
      effect === PermissionEffect.Ask || (effect === PermissionEffect.Deny && resource !== "*"),
  );
  return restricted ? [...rules] : [...rules, ...scratch];
}

/** Whether the rules deny every edit, which is when OpenCode hides the edit tools. */
function deniesEdits(rules: readonly NativePermission[]): boolean {
  const edits = editRules(rules);
  const every = edits.findLastIndex(({ resource }) => resource === "*");
  return every !== -1 && edits.slice(every).every(({ effect }) => effect === PermissionEffect.Deny);
}

/**
 * A session's `rules`, with the scratch rules last while they hold OmO's denial of every edit. They
 * follow the agent's, so that denial would take back the agent's exception. A user's rules follow
 * the exception on the agent, and the session can hold some too: one that asks about edits or
 * denies them leaves the denial whole. A denial of every edit on the session counts as OmO's.
 */
export async function allowSessionScratch(
  context: Plugin.Context,
  agentID: string | undefined,
  rules: NativePermission[],
  options: { readonly signal: AbortSignal },
): Promise<NativePermission[]> {
  const denial = { action: NativeAction.Edit, resource: "*", effect: PermissionEffect.Deny };
  const others = rules.filter((rule) => !sameRule(rule, denial));
  if (agentID === undefined || others.length === rules.length) return rules;
  const scratch = await scratchRules();
  const agent = await agentRules(context, agentID, options);
  const granted = agent.findLastIndex((rule) => isScratch(rule, scratch));
  const held =
    granted !== -1 &&
    editRules([...agent.slice(granted + 1), ...others]).every(
      ({ effect }) => effect === PermissionEffect.Allow,
    );
  return [...rules.filter((rule) => !isScratch(rule, scratch)), ...(held ? scratch : [])];
}

/**
 * What the `execute` tool also tells a session whose only edits may be scratch files, with the
 * `directory` they belong in. With `full_codemode`, OpenCode's description offers `file(path)` to
 * every agent, and none of its text says which paths it refuses to write.
 */
function scratchGuidance(directory: string): string {
  return `OmO keeps this session from changing files, except for scratch files. Put scripts, run directories and other temporary files under \`${directory}\`, also when the task names another directory for them, and report where they are. A directory from \`mktemp -d\` works too. For any other path, a write through \`file(path)\` and the file tools fail with \`Permission denied: edit\`.`;
}

/**
 * Keeps the edit tools from every request of a session that may edit nothing but scratch files, and
 * tells it where those go. OpenCode hides the edit tools only from a session denied every edit, so
 * the exception alone would bring them back. The rules decide, not the agent or the prompt: a later
 * prompt may carry no tools, and a user's rule can let the same agent edit anywhere.
 *
 * Also leaves an edit that only the exception allows to the other rules when it would change more
 * than scratch files. The exception cannot tell, since a rule goes by the path as given.
 */
export async function registerScratch(context: Plugin.Context): Promise<() => Promise<void>> {
  const scratch = await scratchRules();
  const directory = await scratchDirectory();
  // OpenCode checks files in the session's directory or project by their relative path, so no rule
  // matches where one of them holds the scratch directory. The root stands for no project.
  const { directory: opened, project } = context.location;
  const projects = project.directory === parse(project.directory).root ? [] : [project.directory];
  const own = [opened, ...projects];
  const outside = !own.some((parent) => contains(parent, directory));
  await using scope = new AsyncDisposableStack();
  /** A session's rules in OpenCode's order, and those left without the exception. */
  const sessionRules = async (sessionID: string, agentID?: string) => {
    const session = await context.session.get({ sessionID });
    const agent = agentID ?? session.agent;
    const rules = [
      ...(agent === undefined ? [] : await agentRules(context, agent)),
      ...(session.permissions ?? []),
    ];
    return { rules, others: rules.filter((rule) => !isScratch(rule, scratch)) };
  };
  const confine = async (event: SessionContext) => {
    const { rules, others } = await sessionRules(event.sessionID, event.agent);
    if (others.length === rules.length || !deniesEdits(others)) return;
    for (const name of Object.keys(event.tools))
      if (nativeAction(name) === NativeAction.Edit) delete event.tools[name];
    const execute = event.tools[NativeTool.Execute];
    const external = rules.findLast(
      ({ action, resource }) =>
        matches(NativeAction.ExternalDirectory, action) && matches(join(directory, "*"), resource),
    );
    if (
      execute?.description.includes("`file(path)`") === true &&
      outside &&
      external?.effect !== PermissionEffect.Deny &&
      // The scratch rules stand together, so with one of them last, no other rule follows any.
      isScratch(editRules(rules).at(-1), scratch)
    )
      event.tools[NativeTool.Execute] = {
        ...execute,
        description: `${execute.description}\n${scratchGuidance(directory)}`,
      };
  };
  scope.defer((await context.session.hook(NativeSessionHook.Context, confine)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Generate, confine)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Compaction, confine)).dispose);
  // The other spelling of the temp directory reaches a project kept there by its absolute path.
  const owned = await Promise.all(own.map((path) => realpath(path).catch(() => path)));
  const holds = (path: string) =>
    scratch.some((rule) => covers(rule, path)) && !owned.some((parent) => contains(parent, path));
  const refuse = async (event: PermissionEvaluation) => {
    if (event.action !== NativeAction.Edit || event.effect === PermissionEffect.Deny) return;
    for (const file of event.resources) {
      if (!scratch.some((rule) => covers(rule, file))) continue;
      const reason = await reachesOutside(file, holds);
      if (reason === undefined) continue;
      const { rules, others } = await sessionRules(event.sessionID, event.agent);
      const decisive = (list: Rules) => editRules(list).findLast((rule) => covers(rule, file));
      // Any other rule is the user's and stands, as do the approvals OpenCode saved under it, which
      // show only in the event's effect.
      if (!isScratch(decisive(rules), scratch)) continue;
      // OpenCode asks where no rule matches.
      const { effect } = decisive(others) ?? { effect: PermissionEffect.Ask };
      if (effect === PermissionEffect.Allow) continue;
      event.effect = effect;
      if (effect === PermissionEffect.Ask) continue;
      event.message = `Permission denied: edit. OmO keeps this session from changing files, except for scratch files, and \`${file}\` is none: ${reason}. Edit a copy or a clone of your own under \`${directory}\` instead.`;
      return;
    }
  };
  scope.defer((await context.permission.hook(NativePermissionHook.Evaluate, refuse)).dispose);
  const hooks = scope.move();
  return () => hooks.disposeAsync();
}
