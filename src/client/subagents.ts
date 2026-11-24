import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { RecordType, SessionStatusKind, SubagentStatus } from "../enums.js";
import type { Subagent } from "../subagents.js";
import { assertNever } from "./errors.js";
import { type BackgroundWaits, type IdleHolds, type SessionRetries, isBusy } from "./sessions.js";

export type SubagentSnapshot = {
  readonly session: SessionInfo;
  readonly model?: Subagent["model"];
};

/** Native assistant records carry the resolved step model, not the session's selection. */
export function subagentSnapshot(
  session: SessionInfo,
  records: readonly SessionMessageInfo[] = [],
): SubagentSnapshot {
  const { busy, idle } = session.time;
  if (session.parentID === undefined || busy === undefined) return { session };

  // Context is in native message order. A waiting child has one terminal marker to skip:
  // the model belongs to the execution that parked it, not one before that execution.
  const end =
    idle === undefined || isBusy(session)
      ? records.length
      : records.findLastIndex(
          (record) => record.type === RecordType.Idle && record.time.created <= idle,
        );
  const latest = records.findLast(
    (record, index) =>
      index < end && (record.type === RecordType.Assistant || record.type === RecordType.Idle),
  );
  const resolved =
    latest?.type === RecordType.Assistant && latest.time.created >= busy ? latest.model : undefined;
  return { session, model: resolved ?? session.model };
}

type Activity = Pick<Subagent, "status" | "retry" | "work">;

/** What the bridge already tracks per session; `sessions` holds only this location's. */
type SubagentSources = {
  readonly sessions: ReadonlyMap<string, SubagentSnapshot>;
  readonly retries: SessionRetries;
  readonly waits: BackgroundWaits;
  readonly holds: IdleHolds;
};

/** Includes the session itself: its deletion or move can also change its own subtree's rows. */
export function addSubagentScopes(
  scopes: Set<string>,
  sessions: ReadonlyMap<string, SubagentSnapshot>,
  sessionID: string,
): void {
  const seen = new Set<string>();
  for (let id: string | undefined = sessionID; id !== undefined && !seen.has(id);) {
    scopes.add(id);
    seen.add(id);
    id = sessions.get(id)?.session.parentID;
  }
}

/**
 * Running work wins over a recorded wait, which only a session that went idle with its own work
 * still running keeps: a later execution's start does not clear it. A wait names the kinds of
 * that work it knows.
 */
function activityOf(
  session: SessionInfo,
  { retries, waits }: SubagentSources,
): Activity | undefined {
  const status = retries.status(session);
  switch (status.type) {
    case SessionStatusKind.Retry:
      return {
        status: SubagentStatus.Retrying,
        retry: { attempt: status.attempt, next: status.next },
      };
    case SessionStatusKind.Busy:
      return { status: SubagentStatus.Running };
    case SessionStatusKind.Idle: {
      const work = waits.work(session.id);
      if (work === undefined) return undefined;
      return work.length === 0
        ? { status: SubagentStatus.Waiting }
        : { status: SubagentStatus.Waiting, work };
    }
    default:
      return assertNever(status);
  }
}

/**
 * Reads active descendants, oldest first, sharing the location's child index within one refresh.
 * A parked child's turn is done until it resumes, though OpenCode still reports it busy.
 */
export function subagentRows(sources: SubagentSources): (parentID: string) => Subagent[] {
  let children: ReadonlyMap<string | undefined, readonly SubagentSnapshot[]> | undefined;
  return (parentID) => {
    if (!sources.sessions.has(parentID)) return [];
    children ??= Map.groupBy(sources.sessions.values(), ({ session }) => session.parentID);
    const pending = [parentID];
    const seen = new Set(pending);
    const active: (SubagentSnapshot & Activity)[] = [];
    for (let ancestor = pending.pop(); ancestor !== undefined; ancestor = pending.pop()) {
      for (const snapshot of children.get(ancestor) ?? []) {
        const { session } = snapshot;
        if (seen.has(session.id)) continue;
        seen.add(session.id);
        // A finished intermediate session can still have active subagents of its own.
        pending.push(session.id);
        if (session.time.archived !== undefined || sources.holds.parked(session.id)) continue;
        const activity = activityOf(session, sources);
        if (activity !== undefined) active.push({ ...snapshot, ...activity });
      }
    }
    return active
      .toSorted(
        (a, b) =>
          a.session.time.created - b.session.time.created ||
          Number(a.session.id > b.session.id) - Number(a.session.id < b.session.id),
      )
      .map(({ session, model, ...activity }) => ({
        id: session.id,
        title:
          session.title === undefined || session.title === ""
            ? (session.agent ?? "Subagent")
            : session.title,
        ...activity,
        ...(model === undefined ? {} : { model }),
      }));
  };
}
