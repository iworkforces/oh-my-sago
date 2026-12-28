import type { ContentPart, ToolResultPart } from "@opencode/ai";
import type {
  ModelInfo,
  OpenCodeEvent,
  PromptFileSource,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageCompaction,
  SessionMessageInfo,
  SessionNotFoundError,
} from "@opencode/client";
import type {
  SessionIdleBackground,
  SessionModelResolve,
  SessionRequest,
} from "@opencode/plugin/promise/session";
import type { Goal } from "@opencode/schema/goal";
import type {
  AgentConfig,
  AssistantMessage,
  BadRequestError,
  Config,
  Event,
  FilePartSource,
  NotFoundError,
  Part,
  SessionAbortData,
  SessionMessagesData,
  SessionPromptAsyncData,
  SessionStatus,
  SessionStatusData,
  SessionSummarizeData,
  SessionTodoData,
  ToolPart,
  TuiShowToastData,
} from "@opencode-ai/sdk";
import type { AgentName } from "oh-my-opencode";

/**
 * String-literal vocabularies shared by the native v2 and legacy SDK shapes.
 *
 * Every object keeps its members as literal types, so comparisons and `switch`
 * clauses narrow exactly like inline literals. Each `satisfies` clause rejects
 * a member the corresponding SDK union does not define; an exhaustive `switch`
 * with `assertNever` rejects a union member this module has not named.
 */

export const RecordType: {
  readonly AgentSwitched: "agent-switched";
  readonly ModelSwitched: "model-switched";
  readonly LocationSwitched: "location-switched";
  readonly User: "user";
  readonly Synthetic: "synthetic";
  readonly System: "system";
  readonly Skill: "skill";
  readonly Shell: "shell";
  readonly Assistant: "assistant";
  readonly Compaction: "compaction";
  readonly Idle: "idle";
} = {
  AgentSwitched: "agent-switched",
  ModelSwitched: "model-switched",
  LocationSwitched: "location-switched",
  User: "user",
  Synthetic: "synthetic",
  System: "system",
  Skill: "skill",
  Shell: "shell",
  Assistant: "assistant",
  Compaction: "compaction",
  Idle: "idle",
} as const satisfies Record<string, SessionMessageInfo["type"]>;
export type RecordType = (typeof RecordType)[keyof typeof RecordType];

export const MessageRole: {
  readonly System: "system";
  readonly User: "user";
  readonly Assistant: "assistant";
  readonly Tool: "tool";
} = {
  System: "system",
  User: "user",
  Assistant: "assistant",
  Tool: "tool",
} as const satisfies Record<string, SessionRequest["messages"][number]["role"]>;
export type MessageRole = (typeof MessageRole)[keyof typeof MessageRole];

export const ContentKind: {
  readonly Text: "text";
  readonly Reasoning: "reasoning";
  readonly Media: "media";
  readonly ToolCall: "tool-call";
  readonly ToolResult: "tool-result";
  readonly Compaction: "compaction";
  readonly Effort: "effort";
} = {
  Text: "text",
  Reasoning: "reasoning",
  Media: "media",
  ToolCall: "tool-call",
  ToolResult: "tool-result",
  Compaction: "compaction",
  Effort: "effort",
} as const satisfies Record<string, ContentPart["type"]>;
export type ContentKind = (typeof ContentKind)[keyof typeof ContentKind];

export const PartKind: {
  readonly Text: "text";
  readonly Reasoning: "reasoning";
  readonly File: "file";
  readonly Tool: "tool";
  readonly StepStart: "step-start";
  readonly StepFinish: "step-finish";
  readonly Snapshot: "snapshot";
  readonly Patch: "patch";
  readonly Agent: "agent";
  readonly Retry: "retry";
  readonly Compaction: "compaction";
  readonly Subtask: "subtask";
} = {
  Text: "text",
  Reasoning: "reasoning",
  File: "file",
  Tool: "tool",
  StepStart: "step-start",
  StepFinish: "step-finish",
  Snapshot: "snapshot",
  Patch: "patch",
  Agent: "agent",
  Retry: "retry",
  Compaction: "compaction",
  Subtask: "subtask",
} as const satisfies Record<string, Part["type"]>;
export type PartKind = (typeof PartKind)[keyof typeof PartKind];

