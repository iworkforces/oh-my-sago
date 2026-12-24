import { isDeepStrictEqual } from "node:util";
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
  const busyNow = isBusy(session);

  // Context is in native message order. A waiting child has one terminal marker to skip:
  // the model belongs to the execution that parked it, not one before that execution.
  const end =
    idle === undefined || busyNow
      ? records.length
      : records.findLastIndex(
          (record) => record.type === RecordType.Idle && record.time.created <= idle,
        );
  // Context is read after the session, so a session still reported busy can already have this
  // execution's own idle marker. Only an earlier execution's marker means this one ran no step.
  const latest = records.findLast(
    (record, index) =>
      index < end &&
      (record.type === RecordType.Assistant ||
        (record.type === RecordType.Idle && !(busyNow && record.time.created >= busy))),
  );
  const resolved =
    latest?.type === RecordType.Assistant && latest.time.created >= busy ? latest.model : undefined;
  if (resolved !== undefined || session.model !== undefined || busyNow)
    return { session, model: resolved ?? session.model };
  // A move records its own idle without a step, so the execution that parked a moved session ran
  // no model: the session keeps the one its last step ran on.
  const lastStep = records.findLast(
    (record, index) => index < end && record.type === RecordType.Assistant,
  );
  return { session, model: lastStep?.type === RecordType.Assistant ? lastStep.model : undefined };
}

type Activity = Pick<Subagent, "status" | "retry" | "work">;

/** What the bridge already tracks per session; `sessions` holds only this location's. */
type SubagentSources = {
  readonly sessions: ReadonlyMap<string, SubagentSnapshot>;
  readonly retries: SessionRetries;
  readonly waits: BackgroundWaits;
  readonly holds: IdleHolds;
};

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

type OrderedRow = { readonly created: number; readonly row: Subagent };

function activeRow(
  { session, model }: SubagentSnapshot,
  sources: SubagentSources,
): OrderedRow | undefined {
  if (
    session.parentID === undefined ||
    session.time.archived !== undefined ||
    sources.holds.parked(session.id)
  )
    return undefined;
  const activity = activityOf(session, sources);
  if (activity === undefined) return undefined;
  return {
    created: session.time.created,
    row: {
      id: session.id,
      title:
        session.title === undefined || session.title === ""
          ? (session.agent ?? "Subagent")
          : session.title,
      ...activity,
      ...(model === undefined ? {} : { model }),
    },
  };
}

function descendantRows<T>(
  parentID: string,
  children: (id: string) => Iterable<[string, T]> | undefined,
  project: (child: T) => OrderedRow | undefined,
): Subagent[] {
  const pending = [parentID];
  const seen = new Set(pending);
  const active: OrderedRow[] = [];
  for (let ancestor = pending.pop(); ancestor !== undefined; ancestor = pending.pop()) {
    for (const [id, child] of children(ancestor) ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(id); // Inactive intermediates still connect their descendants.
      const entry = project(child);
      if (entry !== undefined) active.push(entry);
    }
  }
  return active
    .sort(
      (a, b) => a.created - b.created || Number(a.row.id > b.row.id) - Number(a.row.id < b.row.id),
    )
    .map(({ row }) => row);
}

type WatchNode = { readonly parentID: string | undefined; readonly active: OrderedRow | undefined };

/**
 * Only the ordered consumer publishes nodes: a settling session's as it settles, the rest once their
 * batch has been applied.
 */
export class SubagentProjection {
  readonly #sources: SubagentSources;
  readonly #nodes = new Map<string, WatchNode>();
  readonly #children = new Map<string, Map<string, WatchNode>>();

  constructor(sources: SubagentSources) {
    this.#sources = sources;
  }

  has(id: string): boolean {
    return this.#nodes.has(id);
  }

  rows(id: string): Subagent[] {
    return descendantRows(
      id,
      (parent) => this.#children.get(parent),
      (node) => node.active,
    );
  }

  /** Unlike a cursor, a list reads live waits and holds, including changes made in idle hooks. */
  list(parentID: string): Subagent[] {
    const { sessions } = this.#sources;
    if (!sessions.has(parentID)) return [];
    const children = Map.groupBy(sessions, ([, { session }]) => session.parentID);
    return descendantRows(
      parentID,
      (id) => children.get(id),
      (child) => activeRow(child, this.#sources),
    );
  }

  /** Seed and gap recovery reconcile membership too, including sessions no longer present. */
  update(
    ids: Iterable<string> = new Set([...this.#nodes.keys(), ...this.#sources.sessions.keys()]),
  ): Set<string> {
    const scopes = new Set<string>();
    for (const id of ids) {
      const previous = this.#nodes.get(id);
      const snapshot = this.#sources.sessions.get(id);
      const next =
        snapshot === undefined
          ? undefined
          : { parentID: snapshot.session.parentID, active: activeRow(snapshot, this.#sources) };
      if (isDeepStrictEqual(previous, next)) continue;

      if (previous === undefined || next === undefined) scopes.add(id);
      if (previous?.parentID !== undefined) {
        scopes.add(previous.parentID);
        if (previous.parentID !== next?.parentID) {
          const siblings = this.#children.get(previous.parentID);
          siblings?.delete(id);
          if (siblings?.size === 0) this.#children.delete(previous.parentID);
        }
      }
      if (next === undefined) this.#nodes.delete(id);
      else {
        this.#nodes.set(id, next);
        if (next.parentID !== undefined) {
          scopes.add(next.parentID);
          const siblings = this.#children.get(next.parentID) ?? new Map<string, WatchNode>();
          siblings.set(id, next);
          this.#children.set(next.parentID, siblings);
        }
      }
    }
    // Both ends of every changed parent edge are represented by its old/new parents above.
    // Following final links from those seeds covers simultaneous moves and terminates on cycles.
    for (const id of scopes) {
      const parent = this.#nodes.get(id)?.parentID;
      if (parent !== undefined) scopes.add(parent);
    }
    return scopes;
  }
}
