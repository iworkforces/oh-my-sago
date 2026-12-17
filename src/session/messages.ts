import { AssistantMessage, SystemMessage, ToolMessage, UserMessage } from "@opencode/ai/effect";
import type { SessionRequest } from "@opencode/plugin/promise/session";
import type { Hooks } from "@opencode-ai/plugin";
import type { Message as LegacyMessage, Part, ToolPart } from "@opencode-ai/sdk";
import { assertNever } from "../client/errors.js";
import { type JsonRecord, jsonRecord, legacyName } from "../domains/value.js";
import { keptVariant } from "../drift.js";
import {
  ContentKind,
  MediaSourceKind,
  MessageRole,
  PartKind,
  ToolContentKind,
  ToolResultKind,
  ToolStateStatus,
} from "../enums.js";
import { ReturnedAnswers, toolValueText } from "./tool-answers.js";
import { LegacyHook } from "../hooks.js";
import { hideMarkers, showMarkers, storedMarkers } from "./markers.js";
import { type Backing, restore, unsupported } from "./message-restore.js";
import {
  answerTurn,
  isUnknownKind,
  isUnknownRole,
  type KeptMessage,
  pairResults,
  type RequestMessage,
  type RequestPart,
  type RestoredPairing,
  splitTurns,
  type ToolCallPart,
  type ToolResultPart,
} from "./tool-pairing.js";

type RecordMessage = { info: LegacyMessage; parts: Part[] };

/** The state a result shows OmO, or `undefined` for a result kind this build does not know. */
function resultState(result: ToolResultPart, input: JsonRecord): ToolPart["state"] | undefined {
  switch (result.result.type) {
    case ToolResultKind.Error:
      return {
        status: ToolStateStatus.Error,
        input,
        error: toolValueText(result.result.value),
        time: { start: 0, end: 0 },
      };
    case ToolResultKind.Text:
    case ToolResultKind.Json:
      return {
        status: ToolStateStatus.Completed,
        input,
        output: toolValueText(result.result.value),
        title: result.name,
        metadata: {},
        time: { start: 0, end: 0 },
      };
    case ToolResultKind.Content:
      return {
        status: ToolStateStatus.Completed,
        input,
        output: result.result.value
          .flatMap((item) => (item.type === ToolContentKind.Text ? [item.text] : []))
          .join("\n"),
        title: result.name,
        metadata: {},
        time: { start: 0, end: 0 },
        attachments: result.result.value.flatMap((item, index) =>
          item.type === ToolContentKind.File
            ? [
                {
                  type: PartKind.File,
                  id: `${result.id}:attachment:${index}`,
                  sessionID: "",
                  messageID: "",
                  mime: item.mime,
                  url: item.uri,
                  ...(item.name === undefined ? {} : { filename: item.name }),
                },
              ]
            : [],
        ),
      };
    default:
      keptVariant("tool result kind", result.result);
      return undefined;
  }
}

type Identity = Pick<Part, "id" | "sessionID" | "messageID">;

/** What OmO sees of a native part it cannot edit: only its identity. */
const opaque = (identity: Identity): Part => ({
  ...identity,
  type: PartKind.Snapshot,
  snapshot: identity.id,
});

function project(part: RequestPart, identity: Identity, result?: ToolResultPart): Part {
  switch (part.type) {
    case ContentKind.Text:
      return { ...identity, type: PartKind.Text, text: part.text };
    case ContentKind.Reasoning:
      return { ...identity, type: PartKind.Reasoning, text: part.text, time: { start: 0 } };
    case ContentKind.Media: {
      const source = part.media.source;
      let url: string;
      switch (source.type) {
        case MediaSourceKind.Url:
          url = source.url;
          break;
        case MediaSourceKind.Ref:
          url = source.id;
          break;
        case MediaSourceKind.Base64:
          url = `data:${source.mediaType};base64,${source.data}`;
          break;
        case MediaSourceKind.Bytes:
          url = `data:${source.mediaType};base64,${Buffer.from(source.data).toString("base64")}`;
          break;
        default:
          keptVariant("media source", source);
          return opaque(identity);
      }
      return {
        ...identity,
        type: PartKind.File,
        mime: part.media.mediaType,
        url,
        ...(part.filename === undefined ? {} : { filename: part.filename }),
      };
    }
    case ContentKind.ToolCall: {
      const parsed = jsonRecord.safeParse(part.input);
      const input = parsed.success ? structuredClone(parsed.data) : {};
      const state: ToolPart["state"] | undefined =
        result === undefined
          ? { status: ToolStateStatus.Running, input, time: { start: 0 } }
          : resultState(result, input);
      return state === undefined
        ? opaque(identity)
        : {
            ...identity,
            type: PartKind.Tool,
            callID: part.id,
            tool: legacyName(part.name),
            state,
          };
    }
    case ContentKind.ToolResult: {
      const state = resultState(part, {});
      return state === undefined
        ? opaque(identity)
        : {
            ...identity,
            type: PartKind.Tool,
            callID: part.id,
            tool: legacyName(part.name),
            state,
          };
    }
    // These controls have no editable legacy representation; their backing remains opaque.
    case ContentKind.Compaction:
    case ContentKind.Effort:
      return opaque(identity);
    default:
      keptVariant("content kind", part);
      return opaque(identity);
  }
}