type ToolContentType = Extract<
  ToolResultPart["result"],
  { type: "content" }
>["value"][number]["type"];
export const ToolContentKind: {
  readonly Text: "text";
  readonly File: "file";
} = {
  Text: "text",
  File: "file",
} as const satisfies Record<string, ToolContentType>;
export type ToolContentKind = (typeof ToolContentKind)[keyof typeof ToolContentKind];

export const ToolResultKind: {
  readonly Error: "error";
  readonly Text: "text";
  readonly Json: "json";
  readonly Content: "content";
} = {
  Error: "error",
  Text: "text",
  Json: "json",
  Content: "content",
} as const satisfies Record<string, ToolResultPart["result"]["type"]>;
export type ToolResultKind = (typeof ToolResultKind)[keyof typeof ToolResultKind];

export const ToolStateStatus: {
  readonly Pending: "pending";
  readonly Running: "running";
  readonly Completed: "completed";
  readonly Error: "error";
} = {
  Pending: "pending",
  Running: "running",
  Completed: "completed",
  Error: "error",
} as const satisfies Record<string, ToolPart["state"]["status"]>;
export type ToolStateStatus = (typeof ToolStateStatus)[keyof typeof ToolStateStatus];

export const ToolRunStatus: {
  readonly Streaming: "streaming";
  readonly Running: "running";
  readonly Completed: "completed";
  readonly Error: "error";
} = {
  Streaming: "streaming",
  Running: "running",
  Completed: "completed",
  Error: "error",
} as const satisfies Record<string, SessionMessageAssistantTool["state"]["status"]>;
export type ToolRunStatus = (typeof ToolRunStatus)[keyof typeof ToolRunStatus];

export const AssistantContentKind: {
  readonly Text: "text";
  readonly Reasoning: "reasoning";
  readonly Tool: "tool";
} = {
  Text: "text",
  Reasoning: "reasoning",
  Tool: "tool",
} as const satisfies Record<string, SessionMessageAssistant["content"][number]["type"]>;
export type AssistantContentKind = (typeof AssistantContentKind)[keyof typeof AssistantContentKind];

export const SessionStatusKind: {
  readonly Busy: "busy";
  readonly Retry: "retry";
  readonly Idle: "idle";
} = {
  Busy: "busy",
  Retry: "retry",
  Idle: "idle",
} as const satisfies Record<string, SessionStatus["type"]>;
export type SessionStatusKind = (typeof SessionStatusKind)[keyof typeof SessionStatusKind];

type SessionOutcomeValue = NonNullable<SessionInfo["outcome"]>;
export const SessionOutcome: {
  readonly Succeeded: "succeeded";
  readonly Failed: "failed";
  readonly Interrupted: "interrupted";
} = {
  Succeeded: "succeeded",
  Failed: "failed",
  Interrupted: "interrupted",
} as const satisfies Record<string, SessionOutcomeValue>;
export type SessionOutcome = (typeof SessionOutcome)[keyof typeof SessionOutcome];

type MediaSourceType = Extract<ContentPart, { type: "media" }>["media"]["source"]["type"];
export const MediaSourceKind: {
  readonly Url: "url";
  readonly Ref: "ref";
  readonly Base64: "base64";
  readonly Bytes: "bytes";
} = {
  Url: "url",
  Ref: "ref",
  Base64: "base64",
  Bytes: "bytes",
} as const satisfies Record<string, MediaSourceType>;
export type MediaSourceKind = (typeof MediaSourceKind)[keyof typeof MediaSourceKind];

type McpServer = NonNullable<Config["mcp"]>[string];
type McpServerTypeValue = Extract<McpServer, { type: string }>["type"];
export const McpServerType: {
  readonly Local: "local";
  readonly Remote: "remote";
} = {
  Local: "local",
  Remote: "remote",
} as const satisfies Record<string, McpServerTypeValue>;
export type McpServerType = (typeof McpServerType)[keyof typeof McpServerType];

export const AgentMode: {
  readonly Subagent: "subagent";
  readonly Primary: "primary";
  readonly All: "all";
} = {
  Subagent: "subagent",
  Primary: "primary",
  All: "all",
} as const satisfies Record<string, NonNullable<AgentConfig["mode"]>>;
export type AgentMode = (typeof AgentMode)[keyof typeof AgentMode];

