import type { SessionInfo, SessionMessageInfo, SessionStructuredError } from "@opencode/client";
import type {
  AssistantMessage,
  Part,
  SessionMessagesResponse,
  UserMessage,
} from "@opencode-ai/sdk";
import {
  AssistantContentKind,
  ErrorName,
  MessageRole,
  PartKind,
  PromptFileSourceKind,
  RecordType,
  SessionOutcome,
  ToolStateStatus,
} from "../enums.js";
import { skippedVariant } from "../drift.js";
import { assertNever } from "./errors.js";
import { storedOverrides } from "./state.js";
import { legacyToolState } from "./tool-parts.js";
import { legacyName } from "../domains/value.js";
import { legacyFileSource, legacyMention } from "../prompt-mentions.js";
import { restoreMarkers } from "../session/markers.js";
import { promptTextMetadata, readPromptText } from "../prompt-text.js";
import { filePartIDs, promptFilesMetadata, readStoredFileProvenance } from "../prompt-files.js";

/**
 * What OpenCode names a failure of the provider, its connection or its answer. Another model may get
 * past one. The other types are the request's, the account's or a tool's.
 */
const providerFailures: ReadonlySet<string> = new Set([
  "provider.transport",
  "provider.timeout",
  "provider.internal",
  "provider.rate-limit",
  "provider.unknown",
  "provider.invalid-output",
  "provider.content-filter",
]);

type LegacyError = NonNullable<AssistantMessage["error"]>;

export function legacyError(error: SessionStructuredError): LegacyError {
  if (
    error.type.toLowerCase().includes("interrupt") ||
    error.type.toLowerCase().includes("abort")
  ) {
    return { name: ErrorName.Aborted, data: { message: error.message } };
  }
  return {
    name: ErrorName.Api,
    data: {
      message: error.message,
      // OmO runs a failed turn on a fallback model for an error it reads as retryable. A refused
      // request isn't one, whatever its type: OmO's todo continuation would send it again.
      isRetryable:
        error.retryAfterMs !== undefined ||
        (providerFailures.has(error.type) && error.status !== 400 && error.status !== 422),
      // A stream that broke still carries the 200 it opened with, which hides that from OmO.
      ...(error.status === undefined || error.status < 400 ? {} : { statusCode: error.status }),
      ...(error.response === undefined ? {} : { responseBody: error.response.body }),
    },
  };
}

/** How OmO words the 402s of a hard limit, which it reads as final. */
const hardLimit =
  /(?<!\bnon[-\s]+)\bterminal\s+(?:quota|billing\s+limit)\b|\bhard\s+billing\s+limit\b/i;

/**
 * The error the update of a failed message carries. OmO's fallbacks act on it as they do on
 * `session.error`. A failed turn has both, and its prompt would run on two fallback models, one after
 * the other. A step's error may also be one OpenCode is about to retry. So the update names an abort,
 * which no fallback acts on, without a text OmO could match, and leaves the failure to
 * `session.error`. Only a hard limit keeps its error: OmO falls back for it from the update alone.
 */
export function mutedError(error: LegacyError): LegacyError {
  if (error.name === ErrorName.Aborted) return error;
  if (
    error.name === ErrorName.Api &&
    error.data.statusCode === 402 &&
    hardLimit.test(error.data.message)
  )
    return error;
  return { name: ErrorName.Aborted, data: { message: "" } };
}

type NativeRecord<Type extends SessionMessageInfo["type"]> = Extract<
  SessionMessageInfo,
  { readonly type: Type }
>;

type UserProjection = {
  readonly kind: typeof RecordType.User;
  readonly record: NativeRecord<
    | typeof RecordType.User
    | typeof RecordType.Synthetic
    | typeof RecordType.System
    | typeof RecordType.Skill
  >;
  readonly agent: string;
  readonly model: SessionInfo["model"];
};

type AssistantProjection = {
  readonly kind: typeof RecordType.Assistant;
  readonly record: NativeRecord<typeof RecordType.Assistant>;
  readonly parentID: string;
  readonly idle?: NativeRecord<typeof RecordType.Idle>;
};

type IdleProjection = {
  readonly kind: typeof RecordType.Idle;
  readonly record: NativeRecord<typeof RecordType.Idle>;
  readonly parentID: string;
  readonly agent: string;
  readonly model: SessionInfo["model"];
};

export type ProjectedAssistant = AssistantProjection | IdleProjection;
export type ProjectedMessage = UserProjection | ProjectedAssistant;
export type LegacyAssistant = { readonly info: AssistantMessage; readonly parts: Part[] };
export type LegacyMessage = SessionMessagesResponse[number];

/** History reports the stored variant separately; a request hook resolves its own. */
function projectUser(session: SessionInfo, entry: UserProjection) {
  const { record, agent, model } = entry;
  const overrides =
    record.type === RecordType.User ? storedOverrides(session.id, record.metadata) : undefined;
  const info: UserMessage = {
    id: record.id,
    sessionID: session.id,
    time: { created: record.time.created },
    role: MessageRole.User,
    agent,
    model: { providerID: model?.providerID ?? "", modelID: model?.id ?? "" },
    ...(overrides?.system === undefined ? {} : { system: overrides.system }),
    ...(overrides?.tools === undefined ? {} : { tools: overrides.tools }),
  };
  return { info, variant: overrides?.variant ?? model?.variant };
}

export function userInfo(session: SessionInfo, entry: UserProjection): UserMessage {
  return projectUser(session, entry).info;
}