/** Copies the identity and metadata fields the adapter carries into a rebuilt message. */
function nativeFields(native: RequestMessage) {
  return {
    ...("id" in native ? { id: native.id } : {}),
    ...("metadata" in native ? { metadata: native.metadata } : {}),
    ...("providerMetadata" in native ? { providerMetadata: native.providerMetadata } : {}),
    ...("native" in native ? { native: native.native } : {}),
  };
}

// Schema constructors copy nested values and omit plugin metadata. Assign after construction
// to preserve references to restored native parts and metadata.
function withNativeParts<M extends RequestMessage>(
  instance: M,
  content: NoInfer<Extract<RequestMessage, { readonly role: M["role"] }>["content"]>,
  fields?: ReturnType<typeof nativeFields>,
): RequestMessage {
  return Object.assign(instance, fields, { content });
}

function message(
  info: LegacyMessage,
  native: RequestMessage | undefined,
  claimed: Set<RequestMessage>,
  content: RequestPart[],
): RequestMessage {
  if (native !== undefined && isUnknownRole(native)) {
    // A role this build does not know cannot be rebuilt: the message returns as sent, once, or the
    // request is rejected like any edit that cannot be represented.
    const untouched =
      !claimed.has(native) &&
      content.length === native.content.length &&
      content.every((part, index) => part === native.content[index]);
    if (!untouched) return unsupported("message of an unknown role");
    claimed.add(native);
    return native;
  }
  const legacyRole =
    native?.role === MessageRole.System
      ? MessageRole.User
      : native?.role === MessageRole.Tool
        ? MessageRole.Assistant
        : native?.role;
  const role = legacyRole === info.role && native !== undefined ? native.role : info.role;
  // Only the first record that keeps a native message's role inherits its identity and metadata.
  const owned = native !== undefined && role === native.role && !claimed.has(native);
  if (owned) claimed.add(native);
  if (
    owned &&
    content.length === native.content.length &&
    content.every((part, index) => part === native.content[index])
  )
    return native;
  const base = owned ? nativeFields(native) : native === undefined ? { id: info.id } : {};
  switch (role) {
    case MessageRole.System: {
      const parts = content.filter(
        (part) =>
          isUnknownKind(part) || part.type === ContentKind.Text || part.type === ContentKind.Effort,
      );
      if (parts.length !== content.length) return unsupported("system message content");
      return withNativeParts(new SystemMessage({ role, content: [] }), parts, base);
    }
    case MessageRole.User: {
      const parts = content.filter(
        (part) =>
          isUnknownKind(part) || part.type === ContentKind.Text || part.type === ContentKind.Media,
      );
      if (parts.length !== content.length) return unsupported("user message content");
      return withNativeParts(new UserMessage({ role, content: [] }), parts, base);
    }
    case MessageRole.Assistant: {
      const parts = content.filter(
        (part) => isUnknownKind(part) || part.type !== ContentKind.Effort,
      );
      if (parts.length !== content.length) return unsupported("assistant message content");
      return withNativeParts(new AssistantMessage({ role, content: [] }), parts, base);
    }
    case MessageRole.Tool: {
      const parts = content.filter(
        (part) => isUnknownKind(part) || part.type === ContentKind.ToolResult,
      );
      if (parts.length !== content.length) return unsupported("tool message content");
      return withNativeParts(new ToolMessage({ role, content: [] }), parts, base);
    }
    default:
      return assertNever(role);
  }
}

/**
 * Puts each message of an unknown role back directly after the output message standing for the
 * message it followed, which for a run of them is the one before. One that led its turn goes
 * first. One whose predecessor has no output message, such as a tool message left without
 * results, follows `fallback`, the last repaired message, behind any that went there before it.
 */