export const NativeAgentName = {
  Build: "build",
  General: "general",
  Plan: "plan",
} as const;

export const OmoAgentName: {
  readonly Sisyphus: "sisyphus";
  readonly Hephaestus: "hephaestus";
  readonly SisyphusJunior: "sisyphus-junior";
  readonly Explore: "explore";
  readonly Oracle: "oracle";
  readonly Metis: "metis";
  readonly Momus: "momus";
  readonly Prometheus: "prometheus";
  readonly Atlas: "atlas";
  readonly MultimodalLooker: "multimodal-looker";
} = {
  Sisyphus: "sisyphus",
  Hephaestus: "hephaestus",
  SisyphusJunior: "sisyphus-junior",
  Explore: "explore",
  Oracle: "oracle",
  Metis: "metis",
  Momus: "momus",
  Prometheus: "prometheus",
  Atlas: "atlas",
  MultimodalLooker: "multimodal-looker",
} as const satisfies Record<string, AgentName>;
export type OmoAgentName = (typeof OmoAgentName)[keyof typeof OmoAgentName];

export const ReasoningEffort = {
  None: "none",
  Low: "low",
  High: "high",
  ExtraHigh: "xhigh",
  Max: "max",
} as const;
export type ReasoningEffort = (typeof ReasoningEffort)[keyof typeof ReasoningEffort];

export const DefaultModelVariant = "default";

type ModelCapabilityFormatValue = ModelInfo["capabilities"]["input" | "output"][number];
export const ModelCapabilityFormat: {
  readonly Text: "text";
  readonly Audio: "audio";
  readonly Image: "image";
  readonly Video: "video";
  readonly Pdf: "pdf";
} = {
  Text: "text",
  Audio: "audio",
  Image: "image",
  Video: "video",
  Pdf: "pdf",
} as const satisfies Record<string, ModelCapabilityFormatValue>;
export type ModelCapabilityFormat =
  (typeof ModelCapabilityFormat)[keyof typeof ModelCapabilityFormat];

export const PermissionEffect = {
  Allow: "allow",
  Deny: "deny",
  Ask: "ask",
} as const;
export type PermissionEffect = (typeof PermissionEffect)[keyof typeof PermissionEffect];
export const permissionEffects: readonly [
  typeof PermissionEffect.Allow,
  typeof PermissionEffect.Deny,
  typeof PermissionEffect.Ask,
] = [PermissionEffect.Allow, PermissionEffect.Deny, PermissionEffect.Ask] as const;

export const NativeAction = {
  Edit: "edit",
  Shell: "shell",
  Subagent: "subagent",
  Skill: "skill",
  Execute: "execute",
  ExternalDirectory: "external_directory",
  GenerateImage: "generate_image",
  GenerateVideo: "generate_video",
} as const;
export type NativeAction = (typeof NativeAction)[keyof typeof NativeAction];

export const LegacyAction = {
  Write: "write",
  Patch: "patch",
  ApplyPatch: "apply_patch",
  Task: "task",
  Bash: "bash",
  ExperimentalImageGenerate: "experimental_image_generate",
  ExperimentalVideoGenerate: "experimental_video_generate",
} as const;
export type LegacyAction = (typeof LegacyAction)[keyof typeof LegacyAction];

