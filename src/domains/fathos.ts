import type { Config } from "@opencode-ai/sdk";
import { Agent, type Plugin } from "@opencode/plugin";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { z } from "zod";
import {
  AgentMode,
  LegacyTool,
  NativeAgentName,
  NativeTool,
  OmoAgentName,
  PermissionEffect,
} from "../enums.js";
import { NativeSessionHook, NativeToolHook } from "../hooks.js";
import type { NativePermission } from "./permissions.js";

export const fathos = "fathos";
const readActions = [LegacyTool.Read, "glob", "grep", "list"];
const readTools = new Set([...readActions, NativeTool.ReadFile]);
const prompt = [
  "You are Fathos, the read-only planning consultant for Sisyphus.",
  "Inspect the relevant code, tests, and constraints before deciding. Cite the paths that support your design choices and settle every question the repository can answer.",
  "Return one implementation plan Sisyphus can execute as written. Identify each task's dependencies and why they matter, group independent tasks into parallel waves, and name the critical path.",
  "For each task, state the kind of work, affected paths, what must stay unchanged, acceptance criteria, and the verification and evidence needed for its risk. Recommend categories and skills only from those named in the request; otherwise leave that choice to Sisyphus.",
  "State assumptions and remaining risks. If a decision genuinely needs the user's input, give Sisyphus the specific question and the trade-off rather than asking the user yourself.",
  "Do not edit files, run commands, delegate other work, start implementation, or switch the parent session's mode.",
].join("\n");

const planningRequest = z.looseObject({
  subagent_type: z.literal(NativeAgentName.Plan),
  category: z.literal("").optional(),
  task_id: z.literal("").optional(),
});

function roleIDs(configured: Config["agent"], role: OmoAgentName): readonly string[] {
  const canonical = configured?.[role];
  if (canonical?.["hidden"] !== true) return [role];
  // OmO creates the canonical hidden alias by shallow-copying its (possibly renamed) entry.
  const keys = Object.keys(canonical).filter((key) => key !== "hidden");
  const aliases = Object.entries(configured ?? {}).filter(
    ([, definition]) =>
      definition !== undefined &&
      definition["hidden"] !== true &&
      keys.length === Object.keys(definition).filter((key) => key !== "hidden").length &&
      keys.every((key) => Object.hasOwn(definition, key) && definition[key] === canonical[key]),
  );
  return aliases.length === 1 && aliases[0] !== undefined ? [role, aliases[0][0]] : [role];
}

export function addFathos(editor: AgentEditor, global: readonly NativePermission[]): boolean {
  if (editor.get(OmoAgentName.Sisyphus) === undefined || editor.get(fathos) !== undefined)
    return false;
  editor.update(fathos, (agent) => {
    agent.name = Agent.Name.make("Fathos");
    agent.mode = AgentMode.Subagent;
    agent.description =
      "Read-only planning consultant for design decisions and implementation plans.";
    agent.system = prompt;
    // Keep the host's resource-specific read rules, including .env protection.
    agent.permissions = [
      { action: "*", resource: "*", effect: PermissionEffect.Deny },
      ...readActions.map((action) => ({ action, resource: "*", effect: PermissionEffect.Allow })),
      ...agent.permissions.filter(({ action }) => action !== "*"),
      ...global,
    ];
  });
  return true;
}

export async function registerFathosHooks(
  context: Plugin.Context,
  configured: Config["agent"],
  enabled: () => boolean,
): Promise<() => Promise<void>> {
  await using scope = new AsyncDisposableStack();
  const callers = new Set(roleIDs(configured, OmoAgentName.Sisyphus));
  scope.defer(
    (
      await context.session.hook(NativeSessionHook.Context, (event) => {
        if (!enabled() || event.agent !== fathos) return;
        // OmO makes some tools available via session rules, which take precedence over agent rules.
        event.tools = Object.fromEntries(
          Object.entries(event.tools).filter(([name]) => readTools.has(name)),
        );
      })
    ).dispose,
  );
  scope.defer(
    (
      await context.tool.hook(NativeToolHook.ExecuteBefore, (event) => {
        if (!enabled()) return;
        if (event.agent === fathos && !readTools.has(event.tool))
          throw new ToolError({ message: "Fathos can only use read-only workspace tools." });
        if (event.tool !== "task" || !callers.has(event.agent)) return;
        const request = planningRequest.safeParse(event.input);
        if (request.success) event.input = { ...request.data, subagent_type: fathos };
      })
    ).dispose,
  );
  const owned = scope.move();
  return () => owned.disposeAsync();
}
