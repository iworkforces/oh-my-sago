import type { SessionRequest } from "@opencode/plugin/promise/session";
import { assertNever } from "../client/errors.js";
import { keptVariant } from "../drift.js";
import { ContentKind, MessageRole, ToolResultKind } from "../enums.js";
import { answering } from "./message-restore.js";

export type RequestMessage = SessionRequest["messages"][number];
export type RequestPart = RequestMessage["content"][number];
export type ToolCallPart = Extract<RequestPart, { readonly type: typeof ContentKind.ToolCall }>;
export type ToolResultPart = Extract<RequestPart, { readonly type: typeof ContentKind.ToolResult }>;
type AssistantMessage = Extract<RequestMessage, { readonly role: typeof MessageRole.Assistant }>;
type ToolMessage = Extract<RequestMessage, { readonly role: typeof MessageRole.Tool }>;

class ByCallID<T> {
  readonly #queues = new Map<string, { readonly items: T[]; next: number }>();

  add(id: string, value: T): void {
    const queue = this.#queues.get(id);
    if (queue === undefined) this.#queues.set(id, { items: [value], next: 0 });
    else queue.items.push(value);
  }

  take(id: string): T | undefined {
    const queue = this.#queues.get(id);
    if (queue === undefined) return undefined;
    const value = queue.items[queue.next++];
    if (queue.next === queue.items.length) this.#queues.delete(id);
    return value;
  }
}

/**
 * Whether a part is of a content kind the pinned types lack. Such a part is kept as the host sent
 * it. The switch ends in `never`, so a member added to the pinned union fails the build here.
 */
export function isUnknownKind(part: RequestPart): part is never {
  switch (part.type) {
    case ContentKind.Text:
    case ContentKind.Reasoning:
    case ContentKind.Media:
    case ContentKind.ToolCall:
    case ContentKind.ToolResult:
    case ContentKind.Compaction:
    case ContentKind.Effort:
      return false;
    default:
      keptVariant("content kind", part);
      return true;
  }
}

/** Whether a message has a role the pinned types lack. Such a message is kept as the host sent it. */
export function isUnknownRole(native: RequestMessage): boolean {
  switch (native.role) {
    case MessageRole.System:
    case MessageRole.User:
    case MessageRole.Assistant:
    case MessageRole.Tool:
      return false;
    default:
      keptVariant("message role", native);
      return true;
  }
}

export function splitTurns(messages: readonly RequestMessage[]): RequestMessage[][] {
  const turns: RequestMessage[][] = [];
  let turn: RequestMessage[] = [];
  for (const native of messages) {
    if (native.role === MessageRole.Assistant) {
      turns.push(turn);
      turn = [];
    }
    turn.push(native);
  }
  turns.push(turn);
  return turns;
}

type SourcePairs = {
  readonly answers: ReadonlyMap<ToolCallPart, ToolResultPart>;
  readonly owners: ReadonlyMap<ToolResultPart, ToolCallPart>;
};

/** Match on the intact history: each call has an inline slot and an overriding external slot. */
export function pairResults(messages: readonly RequestMessage[]): SourcePairs {
  const answers = new Map<ToolCallPart, ToolResultPart>();
  const owners = new Map<ToolResultPart, ToolCallPart>();
  for (const turn of splitTurns(messages)) {
    const inline = new ByCallID<ToolCallPart>();
    const external = new ByCallID<ToolCallPart>();
    const provider = new ByCallID<ToolCallPart>();
    for (const native of turn) {
      // A message of an unknown role takes no part in the pairing around it.
      if (isUnknownRole(native)) continue;
      for (const part of native.content) {
        switch (part.type) {
          case ContentKind.ToolCall:
            if (part.providerExecuted === true) provider.add(part.id, part);
            else {
              inline.add(part.id, part);
              external.add(part.id, part);
            }
            break;
          case ContentKind.ToolResult: {
            const call =
              native.role === MessageRole.Tool
                ? external.take(part.id)
                : (part.providerExecuted === true ? provider : inline).take(part.id);
            if (call === undefined) break;
            owners.set(part, call);
            if (!answers.has(call) || native.role === MessageRole.Tool) answers.set(call, part);
            break;
          }
          case ContentKind.Text:
          case ContentKind.Reasoning:
          case ContentKind.Media:
          case ContentKind.Compaction:
          case ContentKind.Effort:
            break;
          default:
            keptVariant("content kind", part);
        }
      }
    }
  }
  return { answers, owners };
}

export type RestoredPairing = {
  readonly source: SourcePairs;
  readonly origins: ReadonlyMap<RequestPart, ToolCallPart | ToolResultPart>;
  readonly edits: ReadonlyMap<ToolResultPart, ToolResultPart>;
};

