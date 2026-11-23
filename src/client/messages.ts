import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { SessionMessagesResponse, UserMessage } from "@opencode-ai/sdk";
import { RecordType, SessionOutcome } from "../enums.js";
import { assertNever } from "./errors.js";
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
    switch (record.type) {
      case RecordType.AgentSwitched:
        agent = record.agent;
        break;
      case RecordType.ModelSwitched:
        model = record.model;
        break;
      case RecordType.User:
      case RecordType.Synthetic:
      case RecordType.System:
      case RecordType.Skill:
        if (pending !== undefined) yield pending;
        pending = undefined;
        yield { kind: RecordType.User, record, agent, model };
        parentID = record.id;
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

export function legacyMessages(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  limit?: number,
): SessionMessagesResponse {
  if (limit === 0) return [];
  const entries = projectedMessages(session, records);
  const materialize = (entry: ProjectedMessage) => messageEntry(session, entry);
  if (limit === undefined || limit >= records.length) return Array.from(entries, materialize);

  // Grow with the history, not the requested limit; rotate only if a slot was overwritten.
  const tail: ProjectedMessage[] = [];
  let next = 0;
  for (const entry of entries) {
    if (tail.length < limit) tail.push(entry);
    else {
      tail[next] = entry;
      next = (next + 1) % limit;
    }
  }
  return (next === 0 ? tail : tail.slice(next).concat(tail.slice(0, next))).map(materialize);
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
