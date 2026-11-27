import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import type {
  ReasoningPart,
  SessionMessagesResponse,
  TextPart,
  ToolPart,
  UserMessage,
} from "@opencode-ai/sdk";
import { z } from "zod";
import { MessageRole, PartKind, RecordType, SessionOutcome, ToolStateStatus } from "../enums.js";
import { skippedVariant } from "../drift.js";
import { BridgeError } from "./errors.js";
import {
  assistantEntry,
  type LegacyAssistant,
  type LegacyMessage,
  messageEntry,
  type ProjectedAssistant,
  type ProjectedMessage,
  userInfo,
} from "./message-entries.js";

export { legacyError } from "./message-entries.js";

type MessageCursor = { readonly id: string; readonly time: number };
const encodedCursor = z.base64url();
const messageCursor: z.ZodType<MessageCursor> = z.object({
  id: z.string().min(1),
  time: z.number().nonnegative(),
});

export function parseMessageCursor(input: string): MessageCursor {
  try {
    const encoded = encodedCursor.parse(input);
    const decoded: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return messageCursor.parse(decoded);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    throw new BridgeError(400, "Invalid message cursor");
  }
}

function isUserRecord(record: SessionMessageInfo) {
  return (
    record.type === RecordType.User ||
    record.type === RecordType.Synthetic ||
    record.type === RecordType.System ||
    record.type === RecordType.Skill
  );
}

function* projectedMessages(
  session: SessionInfo,
  records: Iterable<SessionMessageInfo>,
): Generator<ProjectedMessage, void> {
  let parentID = "";
  let agent = session.agent ?? "";
  let model = session.model;
  // Ignore switches and non-message records when deciding which assistant an idle can annotate.
  let pending: ProjectedAssistant | undefined;
  for (const record of records) {
    if (isUserRecord(record)) {
      if (pending !== undefined) yield pending;
      pending = undefined;
      yield { kind: RecordType.User, record, agent, model };
      parentID = record.id;
      continue;
    }
    switch (record.type) {
      case RecordType.AgentSwitched:
        agent = record.agent;
        break;
      case RecordType.ModelSwitched:
        model = record.model;
        break;
      case RecordType.Assistant:
        if (pending !== undefined) yield pending;
        pending = { kind: RecordType.Assistant, record, parentID };
        break;
      case RecordType.Idle:
        if (record.outcome === SessionOutcome.Succeeded) break;
        if (pending === undefined)
          pending = { kind: RecordType.Idle, record, parentID, agent, model };
        else if (pending.kind === RecordType.Assistant && pending.idle === undefined)
          pending = { ...pending, idle: record };
        break;
      case RecordType.LocationSwitched:
      case RecordType.Shell:
      case RecordType.Compaction:
        break;
      default:
        // A newer host's record: the records around it project as if it were absent.
        skippedVariant(session.id, "record type", record);
    }
  }
  if (pending !== undefined) yield pending;
}

export function* legacyMessageEntries(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
): Generator<LegacyMessage, void> {
  for (const entry of projectedMessages(session, records)) yield messageEntry(session, entry);
}

/** A part live fragments extend; open text and reasoning carry the ordinal their fragments use. */
export type StreamedPart =
  | { readonly part: TextPart | ReasoningPart; readonly ordinal: number }
  | { readonly part: ToolPart };

/**
 * The parts of a running assistant that live stream fragments extend. The host ends text on the
 * last text entry and reasoning on the last unfinished one, so those are open while they hold no
 * text or no end time. Only a tool whose call is running reports progress.
 *
 * Each step numbers its text and its reasoning from 0, and their Started events append those
 * parts in that order. A step gets a fresh record unless it retries before any output, so an open
 * part's ordinal is its place among the record's parts of that kind.
 */
export function* streamedParts({ info, parts }: LegacyMessage): Generator<StreamedPart, void> {
  if (info.role !== MessageRole.Assistant || info.time.completed !== undefined) return;
  const texts = parts.filter((part): part is TextPart => part.type === PartKind.Text);
  const text = texts.at(-1);
  if (text !== undefined && text.text === "") yield { part: text, ordinal: texts.length - 1 };
  const reasonings = parts.filter(
    (part): part is ReasoningPart => part.type === PartKind.Reasoning,
  );
  const reasoning = reasonings.findLastIndex((part) => part.time.end === undefined);
  const open = reasonings[reasoning];
  if (open !== undefined) yield { part: open, ordinal: reasoning };
  for (const part of parts)
    if (part.type === PartKind.Tool && part.state.status === ToolStateStatus.Running)
      yield { part };
}

export function legacyMessages(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
): SessionMessagesResponse {
  return Array.from(legacyMessageEntries(session, records));
}

type PageQuery = { readonly limit: number; readonly before: MessageCursor | undefined };