export const SessionEventType: {
  readonly PermissionAsked: "permission.asked";
  readonly Created: "session.created";
  readonly Forked: "session.forked";
  readonly Deleted: "session.deleted";
  readonly Renamed: "session.renamed";
  readonly Moved: "session.moved";
  readonly AgentSelected: "session.agent.selected";
  readonly ModelSelected: "session.model.selected";
  readonly MetadataUpdated: "session.metadata.updated";
  readonly Permissions: "session.permissions";
  readonly Archived: "session.archived";
  readonly Unarchived: "session.unarchived";
  readonly ExecutionStarted: "session.execution.started";
  readonly ExecutionSucceeded: "session.execution.succeeded";
  readonly ExecutionFailed: "session.execution.failed";
  readonly ExecutionInterrupted: "session.execution.interrupted";
  readonly InboxDelivered: "session.inbox.delivered";
  readonly Synthetic: "session.synthetic";
  readonly StepStarted: "session.step.started";
  readonly StepEnded: "session.step.ended";
  readonly StepFailed: "session.step.failed";
  readonly TextStarted: "session.text.started";
  readonly TextDelta: "session.text.delta";
  readonly TextEnded: "session.text.ended";
  readonly ReasoningStarted: "session.reasoning.started";
  readonly ReasoningDelta: "session.reasoning.delta";
  readonly ReasoningEnded: "session.reasoning.ended";
  readonly ToolCalled: "session.tool.called";
  readonly ToolProgress: "session.tool.progress";
  readonly ToolSuccess: "session.tool.success";
  readonly ToolFailed: "session.tool.failed";
  readonly RetryScheduled: "session.retry.scheduled";
  readonly CompactionStarted: "session.compaction.started";
  readonly CompactionEnded: "session.compaction.ended";
  readonly CompactionFailed: "session.compaction.failed";
} = {
  PermissionAsked: "permission.asked",
  Created: "session.created",
  Forked: "session.forked",
  Deleted: "session.deleted",
  Renamed: "session.renamed",
  Moved: "session.moved",
  AgentSelected: "session.agent.selected",
  ModelSelected: "session.model.selected",
  MetadataUpdated: "session.metadata.updated",
  Permissions: "session.permissions",
  Archived: "session.archived",
  Unarchived: "session.unarchived",
  ExecutionStarted: "session.execution.started",
  ExecutionSucceeded: "session.execution.succeeded",
  ExecutionFailed: "session.execution.failed",
  ExecutionInterrupted: "session.execution.interrupted",
  InboxDelivered: "session.inbox.delivered",
  Synthetic: "session.synthetic",
  StepStarted: "session.step.started",
  StepEnded: "session.step.ended",
  StepFailed: "session.step.failed",
  TextStarted: "session.text.started",
  TextDelta: "session.text.delta",
  TextEnded: "session.text.ended",
  ReasoningStarted: "session.reasoning.started",
  ReasoningDelta: "session.reasoning.delta",
  ReasoningEnded: "session.reasoning.ended",
  ToolCalled: "session.tool.called",
  ToolProgress: "session.tool.progress",
  ToolSuccess: "session.tool.success",
  ToolFailed: "session.tool.failed",
  RetryScheduled: "session.retry.scheduled",
  CompactionStarted: "session.compaction.started",
  CompactionEnded: "session.compaction.ended",
  CompactionFailed: "session.compaction.failed",
} as const satisfies Record<string, Exclude<OpenCodeEvent["type"], "server.connected">>;
export type SessionEventType = (typeof SessionEventType)[keyof typeof SessionEventType];

export const McpEventType: {
  readonly StatusChanged: "mcp.status.changed";
} = {
  StatusChanged: "mcp.status.changed",
} as const satisfies Record<string, Exclude<OpenCodeEvent["type"], "server.connected">>;
export type McpEventType = (typeof McpEventType)[keyof typeof McpEventType];

export const SessionRequestKind: {
  readonly Primary: "primary";
  readonly Compaction: "compaction";
  readonly Title: "title";
  readonly Generate: "generate";
} = {
  Primary: "primary",
  Compaction: "compaction",
  Title: "title",
  Generate: "generate",
} as const satisfies Record<string, SessionModelResolve["kind"]>;
export type SessionRequestKind = (typeof SessionRequestKind)[keyof typeof SessionRequestKind];

type SessionOperationOf<Url extends string> = Url extends `/session/{id}/${infer Operation}`
  ? Operation
  : Url extends `/session/${infer Operation}`
    ? Operation
    : never;

export const SessionOperation: {
  readonly Abort: SessionOperationOf<SessionAbortData["url"]>;
  readonly Message: SessionOperationOf<SessionMessagesData["url"]>;
  readonly PromptAsync: SessionOperationOf<SessionPromptAsyncData["url"]>;
  readonly Summarize: SessionOperationOf<SessionSummarizeData["url"]>;
  readonly Status: SessionOperationOf<SessionStatusData["url"]>;
  readonly Todo: SessionOperationOf<SessionTodoData["url"]>;
} = {
  Abort: "abort",
  Message: "message",
  PromptAsync: "prompt_async",
  Summarize: "summarize",
  Status: "status",
  Todo: "todo",
};
export type SessionOperation = (typeof SessionOperation)[keyof typeof SessionOperation];