export function messageEntry(session: SessionInfo, entry: ProjectedMessage): LegacyMessage {
  if (entry.kind !== RecordType.User) return assistantEntry(session, entry);
  const { record } = entry;
  // OmO reads the top-level variant when resuming a task, even though the legacy SDK omits it.
  const { info: user, variant } = projectUser(session, entry);
  const info = { ...user, ...(variant === undefined ? {} : { variant }) };
  const partBase = { id: `${record.id}:text`, sessionID: session.id, messageID: record.id };
  const parts: Part[] = [];
  if (record.type === RecordType.User) {
    const shown = restoreMarkers(session.id, record.text, record.metadata);
    parts.push(
      ...(readPromptText(record.metadata?.[promptTextMetadata], shown.text, partBase) ?? [
        { ...partBase, type: PartKind.Text, text: shown.text },
      ]),
    );
    const files = record.files ?? [];
    const stored = readStoredFileProvenance(record.metadata?.[promptFilesMetadata], record);
    const ids = filePartIDs(
      record.id,
      files.map((_, index) => stored[index]),
      new Set(parts.map((part) => part.id)),
    );
    parts.push(
      ...files.map((file, index): Part => {
        const hint = stored[index];
        const uri = file.source.type === PromptFileSourceKind.Uri ? file.source.uri : undefined;
        const source = legacyFileSource(uri, shown.mention(file.mention), hint?.source);
        return {
          ...partBase,
          id: ids[index] ?? `${record.id}:file:${index}`,
          type: PartKind.File,
          mime: hint?.mime ?? file.mime,
          url: uri ?? `data:${file.mime};base64,${file.data}`,
          ...(file.name === undefined ? {} : { filename: file.name }),
          ...(source === undefined ? {} : { source }),
        };
      }),
    );
    parts.push(
      ...(record.agents ?? []).map((attachment, index): Part => {
        const mention = shown.mention(attachment.mention);
        return {
          ...partBase,
          id: `${record.id}:agent:${index}`,
          type: PartKind.Agent,
          name: attachment.name,
          ...(mention === undefined ? {} : { source: legacyMention(mention) }),
        };
      }),
    );
  } else {
    parts.push({ ...partBase, type: PartKind.Text, text: record.text, synthetic: true });
  }
  return { info, parts };
}

function emptyTokens(): AssistantMessage["tokens"] {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

export function idleError(
  record: NativeRecord<typeof RecordType.Idle>,
): NonNullable<AssistantMessage["error"]> {
  return record.error === undefined
    ? {
        name: record.outcome === SessionOutcome.Interrupted ? ErrorName.Aborted : ErrorName.Unknown,
        data: { message: `Session ${record.outcome}` },
      }
    : legacyError(record.error);
}

export function assistantEntry(session: SessionInfo, entry: ProjectedAssistant): LegacyAssistant {
  const { parentID } = entry;
  const { agent, model } = entry.kind === RecordType.Assistant ? entry.record : entry;
  // OmO reads the agent and the variant when it continues a task, even though the legacy SDK omits
  // both: without the agent it leaves out that agent's own tool restrictions.
  const base = {
    id: entry.record.id,
    sessionID: session.id,
    mode: agent,
    agent,
    ...(model?.variant === undefined ? {} : { variant: model.variant }),
  };
  const path = { cwd: session.location.directory, root: session.location.directory };
  switch (entry.kind) {
    case RecordType.Idle: {
      const { record } = entry;
      return {
        info: {
          ...base,
          time: { created: record.time.created, completed: record.time.created },
          role: MessageRole.Assistant,
          parentID,
          modelID: entry.model?.id ?? "",
          providerID: entry.model?.providerID ?? "",
          path,
          cost: 0,
          tokens: emptyTokens(),
          error: idleError(record),
        },
        parts: [],
      };
    }
    case RecordType.Assistant: {
      const { record, idle } = entry;
      const info: AssistantMessage = {
        ...base,
        time: { ...record.time },
        role: MessageRole.Assistant,
        parentID,
        providerID: record.model.providerID,
        modelID: record.model.id,
        path,
        cost: record.cost ?? 0,
        tokens: record.tokens ?? emptyTokens(),
        ...(record.error === undefined ? {} : { error: legacyError(record.error) }),
        ...(record.finish === undefined ? {} : { finish: record.finish }),
      };
      // Content this build can't project is left out; the rest keep the IDs of their native index.
      const parts = record.content.flatMap((content, index): Part[] => {
        const identity = {
          id: `${record.id}:${index}`,
          sessionID: session.id,
          messageID: record.id,
        };
        switch (content.type) {
          case AssistantContentKind.Text:
            return [{ ...identity, type: PartKind.Text, text: content.text }];
          case AssistantContentKind.Reasoning:
            return [
              {
                ...identity,
                type: PartKind.Reasoning,
                text: content.text,
                time: {
                  start: content.time?.created ?? record.time.created,
                  ...(content.time?.completed === undefined ? {} : { end: content.time.completed }),
                },
              },
            ];
          case AssistantContentKind.Tool: {
            const state = legacyToolState(session.id, content);
            if (state === undefined) return [];
            if (state.status === ToolStateStatus.Completed && state.attachments) {
              state.attachments = state.attachments.map((file) => ({
                ...file,
                sessionID: session.id,
                messageID: record.id,
              }));
            }
            return [
              {
                ...identity,
                id: `${record.id}:tool:${content.id}`,
                type: PartKind.Tool,
                callID: content.id,
                tool: legacyName(content.name),
                state,
              },
            ];
          }
          default:
            skippedVariant(session.id, "assistant content", content);
            return [];
        }
      });
      if (info.error === undefined && idle !== undefined) info.error = idleError(idle);
      return { info, parts };
    }
    default:
      return assertNever(entry);
  }
}
