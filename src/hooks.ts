import type { Hooks } from "@opencode-ai/plugin";
import type { Plugin } from "@opencode/plugin";
import type { AISDKHooks } from "@opencode/plugin/promise/aisdk";
import type { PermissionHooks } from "@opencode/plugin/promise/permission";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import type { ShellHooks } from "@opencode/plugin/promise/shell";
import { driftedContract } from "./drift.js";

export const NativeSessionHook: {
  readonly Prompt: "prompt";
  readonly ModelResolve: "experimental.model.resolve";
  readonly Context: "context";
  readonly Generate: "generate";
  readonly Title: "title";
  readonly Compaction: "compaction";
  readonly ModelRequest: "model.request";
  readonly Idle: "experimental.idle";
  readonly Retry: "retry";
} = {
  Prompt: "prompt",
  ModelResolve: "experimental.model.resolve",
  Context: "context",
  Generate: "generate",
  Title: "title",
  Compaction: "compaction",
  ModelRequest: "model.request",
  Idle: "experimental.idle",
  Retry: "retry",
} as const satisfies Record<string, keyof SessionHooks>;

export const NativeToolHook: {
  readonly ExecuteBefore: "execute.before";
  readonly ExecuteAfter: "execute.after";
} = {
  ExecuteBefore: "execute.before",
  ExecuteAfter: "execute.after",
} as const satisfies Record<string, Parameters<Plugin.Context["tool"]["hook"]>[0]>;

export const NativeShellHook: {
  readonly CreateBefore: "create.before";
} = {
  CreateBefore: "create.before",
} as const satisfies Record<string, keyof ShellHooks>;

export const NativePermissionHook: {
  readonly Evaluate: "evaluate";
} = {
  Evaluate: "evaluate",
} as const satisfies Record<string, keyof PermissionHooks>;

export const NativeAiSdkHook: {
  readonly Sdk: "sdk";
  readonly Language: "language";
} = {
  Sdk: "sdk",
  Language: "language",
} as const satisfies Record<string, keyof AISDKHooks>;

export const LegacyHook: {
  readonly SystemTransform: "experimental.chat.system.transform";
  readonly ChatParams: "chat.params";
  readonly SessionCompacting: "experimental.session.compacting";
  readonly ChatHeaders: "chat.headers";
  readonly MessagesTransform: "experimental.chat.messages.transform";
  readonly ChatMessage: "chat.message";
  readonly ShellEnv: "shell.env";
  readonly PermissionAsk: "permission.ask";
  readonly ToolDefinition: "tool.definition";
  readonly ToolExecuteBefore: "tool.execute.before";
  readonly ToolExecuteAfter: "tool.execute.after";
  readonly CommandExecuteBefore: "command.execute.before";
} = {
  SystemTransform: "experimental.chat.system.transform",
  ChatParams: "chat.params",
  SessionCompacting: "experimental.session.compacting",
  ChatHeaders: "chat.headers",
  MessagesTransform: "experimental.chat.messages.transform",
  ChatMessage: "chat.message",
  ShellEnv: "shell.env",
  PermissionAsk: "permission.ask",
  ToolDefinition: "tool.definition",
  ToolExecuteBefore: "tool.execute.before",
  ToolExecuteAfter: "tool.execute.after",
  CommandExecuteBefore: "command.execute.before",
} as const satisfies Record<string, keyof Hooks>;

/**
 * Known OmO hooks without an OpenCode v2 equivalent. Setup excludes these from the unexpected
 * unrouted hooks. The compaction prompt transform is routed separately from continuation.
 */
export const unsupportedLegacyHooks: ReadonlySet<string> = new Set([
  "experimental.compaction.autocontinue",
] satisfies (keyof Hooks)[]);

/** Keys consumed by the legacy adapters and the bridge lifecycle. */
export const routedLegacyHooks: ReadonlySet<string> = new Set([
  ...Object.values(LegacyHook),
  "tool",
  "config",
  "event",
  "dispose",
] satisfies (keyof Hooks | "dispose")[]);

/**
 * The routed hooks OmO 5.1.152 returns at setup. The bridge can route `shell.env` and
 * `permission.ask`, but the factory doesn't return them, so their absence is no drift. A test in
 * `tests/omo-files.test.ts` pins this list to the installed OmO in both directions: an OmO that
 * stops returning one of these, or returns another routed hook, fails it until this list and the
 * version above are updated together with the qualified OmO version.
 */
export const omoReturnedHooks: ReadonlySet<string> = new Set([
  LegacyHook.ChatParams,
  LegacyHook.ChatHeaders,
  LegacyHook.CommandExecuteBefore,
  LegacyHook.ChatMessage,
  LegacyHook.MessagesTransform,
  LegacyHook.SystemTransform,
  LegacyHook.ToolDefinition,
  LegacyHook.ToolExecuteBefore,
  LegacyHook.ToolExecuteAfter,
  LegacyHook.SessionCompacting,
  "tool",
  "config",
  "event",
  "dispose",
] satisfies (keyof Hooks | "dispose")[]);

/**
 * Report drift once if a nonempty result lacks an expected hook. An empty result triggers the
 * separate no-hooks error in setup instead.
 */
export function driftedHookSet(returned: readonly string[]): void {
  if (returned.length === 0) return;
  const dropped = [...omoReturnedHooks].filter((hook) => !returned.includes(hook)).sort();
  if (dropped.length > 0) driftedContract("hook set", { hooks: dropped });
}