type ResultBatch = { readonly native: ToolMessage | undefined; readonly content: ToolResultPart[] };
type AssistantBatch = {
  readonly native: AssistantMessage;
  readonly content: AssistantMessage["content"];
};
/** A message of an unknown role, with the message that came right before it in its turn. */
export type KeptMessage = {
  readonly native: RequestMessage;
  readonly after: RequestMessage | undefined;
};
type AnsweredTurn = {
  readonly assistant: AssistantBatch | undefined;
  readonly batches: readonly ResultBatch[];
  readonly rest: readonly RequestMessage[];
  readonly kept: readonly KeptMessage[];
};
type Pending = {
  readonly call: ToolCallPart;
  readonly original: ToolCallPart | undefined;
  inline?: ToolResultPart;
  external?: { readonly native: ToolMessage; readonly part: ToolResultPart };
};

/** Resolve by native backing, keeping FIFO only for tool parts inserted by the hook. */
export function answerTurn(
  turn: readonly RequestMessage[],
  pairing: RestoredPairing,
): AnsweredTurn {
  const { source, origins, edits } = pairing;
  const pending: Pending[] = [];
  const backed = new Map<ToolCallPart, Pending>();
  const injectedInline = new ByCallID<Pending>();
  const injectedExternal = new ByCallID<Pending>();
  const placed: Pending[] = [];
  const unknown: { readonly native: ToolMessage; readonly part: ToolMessage["content"][number] }[] =
    [];
  const rest: RequestMessage[] = [];
  const kept: KeptMessage[] = [];
  let assistant: AssistantBatch | undefined;
  let previous: RequestMessage | undefined;

  const match = (result: ToolResultPart, injected: ByCallID<Pending>): Pending | undefined => {
    const origin = origins.get(result);
    switch (origin?.type) {
      case ContentKind.ToolResult: {
        const owner = source.owners.get(origin);
        return owner === undefined ? undefined : backed.get(owner);
      }
      // Completing a backed call without a native answer produces a result from the call part.
      case ContentKind.ToolCall:
        return backed.get(origin);
      case undefined:
        return injected.take(result.id);
      default:
        return assertNever(origin);
    }
  };

  for (const native of turn) {
    switch (native.role) {
      case MessageRole.Assistant: {
        const content = native.content.filter((part) => {
          if (part.type === ContentKind.ToolCall && part.providerExecuted !== true) {
            const origin = origins.get(part);
            const original = origin?.type === ContentKind.ToolCall ? origin : undefined;
            const entry: Pending = { call: part, original };
            pending.push(entry);
            if (original !== undefined) backed.set(original, entry);
            else {
              injectedInline.add(part.id, entry);
              injectedExternal.add(part.id, entry);
            }
          }
          if (part.type !== ContentKind.ToolResult || part.providerExecuted === true) return true;
          const entry = match(part, injectedInline);
          if (entry !== undefined && entry.inline === undefined) entry.inline = part;
          return false;
        });
        assistant = { native, content };
        break;
      }
      case MessageRole.Tool:
        for (const part of native.content) {
          if (isUnknownKind(part)) {
            unknown.push({ native, part });
            continue;
          }
          const entry = match(part, injectedExternal);
          if (entry === undefined || entry.external !== undefined) continue;
          entry.external = { native, part };
          placed.push(entry);
        }
        break;
      case MessageRole.User:
      case MessageRole.System:
        rest.push(native);
        break;
      default:
        // Outside the pairing, and not moved with the user and system messages: the caller puts it
        // back after the message it followed.
        keptVariant("message role", native);
        kept.push({ native, after: previous });
    }
    previous = native;
  }

  // Keep the existing placements for independent IDs. Within each ID, a recovered result must
  // precede the next call's retained result, even if the hook dropped the earlier tool message.
  const ordered = new ByCallID<Pending>();
  for (const entry of pending) {
    ordered.add(entry.call.id, entry);
    if (entry.external === undefined) placed.push(entry);
  }
  const batches: ResultBatch[] = [];
  for (const { call } of placed) {
    const entry = ordered.take(call.id);
    if (entry === undefined) continue;
    const { external, inline, original } = entry;
    const answer = original === undefined ? undefined : source.answers.get(original);
    const edit = answer === undefined ? undefined : edits.get(answer);
    // An inline part backed by the projected answer already carries the winning edit.
    const part =
      external?.part ??
      (inline !== undefined && origins.get(inline) === answer
        ? inline
        : (edit ?? inline ?? answer));
    const result: ToolResultPart = part ?? {
      ...answering(entry.call),
      result: { type: ToolResultKind.Error, value: "Tool result missing" },
    };
    const last = batches.at(-1);
    if (external !== undefined && last?.native === external.native) last.content.push(result);
    else batches.push({ native: external?.native, content: [result] });
  }
  // A part of an unknown kind stays with its tool message, after the results that message keeps.
  for (const { native, part } of unknown) {
    const batch = batches.find((candidate) => candidate.native === native);
    if (batch === undefined) batches.push({ native, content: [part] });
    else batch.content.push(part);
  }
  return { assistant, batches, rest, kept };
}
