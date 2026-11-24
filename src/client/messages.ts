import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { SessionMessagesResponse, UserMessage } from "@opencode-ai/sdk";
import { z } from "zod";
import { RecordType, SessionOutcome } from "../enums.js";
import { assertNever, BridgeError } from "./errors.js";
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
  records: readonly SessionMessageInfo[],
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
        assertNever(record);
    }
  }
  if (pending !== undefined) yield pending;
}

/** Project a full snapshot, or just the known messages targeted by a passive event batch. */
export function* legacyMessageEntries(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  ids?: ReadonlySet<string>,
): Generator<LegacyMessage, void> {
  if (ids?.size === 1) {
    const record = records.at(-1);
    // A final native assistant has its own model and no following idle to annotate it.
    // Its only prefix dependency is the nearest user-like record in THIS snapshot.
    if (record?.type === RecordType.Assistant && ids.has(record.id)) {
      const parentID = records.findLast(isUserRecord)?.id ?? "";
      yield assistantEntry(session, { kind: RecordType.Assistant, record, parentID });
      return;
    }
  }
  for (const entry of projectedMessages(session, records)) {
    if (ids === undefined || ids.has(entry.record.id)) yield messageEntry(session, entry);
  }
}

export function legacyMessages(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
): SessionMessagesResponse {
  return Array.from(legacyMessageEntries(session, records));
}

export function legacyMessagePage(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  { limit, before }: { readonly limit: number; readonly before: MessageCursor | undefined },
): { readonly messages: SessionMessagesResponse; readonly nextCursor?: string } {
  if (limit === 0) return { messages: [] };
  // Grow with the history, not the requested limit; rotate only if a slot was overwritten.
  const tail: ProjectedMessage[] = [];
  let next = 0;
  let more = false;
  let found = before === undefined;
  for (const entry of projectedMessages(session, records)) {
    if (entry.record.id === before?.id && entry.record.time.created === before.time) {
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
  let latest: Extract<ProjectedMessage, { readonly kind: typeof RecordType.User }> | undefined;
  for (const entry of projectedMessages(session, records)) {
    if (entry.kind === RecordType.User) latest = entry;
  }
  return latest === undefined ? undefined : userInfo(session, latest);
}