export const PromptFileSourceKind: {
  readonly Inline: "inline";
  readonly Uri: "uri";
} = {
  Inline: "inline",
  Uri: "uri",
} as const satisfies Record<string, PromptFileSource["type"]>;
export type PromptFileSourceKind = (typeof PromptFileSourceKind)[keyof typeof PromptFileSourceKind];

export const LegacyFileSourceKind: {
  readonly File: "file";
  readonly Symbol: "symbol";
} = {
  File: "file",
  Symbol: "symbol",
} as const satisfies Record<string, FilePartSource["type"]>;
export type LegacyFileSourceKind = (typeof LegacyFileSourceKind)[keyof typeof LegacyFileSourceKind];

/** Legacy event types OmO reads that the v1 SDK's `Event` union does not define. */
type OmoEventType =
  | "session.compaction.started"
  | "session.compaction.ended"
  | "session.compaction.failed"
  | "permission.asked"
  | "message.part.delta";
export const LegacyEventType: {
  readonly PermissionUpdated: "permission.updated";
  readonly PermissionAsked: "permission.asked";
  readonly SessionCreated: "session.created";
  readonly SessionUpdated: "session.updated";
  readonly SessionDeleted: "session.deleted";
  readonly SessionStatus: "session.status";
  readonly SessionError: "session.error";
  readonly SessionIdle: "session.idle";
  readonly SessionCompacted: "session.compacted";
  readonly SessionCompactionStarted: "session.compaction.started";
  readonly SessionCompactionEnded: "session.compaction.ended";
  readonly SessionCompactionFailed: "session.compaction.failed";
  readonly MessageUpdated: "message.updated";
  readonly MessagePartUpdated: "message.part.updated";
  readonly MessagePartDelta: "message.part.delta";
  readonly TodoUpdated: "todo.updated";
} = {
  PermissionUpdated: "permission.updated",
  PermissionAsked: "permission.asked",
  SessionCreated: "session.created",
  SessionUpdated: "session.updated",
  SessionDeleted: "session.deleted",
  SessionStatus: "session.status",
  SessionError: "session.error",
  SessionIdle: "session.idle",
  SessionCompacted: "session.compacted",
  SessionCompactionStarted: "session.compaction.started",
  SessionCompactionEnded: "session.compaction.ended",
  SessionCompactionFailed: "session.compaction.failed",
  MessageUpdated: "message.updated",
  MessagePartUpdated: "message.part.updated",
  MessagePartDelta: "message.part.delta",
  TodoUpdated: "todo.updated",
} as const satisfies Record<string, Event["type"] | OmoEventType>;
export type LegacyEventType = (typeof LegacyEventType)[keyof typeof LegacyEventType];

export const NativeTool = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  Patch: "patch",
  Shell: "shell",
  TodoWrite: "todowrite",
  Execute: "execute",
  Subagent: "subagent",
} as const;
export type NativeTool = (typeof NativeTool)[keyof typeof NativeTool];

export const LegacyTool = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  ApplyPatch: "apply_patch",
  Glob: "glob",
  Grep: "grep",
  List: "list",
  Task: "task",
  Bash: "bash",
  Skill: "skill",
  SkillMcp: "skill_mcp",
  LookAt: "look_at",
} as const;
export type LegacyTool = (typeof LegacyTool)[keyof typeof LegacyTool];

export const SubagentStatus = {
  Running: "running",
  Retrying: "retrying",
  Waiting: "waiting",
} as const;
export type SubagentStatus = (typeof SubagentStatus)[keyof typeof SubagentStatus];

/**
 * The kinds of background work OpenCode lists as a session goes idle, in the order a waiting
 * subagent's row names them.
 */
export const BackgroundWorkKind: {
  readonly Shell: "shell";
  readonly CodeMode: "codemode";
  readonly Subagent: "subagent";
  readonly Image: "image";
  readonly Video: "video";
} = {
  Shell: "shell",
  CodeMode: "codemode",
  Subagent: "subagent",
  Image: "image",
  Video: "video",
} as const satisfies Record<string, SessionIdleBackground["kind"]>;
export type BackgroundWorkKind = (typeof BackgroundWorkKind)[keyof typeof BackgroundWorkKind];

export const RpcErrorKind = {
  Unavailable: "rpc.unavailable",
  MethodNotFound: "rpc.method_not_found",
} as const;
export type RpcErrorKind = (typeof RpcErrorKind)[keyof typeof RpcErrorKind];

