import { mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { NativeAction, PermissionEffect } from "../enums.js";
import { NativeSessionHook } from "../hooks.js";
import { matches, nativeAction, type NativePermission, sameRule } from "./permissions.js";

/**
 * Allows edits in the directory OpenCode tells every agent to keep temporary files in. OpenCode
 * checks a file by the path it was given, so the rule spells the directory as those instructions
 * do: by its real path, which macOS reaches through a symlink. Files of the session's own project
 * are checked by their relative path, so the rule never covers a project kept in there.
 */
export async function scratchRule(): Promise<NativePermission> {
  const directory = join(tmpdir(), "opencode");
  await mkdir(directory, { recursive: true });
  return {
    action: NativeAction.Edit,
    resource: join(await realpath(directory), "*"),
    effect: PermissionEffect.Allow,
  };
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

/** Whether the rules deny every edit, which is when OpenCode hides the edit tools. */
function deniesEdits(rules: readonly NativePermission[]): boolean {
  const edits = editRules(rules);
  const every = edits.findLastIndex(({ resource }) => resource === "*");
  return every !== -1 && edits.slice(every).every(({ effect }) => effect === PermissionEffect.Deny);
}

/**
 * Keeps the edit tools from every request of a session that may edit nothing but scratch files.
 * OpenCode hides the edit tools only from a session denied every edit, so the exception alone would
 * bring them back. The rules decide, not the agent or the prompt: a later prompt may carry no
 * tools, and a user's rule can let the same agent edit anywhere.
 */
export async function registerScratch(context: Plugin.Context): Promise<() => Promise<void>> {
  const scratch = await scratchRule();
  await using scope = new AsyncDisposableStack();
  const confine = async (event: SessionContext) => {
    const [agent, session] = await Promise.all([
      agentRules(context, event.agent),
      context.session.get({ sessionID: event.sessionID }),
    ]);
    const rules = [...agent, ...(session.permissions ?? [])];
    const others = rules.filter((rule) => !sameRule(rule, scratch));
    if (others.length === rules.length || !deniesEdits(others)) return;
    for (const name of Object.keys(event.tools))
      if (nativeAction(name) === NativeAction.Edit) delete event.tools[name];
  };
  scope.defer((await context.session.hook(NativeSessionHook.Context, confine)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Generate, confine)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Compaction, confine)).dispose);
  const owned = scope.move();
  return () => owned.disposeAsync();
}