function keepInPlace(
  known: readonly RequestMessage[],
  kept: readonly KeptMessage[],
  standing: ReadonlyMap<RequestMessage, RequestMessage>,
  fallback: RequestMessage | undefined,
): RequestMessage[] {
  const stands = new Map(standing);
  const following = new Map<RequestMessage | undefined, RequestMessage[]>();
  for (const { native, after } of kept) {
    const anchor = after === undefined ? undefined : (stands.get(after) ?? fallback);
    const group = following.get(anchor);
    if (group === undefined) following.set(anchor, [native]);
    else group.push(native);
    stands.set(native, native);
  }
  const place = (current: RequestMessage): RequestMessage[] => [
    current,
    ...(following.get(current) ?? []).flatMap(place),
  ];
  return [...(following.get(undefined) ?? []).flatMap(place), ...known.flatMap(place)];
}

function restoreTurns(
  messages: readonly RequestMessage[],
  pairing: RestoredPairing,
): RequestMessage[] {
  return splitTurns(messages).flatMap((turn) => {
    const { assistant, batches, rest, kept } = answerTurn(turn, pairing);
    const repaired: RequestMessage[] = [];
    // The output message that stands for each known native message of the turn.
    const standing = new Map<RequestMessage, RequestMessage>();
    if (assistant !== undefined) {
      const { native, content } = assistant;
      const rebuilt =
        content.length === native.content.length
          ? native
          : withNativeParts(
              new AssistantMessage({ role: native.role, content: [] }),
              content,
              nativeFields(native),
            );
      repaired.push(rebuilt);
      standing.set(native, rebuilt);
    }
    const claimed = new Set<RequestMessage>();
    for (const { native, content } of batches) {
      const owner = native !== undefined && !claimed.has(native) ? native : undefined;
      if (owner !== undefined) {
        claimed.add(owner);
        if (
          content.length === owner.content.length &&
          content.every((part, index) => part === owner.content[index])
        ) {
          repaired.push(owner);
          standing.set(owner, owner);
          continue;
        }
      }
      const rebuilt = withNativeParts(
        new ToolMessage({ role: MessageRole.Tool, content: [] }),
        content,
        owner === undefined ? undefined : nativeFields(owner),
      );
      repaired.push(rebuilt);
      if (owner !== undefined) standing.set(owner, rebuilt);
    }
    for (const native of rest) standing.set(native, native);
    return keepInPlace([...repaired, ...rest], kept, standing, repaired.at(-1));
  });
}

export const reminderBlock: RegExp = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
function cleanTurn(
  sessionID: string,
  turn: readonly RequestMessage[],
  shown: ReadonlySet<string>,
  returned?: ReturnedAnswers,
): {
  messages: RequestMessage[];
  kept: ReadonlySet<string>;
} {
  const kept = new Set<string>();
  const messages = turn.flatMap((native): RequestMessage[] => {
    if (native.role === MessageRole.Tool) returned?.add(native.content);
    if (native.role !== MessageRole.User) return [native];
    if (returned?.alreadyReturned(native) === true) return [];
    const fromOmO =
      storedMarkers(sessionID, native.metadata).length > 0 ||
      native.content.some(
        (part) => part.type === ContentKind.Text && hideMarkers(part.text).markers.length > 0,
      );
    let changed = false;
    const content = native.content.flatMap((part): (typeof native.content)[number][] => {
      if (part.type !== ContentKind.Text) return [part];
      const { text: unmarked, markers } = hideMarkers(part.text);
      let removed = markers.length > 0;
      const cleaned = unmarked
        .replace(reminderBlock, (block) => {
          if (!kept.has(block) && !(fromOmO && shown.has(block))) {
            kept.add(block);
            return block;
          }
          removed = true;
          return "";
        })
        .trim();
      if (!removed) return [part];
      changed = true;
      return cleaned === "" ? [] : [{ ...part, text: cleaned }];
    });
    if (!changed) return [native];
    return content.length === 0
      ? []
      : [
          withNativeParts(
            new UserMessage({ role: native.role, content: [] }),
            content,
            nativeFields(native),
          ),
        ];
  });
  return { messages, kept };
}

const prompting = (native: RequestMessage): boolean => native.role !== MessageRole.Assistant;

