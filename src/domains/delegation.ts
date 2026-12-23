import type { Config } from "@opencode-ai/sdk";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { z } from "zod";
import {
  ContentKind,
  LegacyTool,
  NativeAction,
  NativeAgentName,
  NativeTool,
  OmoAgentName,
  PermissionEffect,
} from "../enums.js";
import { NativePermissionHook, NativeSessionHook, NativeToolHook } from "../hooks.js";
import { roleIDs } from "./planning.js";

const { General } = NativeAgentName;

// OpenCode and OmO both read an empty optional ID or category as an omitted one.
const nativeCall = z.object({ agent: z.string(), sessionID: z.string().default("") });
const taskCall = z.object({
  category: z.string().default(""),
  subagent_type: z.string(),
  task_id: z.string().default(""),
});
// OmO starts a new child for a `task_id` that is no session ID, such as a background task's.
const sessionPrefix = "ses_";

/** OpenCode's Code Mode guide tells the model that `agent()` runs General unless told otherwise. */
const delegationGuidance = [
  `Start child sessions only the way OmO supports: the \`${LegacyTool.Task}\` tool with a \`category\` for work, or an OmO agent by name for its specialty.`,
  `OpenCode's \`${General}\` agent is refused, and it is the default of Code Mode's \`agent()\` and \`agent.start()\`: always pass \`agent\` there, naming an OmO agent such as \`${OmoAgentName.Explore}\`. Code Mode cannot run a category, so send that work through \`${LegacyTool.Task}\`.`,
].join("\n");

function refusal(agent: string): string {
  return `The ${agent} agent cannot be started here. For work, call the ${LegacyTool.Task} tool with a category. For a specialty, name an OmO agent such as ${OmoAgentName.Explore}. To continue a child session, call ${LegacyTool.Task} with its task_id, or name the agent that session already runs.`;
}

/**
 * The name OmO's `task` compares: without case, invisible characters, any `1|` that sorts OmO's
 * agent list, and quotes or slashes around it.
 */
function taskAgent(name: string): string {
  return name
    .replace(/\u200B|\u200C|\u200D|\uFEFF/g, "")
    .replace(/^(?:[\s\\/"']|\d+\|)+|[\s\\/"']+$/g, "")
    .toLowerCase();
}

/**
 * Keeps OmO's Sisyphus to the children OmO supports: a category, which runs Sisyphus-Junior, or an
 * agent OmO names. OpenCode's General is refused wherever it can start or take over a child: the
 * `subagent` tool, Code Mode's `agent()`, whose default it is, an automation, and OmO's `task`.
 * Sisyphus-Junior is refused without a category too, except to continue a child. Other agents keep
 * OpenCode's own delegation.
 *
 * Register it after the `permission.ask` adapter, so that no legacy status reopens a refusal.
 */
export async function registerDelegation(
  context: Plugin.Context,
  configured: Config["agent"],
): Promise<() => Promise<void>> {
  await using scope = new AsyncDisposableStack();
  const callers = new Set(roleIDs(configured, OmoAgentName.Sisyphus));
  const juniors = new Set(roleIDs(configured, OmoAgentName.SisyphusJunior));
  const taskRefused = new Set([General, ...juniors].map(taskAgent));
  // OpenCode asks for the same permission on every path, without saying that a call continues a
  // child. Only the `subagent` tool can, so its running calls that do so under Junior are kept.
  const followUps = new Set<string>();
  const callKey = (call: { readonly messageID: string; readonly id: string }) =>
    `${call.messageID}/${call.id}`;

  const before = await context.tool.hook(NativeToolHook.ExecuteBefore, (event) => {
    if (!callers.has(event.agent)) return;
    if (event.tool === LegacyTool.Task) {
      const call = taskCall.safeParse(event.input);
      if (!call.success) return;
      const { category, subagent_type, task_id } = call.data;
      // Either one decides the child's agent, and OmO then ignores `subagent_type`.
      if (category !== "" || task_id.startsWith(sessionPrefix)) return;
      if (taskRefused.has(taskAgent(subagent_type))) throw new Error(refusal(subagent_type));
    }
    if (event.tool !== NativeTool.Subagent) return;
    const call = nativeCall.safeParse(event.input);
    if (!call.success) return;
    const { agent, sessionID } = call.data;
    if (agent === General || (juniors.has(agent) && sessionID === ""))
      throw new Error(refusal(agent));
    if (juniors.has(agent)) followUps.add(callKey(event));
  });
  scope.defer(before.dispose);
  const after = await context.tool.hook(NativeToolHook.ExecuteAfter, (event) => {
    if (event.tool === NativeTool.Subagent) followUps.delete(callKey(event));
  });
  scope.defer(after.dispose);
  const evaluate = await context.permission.hook(NativePermissionHook.Evaluate, (event) => {
    if (
      event.action !== NativeAction.Subagent ||
      event.agent === undefined ||
      !callers.has(event.agent)
    )
      return;
    const followUp = event.source !== undefined && followUps.has(callKey(event.source));
    const refused = event.resources.find(
      (agent) => agent === General || (juniors.has(agent) && !followUp),
    );
    if (refused === undefined) return;
    event.effect = PermissionEffect.Deny;
    event.message = refusal(refused);
  });
  scope.defer(evaluate.dispose);

  // OpenCode lists the agents a request may start in the `subagent` tool's description.
  const unlist = (event: SessionContext) => {
    const subagent = event.tools[NativeTool.Subagent];
    if (subagent === undefined || !callers.has(event.agent)) return;
    event.tools[NativeTool.Subagent] = {
      ...subagent,
      description: subagent.description
        .split("\n")
        .filter((line) => !line.startsWith(`- ${General}:`))
        .join("\n"),
    };
  };
  const onContext = await context.session.hook(NativeSessionHook.Context, (event) => {
    unlist(event);
    if (callers.has(event.agent) && event.tools[LegacyTool.Task] !== undefined)
      event.system.push({ type: ContentKind.Text, text: delegationGuidance });
  });
  scope.defer(onContext.dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Generate, unlist)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Compaction, unlist)).dispose);
  const owned = scope.move();
  return () => owned.disposeAsync();
}