/** Narrow the fresh native window, not the projected message or cursor semantics. */
function* pageRecords(records: readonly SessionMessageInfo[], { limit, before }: PageQuery) {
  if (limit >= records.length) {
    yield* records;
    return;
  }
  // An ID and creation time locate a native record, not necessarily a projected message.
  // Include the anchor itself so the normal projector can reject hidden/annotating idles.
  const end =
    before === undefined
      ? records.length
      : records.findLastIndex(
          (record) => record.id === before.id && record.time.created === before.time,
        );
  if (end < 0) return;
  let start = end <= limit ? 0 : end;
  let definite = 0;
  let needsParent = false;
  let needsAgent = false;
  let needsModel = false;
  while (start > 0) {
    const record = records[--start];
    if (record === undefined) continue;
    const user = isUserRecord(record);
    if (user) needsParent = false;
    // Both kinds unconditionally project and reset pending idle state. This extra row
    // is a fence: nothing earlier can be returned or affect idle grouping after it.
    if ((user || record.type === RecordType.Assistant) && ++definite > limit) break;
    // An orphan idle inherits from its preceding user and any intervening switches.
    // An orphan before the first of the last 'limit' definite rows cannot be returned.
    if (user) {
      needsAgent = true;
      needsModel = true;
    } else if (record.type === RecordType.Assistant) needsParent = true;
    else if (record.type === RecordType.AgentSwitched) needsAgent = false;
    else if (record.type === RecordType.ModelSwitched) needsModel = false;
  }
  // Seed only inherited state used inside the window, in native order. A page of
  // assistants needs no switch history; a page of users may need both switches.
  const seed: SessionMessageInfo[] = [];
  for (let i = start - 1; i >= 0 && (needsParent || needsAgent || needsModel); i--) {
    const record = records[i];
    if (record === undefined) continue;
    if (needsParent && isUserRecord(record)) needsParent = false;
    else if (needsAgent && record.type === RecordType.AgentSwitched) needsAgent = false;
    else if (needsModel && record.type === RecordType.ModelSwitched) needsModel = false;
    else continue;
    seed.push(record);
  }
  yield* seed.reverse();
  for (let i = start; i <= end && i < records.length; i++) {
    const record = records[i];
    if (record !== undefined) yield record;
  }
}

export function legacyMessagePage(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  query: PageQuery,
): { readonly messages: SessionMessagesResponse; readonly nextCursor?: string } {
  const { limit, before } = query;
  if (limit === 0) return { messages: [] };
  // Grow with the history, not the requested limit; rotate only if a slot was overwritten.
  const tail: ProjectedMessage[] = [];
  let next = 0;
  let more = false;
  let found = before === undefined;
  for (const entry of projectedMessages(session, pageRecords(records, query))) {
    if (
      before !== undefined &&
      entry.record.id === before.id &&
      entry.record.time.created === before.time
    ) {
      found = true;
      break;
    }
    if (tail.length < limit) tail.push(entry);
    else {
      more = true;
      tail[next] = entry;
      next = (next + 1) % limit;
    }
  }
  if (!found) throw new BridgeError(400, "Message cursor is no longer in session context");

  const page = next === 0 ? tail : tail.slice(next).concat(tail.slice(0, next));
  const messages = page.map((entry) => messageEntry(session, entry));
  const oldest = page[0]?.record;
  if (!more || oldest === undefined) return { messages };
  const anchor: MessageCursor = { id: oldest.id, time: oldest.time.created };
  return { messages, nextCursor: Buffer.from(JSON.stringify(anchor)).toString("base64url") };
}

export function legacyMessage(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  id: string,
): LegacyMessage | undefined {
  for (const entry of projectedMessages(session, records)) {
    if (entry.record.id === id) return messageEntry(session, entry);
  }
  return undefined;
}

export function legacyReply(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  admissionID: string,
): LegacyAssistant | undefined {
  let admitted = false;
  let reply: ProjectedAssistant | undefined;
  for (const entry of projectedMessages(session, records)) {
    if (!admitted) admitted = entry.record.id === admissionID;
    else if (entry.kind !== RecordType.User) reply = entry;
  }
  return reply === undefined ? undefined : assistantEntry(session, reply);
}

export function latestUserInfo(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
): UserMessage | undefined {
  let index = records.length;
  while (index > 0) {
    const record = records[--index];
    if (record === undefined || !isUserRecord(record)) continue;

    // Only the closest switch of each kind before this user contributes to its metadata.
    let agent: string | undefined;
    let model: SessionInfo["model"];
    while (index > 0 && (agent === undefined || model === undefined)) {
      const previous = records[--index];
      if (previous?.type === RecordType.AgentSwitched) agent ??= previous.agent;
      else if (previous?.type === RecordType.ModelSwitched) model ??= previous.model;
    }
    return userInfo(session, {
      kind: RecordType.User,
      record,
      agent: agent ?? session.agent ?? "",
      model: model ?? session.model,
    });
  }
  return undefined;
}