/**
 * Shows the model OmO's internal prompts as written for it: without OmO's markers, and without a
 * `<system-reminder>` block the model was already shown. OmO records a background notice without a
 * reply while its parent looks busy, then sends the same notice to wake the parent; when another
 * wake took the first in, both reach the model side by side. OmO also sends a notice again, merged
 * with any newer one, when no assistant output shows up within seconds of the first send, although
 * the model may have read and answered it by then. So a block is dropped when an earlier user
 * message of its turn carries it, or when OmO repeats it from an earlier turn; a user's own message
 * keeps what it quotes. OpenCode reports a child's answer to its parent as the
 * child's turn ends, also when a tool of the parent already returned that answer, so that report is
 * dropped too. A message left empty is dropped, unless that leaves its turn with nothing to answer:
 * the repeat alone is then asking, and the turn keeps it.
 */
export function cleanInternalPrompts(
  sessionID: string,
  messages: readonly RequestMessage[],
): RequestMessage[] {
  const shown = new Set<string>();
  const returned = new ReturnedAnswers(messages);
  return splitTurns(messages).flatMap((turn) => {
    let cleaned = cleanTurn(sessionID, turn, shown, returned);
    if (turn.some(prompting) && !cleaned.messages.some(prompting))
      // Tool messages are never removed, so a repeat-only turn has no local results.
      cleaned = cleanTurn(sessionID, turn, new Set());
    for (const block of cleaned.kept) shown.add(block);
    return cleaned.messages;
  });
}

export async function transformMessages(event: SessionRequest, hooks: Hooks): Promise<void> {
  const hook = hooks[LegacyHook.MessagesTransform];
  if (hook === undefined) return;
  const messages = new Map<string, RequestMessage>();
  const parts = new Map<string, Backing>();
  const source = pairResults(event.messages);
  const output: { messages: RecordMessage[] } = {
    messages: event.messages.map((native, index) => {
      const id = native.id ?? `omsago:request:${index}`;
      messages.set(id, native);
      const base = { id, sessionID: event.sessionID, time: { created: 0 } };
      const unknownRole = isUnknownRole(native);
      const info: LegacyMessage =
        native.role === MessageRole.User || native.role === MessageRole.System
          ? {
              ...base,
              role: MessageRole.User,
              agent: "",
              model: { providerID: event.model.providerID, modelID: event.model.id },
            }
          : {
              ...base,
              role: MessageRole.Assistant,
              parentID: "",
              modelID: event.model.id,
              providerID: event.model.providerID,
              mode: "",
              path: { cwd: "", root: "" },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            };
      // OmO reads its markers back from the text a user prompt was stored without.
      const marked =
        native.role === MessageRole.User
          ? native.content.findLastIndex((part) => part.type === ContentKind.Text)
          : -1;
      return {
        info,
        parts: native.content.map((part, partIndex) => {
          const result = part.type === ContentKind.ToolCall ? source.answers.get(part) : undefined;
          const identity = {
            id: `omsago:request:${index}:${partIndex}`,
            sessionID: event.sessionID,
            messageID: id,
          };
          // The parts of a message of an unknown role are opaque, whatever their kind.
          const projected = unknownRole ? opaque(identity) : project(part, identity, result);
          if (partIndex === marked && projected.type === PartKind.Text)
            projected.text = showMarkers(event.sessionID, projected.text, native.metadata);
          parts.set(projected.id, {
            native: part,
            before: structuredClone(projected),
            ...(result === undefined ? {} : { result }),
          });
          return projected;
        }),
      };
    }),
  };
  await hook({}, output);
  const edits = new Map<ToolResultPart, ToolResultPart>();
  const origins = new Map<RequestPart, ToolCallPart | ToolResultPart>();
  const converted = output.messages.map((record) => ({
    record,
    content: record.parts.flatMap((part) => {
      const backing = parts.get(part.id);
      const content = restore(part, backing, edits);
      const native = backing?.native;
      if (native?.type === ContentKind.ToolCall || native?.type === ContentKind.ToolResult) {
        for (const restored of content) origins.set(restored, native);
      }
      return content;
    }),
  }));
  const claimed = new Set<RequestMessage>();
  const restored = converted.map(({ record, content }) =>
    message(
      record.info,
      messages.get(record.info.id),
      claimed,
      content.map((part) => {
        if (part.type !== ContentKind.ToolResult) return part;
        const edit = edits.get(part);
        if (edit === undefined) return part;
        origins.set(edit, part);
        return edit;
      }),
    ),
  );
  event.messages = restoreTurns(restored, { source, origins, edits });
}