export const TodoStatus = {
  Pending: "pending",
  InProgress: "in_progress",
  Completed: "completed",
  Cancelled: "cancelled",
} as const;
export type TodoStatus = (typeof TodoStatus)[keyof typeof TodoStatus];
export const todoStatuses: readonly [
  typeof TodoStatus.Pending,
  typeof TodoStatus.InProgress,
  typeof TodoStatus.Completed,
  typeof TodoStatus.Cancelled,
] = [
  TodoStatus.Pending,
  TodoStatus.InProgress,
  TodoStatus.Completed,
  TodoStatus.Cancelled,
] as const;

export const TodoPriority = {
  High: "high",
  Medium: "medium",
  Low: "low",
} as const;
export type TodoPriority = (typeof TodoPriority)[keyof typeof TodoPriority];

type ToastVariantValue = NonNullable<TuiShowToastData["body"]>["variant"];
export const ToastVariant: {
  readonly Info: "info";
  readonly Success: "success";
  readonly Warning: "warning";
  readonly Error: "error";
} = {
  Info: "info",
  Success: "success",
  Warning: "warning",
  Error: "error",
} as const satisfies Record<string, ToastVariantValue>;
export type ToastVariant = (typeof ToastVariant)[keyof typeof ToastVariant];
export const toastVariants: readonly [
  typeof ToastVariant.Info,
  typeof ToastVariant.Success,
  typeof ToastVariant.Warning,
  typeof ToastVariant.Error,
] = [ToastVariant.Info, ToastVariant.Success, ToastVariant.Warning, ToastVariant.Error] as const;

export const CompactionStatus: {
  readonly Running: "running";
  readonly Completed: "completed";
  readonly Failed: "failed";
} = {
  Running: "running",
  Completed: "completed",
  Failed: "failed",
} as const satisfies Record<string, SessionMessageCompaction["status"]>;
export type CompactionStatus = (typeof CompactionStatus)[keyof typeof CompactionStatus];

export const GoalStatus: {
  readonly Active: "active";
  readonly Paused: "paused";
  readonly Complete: "complete";
} = {
  Active: "active",
  Paused: "paused",
  Complete: "complete",
} as const satisfies Record<string, Goal.Status>;
export type GoalStatus = (typeof GoalStatus)[keyof typeof GoalStatus];
export const goalStatuses: readonly [
  typeof GoalStatus.Active,
  typeof GoalStatus.Paused,
  typeof GoalStatus.Complete,
] = [GoalStatus.Active, GoalStatus.Paused, GoalStatus.Complete] as const;

export const ErrorName: {
  readonly ProviderAuth: "ProviderAuthError";
  readonly Unknown: "UnknownError";
  readonly OutputLength: "MessageOutputLengthError";
  readonly Aborted: "MessageAbortedError";
  readonly Api: "APIError";
  readonly BadRequest: "BadRequest";
  readonly NotFound: "NotFoundError";
  readonly Abort: "AbortError";
  readonly Generic: "Error";
  readonly Interrupt: "InterruptError";
  readonly Bridge: "BridgeError";
  readonly Compatibility: "CompatibilityError";
  readonly SessionNotFound: SessionNotFoundError["_tag"];
} = {
  ProviderAuth: "ProviderAuthError",
  Unknown: "UnknownError",
  OutputLength: "MessageOutputLengthError",
  Aborted: "MessageAbortedError",
  Api: "APIError",
  BadRequest: "BadRequest",
  NotFound: "NotFoundError",
  Abort: "AbortError",
  /** The name of an `Error` made without a subclass, as Effect squashes an interrupt-only cause to. */
  Generic: "Error",
  /** The name Effect gives that error in its pretty form. */
  Interrupt: "InterruptError",
  Bridge: "BridgeError",
  Compatibility: "CompatibilityError",
  SessionNotFound: "SessionNotFoundError",
} as const satisfies Record<
  string,
  | NonNullable<AssistantMessage["error"]>["name"]
  | BadRequestError["name"]
  | NotFoundError["name"]
  | "AbortError"
  | "Error"
  | "InterruptError"
  | "BridgeError"
  | "CompatibilityError"
  | SessionNotFoundError["_tag"]
>;
export type ErrorName = (typeof ErrorName)[keyof typeof ErrorName];
