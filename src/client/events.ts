import { setTimeout as sleep } from "node:timers/promises";
import { type Plugin, Rpc } from "@opencode/plugin";
import type { OpenCodeEvent, SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { SelectedEvent } from "@opencode/client/promise/api";
import type { Event, EventTodoUpdated } from "@opencode-ai/sdk";
import type { Todo } from "@opencode-ai/sdk/v2";
import { z } from "zod";
import {
  ErrorName,
  GoalStatus,
  LegacyEventType,
  RpcErrorKind,
  SessionEventType,
  SessionStatusKind,
  goalStatuses,
} from "../enums.js";
import { NativeSessionHook } from "../hooks.js";
import type { Subagent, SubagentWatchInput, SubagentWatchSnapshot } from "../subagents.js";
import { BridgeError, assertNever } from "./errors.js";
import { legacyError, legacyMessageEntries } from "./messages.js";
import { QueuedStarts } from "./queued-starts.js";
import {
  type BackgroundWaits,
  type IdleHolds,
  type RetryStatus,
  type SessionRetries,
  currentRetry,
  isBusy,
  legacySession,
  listSessions,
  retryStatus,
} from "./sessions.js";
import { abortedBy, raceAbort } from "./signal.js";
import type { ClientSessionState } from "./state.js";
import { SubagentWatch } from "./subagent-watch.js";
import {
  addSubagentScopes,
  subagentRows,
  subagentSnapshot,
  type SubagentSnapshot,
} from "./subagents.js";
import { forSession } from "./toast-session.js";
import { checkpointTodos, currentTodoUpdate, todoCheckpointKey } from "./todos.js";

const types = [
  SessionEventType.Created,
  SessionEventType.Deleted,
  SessionEventType.Renamed,
  SessionEventType.Moved,
  SessionEventType.AgentSelected,
  SessionEventType.ModelSelected,
  SessionEventType.MetadataUpdated,
  SessionEventType.Permissions,
  SessionEventType.Archived,
  SessionEventType.Unarchived,
  SessionEventType.ExecutionStarted,
  SessionEventType.ExecutionSucceeded,
  SessionEventType.ExecutionFailed,
  SessionEventType.ExecutionInterrupted,
  SessionEventType.InboxDelivered,
  SessionEventType.Synthetic,
  SessionEventType.StepStarted,
  SessionEventType.StepEnded,
  SessionEventType.StepFailed,
  SessionEventType.TextDelta,
  SessionEventType.TextEnded,
  SessionEventType.ReasoningDelta,
  SessionEventType.ReasoningEnded,
  SessionEventType.ToolCalled,
  SessionEventType.ToolProgress,
  SessionEventType.ToolSuccess,
  SessionEventType.ToolFailed,
  SessionEventType.RetryScheduled,
  SessionEventType.CompactionStarted,
  SessionEventType.CompactionEnded,
  SessionEventType.CompactionFailed,
] as const;

type NativeEvent = SelectedEvent<OpenCodeEvent, (typeof types)[number]>;

const settles: ReadonlySet<NativeEvent["type"]> = new Set([
  SessionEventType.ExecutionSucceeded,
  SessionEventType.ExecutionFailed,
  SessionEventType.ExecutionInterrupted,
]);

/** Queued live changes take precedence over retry state read during catch-up. */
const retryTransitions: ReadonlySet<NativeEvent["type"]> = new Set([
  ...settles,
  SessionEventType.ExecutionStarted,
  SessionEventType.StepStarted,
  SessionEventType.RetryScheduled,
  SessionEventType.Moved,
  SessionEventType.Deleted,
]);

/** High-frequency events whose only effect is a fresh message diff; back-to-back ones collapse. */
function passiveTarget(event: NativeEvent): string | undefined {
  if (
    event.type === SessionEventType.TextDelta ||
    event.type === SessionEventType.ReasoningDelta ||
    event.type === SessionEventType.ToolProgress
  )
    return event.data.assistantMessageID;
  return undefined;
}

const nativeQueueLimit = 256;

/** The part of OpenCode's `/goal` RPC the bridge reads. */
const goalRpc = Rpc.define({
  id: "opencode.goal",
  methods: {
    get: {
      input: z.object({ sessionID: z.string() }),
      output: z.object({ status: z.enum(goalStatuses) }).nullable(),
    },
  },
  events: {},
});
/** OpenCode's answer to a call no plugin serves, as when its `/goal` plugin is disabled. */
const unavailableRpc = z.object({ type: z.literal(RpcErrorKind.Unavailable) });

/** Delay before resubscribing after the native stream fails or ends, doubled per failed attempt. */
const reconnectDelay = { initialMs: 100, maxMs: 5_000 } as const;

/** How long `start` waits for the seed snapshot and `stop` waits for an event handler in flight. */
export interface EventBounds {
  readonly startMs: number;
  readonly stopMs: number;
}

const defaultBounds: EventBounds = { startMs: 15_000, stopMs: 5_000 };

interface Connection {
  readonly controller: AbortController;
  /** Whether a resync has caught up on the gap before this connection; only then does backoff reset. */
  synced: boolean;
}

/** `seed` loads the initial snapshots silently; a resync announces what a gap before `connection` hid. */
const seed = Symbol("seed");
type Resync = { readonly connection: Connection };
interface CatchUpRetry {
  readonly delay: number;
  readonly sessionID: string;
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
}
/** A held child's idle, announced before its turn ends; see `IdleHolds`. */
type Early = { readonly early: string };
type Queued = NativeEvent | typeof seed | Resync | Early | { readonly catchUpRetry: CatchUpRetry };

/**
 * v1 todos carry no `id`; OmO keys them by content and priority. The legacy SDK defines no
 * compaction start or failure, but OmO's compaction registry reads both, by session only.
 */
export type LegacyEvent =
  | Exclude<Event, EventTodoUpdated>
  | { type: typeof LegacyEventType.TodoUpdated; properties: { sessionID: string; todos: Todo[] } }
  | {
      type:
        | typeof LegacyEventType.SessionCompactionStarted
        | typeof LegacyEventType.SessionCompactionFailed;
      properties: { sessionID: string };
    };

export interface LegacyEventSink {
  // Method syntax keeps OmO's `Hooks`, typed against the id-carrying todo, assignable here.
  event?(input: { event: LegacyEvent }): Promise<void>;
}

export interface ClientEvents {
  start(hooks: LegacyEventSink, notices?: boolean): Promise<void>;
  queued(parentID: string, taskID: string): void;
  /** Starts no handler from now on and waits up to `stopMs` for the one in flight; idempotent. */
  stop(): Promise<void>;
  /** A session's descendants doing work now, from the snapshots of this location's sessions. */
  subagents(parentID: string): Subagent[];
  watchSubagents(input: SubagentWatchInput, signal: AbortSignal): Promise<SubagentWatchSnapshot>;
}

export function clientEvents(
  context: Plugin.Context,
  retries: SessionRetries,
  waits: BackgroundWaits,
  holds: IdleHolds,
  state: ClientSessionState,
  bounds: Partial<EventBounds> = {},
): ClientEvents {
  const { startMs, stopMs } = { ...defaultBounds, ...bounds };
  const controller = new AbortController();
  const sessions = new Map<string, SubagentSnapshot>();
  const readSubagents = () => subagentRows({ sessions, retries, waits, holds });
  const watches = new SubagentWatch(readSubagents, (sessionID) => sessions.has(sessionID));
  const seeded = Promise.withResolvers<void>();
  // Keep immutable comparison values, not payloads a legacy hook may mutate after delivery.
  type Signature = { info: string; parts: Map<string, string> };
  const messages = new Map<
    string,
    { entries: Map<string, Signature>; recordCount: number; needsFull: boolean }
  >();
  const invalidateMessages = (sessionID: string): void => {
    const cached = messages.get(sessionID);
    if (cached !== undefined) cached.needsFull = true;
  };
  /** The latest `time.idle` per session that OmO has been told about, so a resync can spot missed turns. */
  const settled = new Map<string, number | undefined>();
  /** Idle times a resync announced; the stream's own settle event for that turn is then a duplicate. */
  const resynced = new Map<string, number>();
  /**
   * OpenCode starts one plugin instance, and so one OmO runtime, per location, but publishes every
   * location's session events on one bus. A bridge announces only its own location's sessions, or
   * each runtime would answer every turn: N idles, N todo-continuation countdowns and N prompts.
   */
  const owns = (session: SessionInfo): boolean =>
    session.location.directory === context.location.directory;
  /** Sessions of other locations, whose events need no snapshot unless a move brings them here. */
  const foreign = new Set<string>();
  let running: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let starts: QueuedStarts | undefined;
  // Keep failed attempts until a fresh snapshot, a live transition, or the next stream gap.
  const catchUpRetries = new Map<string, CatchUpRetry>();
  const cancelCatchUp = (sessionID: string): void => {
    const retry = catchUpRetries.get(sessionID);
    if (retry === undefined) return;
    clearTimeout(retry.timer);
    retry.controller.abort();
    catchUpRetries.delete(sessionID);
  };
  const forget = (sessionID: string): void => {
    sessions.delete(sessionID);
    messages.delete(sessionID);
    settled.delete(sessionID);
    resynced.delete(sessionID);
    foreign.delete(sessionID);
    retries.clear(sessionID);
    waits.delete(sessionID);
    holds.delete(sessionID);
    state.delete(sessionID);
  };
  /** Stops serving a session that belongs to another location, forgetting it if it moved away. */
  const disown = (sessionID: string): void => {
    cancelCatchUp(sessionID);
    if (sessions.has(sessionID)) forget(sessionID);
    else retries.clear(sessionID);
    foreign.add(sessionID);
  };
  const halt = async (): Promise<void> => {
    retries.stop();
    controller.abort();
    if (running === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(true);
      }, stopMs);
    });
    try {
      // Only this wait is bounded: racing each handler would let the next event overtake it.
      if (await Promise.race([running.then(() => false), expired]))
        console.error(`Client bridge stopped while an event handler ran past ${stopMs}ms`);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    queued: (parentID, taskID) => starts?.queued(parentID, taskID),
    async start(hooks: LegacyEventSink, notices = true): Promise<void> {
      if (stopping !== undefined) throw new BridgeError(409, "The client bridge is stopped");
      if (running !== undefined)
        throw new BridgeError(409, "The client bridge event subscription already started");
      const run = new AbortController();
      const signal = AbortSignal.any([controller.signal, run.signal]);
      const options = { signal };
      const ready = Promise.withResolvers<void>();
      const stopped = (error: unknown): boolean => abortedBy(signal, error);
      const emit = async (sessionID: string, event: LegacyEvent): Promise<void> => {
        // Once stopped, no handler starts: the rest of a batch, a resync or the seed unwinds here.
        signal.throwIfAborted();
        try {
          await forSession(sessionID, async () => {
            await hooks.event?.({ event });
          });
        } catch (error) {
          if (stopped(error)) throw error;
          console.error("Client bridge event handler failed", { type: event.type, error });
        }
      };
      const status = (
        sessionID: string,
        value: typeof SessionStatusKind.Busy | typeof SessionStatusKind.Idle | RetryStatus,
      ): LegacyEvent => ({
        type: LegacyEventType.SessionStatus,
        properties: { sessionID, status: typeof value === "string" ? { type: value } : value },
      });
      const emitMessages = async (
        session: SessionInfo,
        records: readonly SessionMessageInfo[],
        changedIDs?: ReadonlySet<string>,
      ): Promise<void> => {
        const previous = messages.get(session.id);
        // Only a batch made entirely of targeted stream fragments may use a partial diff.
        // Startup, lifecycle events and recovery always establish an authoritative full snapshot.
        const partial =
          previous !== undefined &&
          !previous.needsFull &&
          changedIDs !== undefined &&
          previous.recordCount === records.length &&
          Array.from(changedIDs).every((id) => previous.entries.has(id));
        const updated = new Map<string, Signature>();
        for (const { info, parts } of legacyMessageEntries(
          session,
          records,
          partial ? changedIDs : undefined,
        )) {
          const old = previous?.entries.get(info.id);
          const signature: Signature = { info: JSON.stringify(info), parts: new Map() };
          if (!updated.has(info.id)) updated.set(info.id, signature);
          if (signature.info !== old?.info)
            await emit(session.id, { type: LegacyEventType.MessageUpdated, properties: { info } });
          for (const part of parts) {
            const value = JSON.stringify(part);
            if (!signature.parts.has(part.id)) signature.parts.set(part.id, value);
            if (old?.parts.get(part.id) !== value)
              await emit(session.id, {
                type: LegacyEventType.MessagePartUpdated,
                properties: { part },
              });
          }
        }
        if (partial) {
          for (const id of changedIDs) {
            const signature = updated.get(id);
            if (signature === undefined) previous.entries.delete(id);
            else previous.entries.set(id, signature);
          }
        } else
          messages.set(session.id, {
            entries: updated,
            recordCount: records.length,
            needsFull: false,
          });
      };
      const deleted = async (sessionID: string): Promise<void> => {
        const session = sessions.get(sessionID)?.session;
        cancelCatchUp(sessionID);
        forget(sessionID);
        // Only another location's sessions go unobserved, and their deletion is not ours to announce.
        if (session === undefined) return;
        await emit(sessionID, {
          type: LegacyEventType.SessionDeleted,
          properties: { info: legacySession(session, context.app.version) },
        });
        await raceAbort(signal, context.storage.remove(todoCheckpointKey(sessionID)));
      };

      const queue: Queued[] = [];
      const queuedRetryTransitions = new Map<string, NativeEvent>();
      let wake: (() => void) | undefined;
      let drained: (() => void) | undefined;
      let current: Connection | undefined;
      let failures = 0;
      const enqueue = (item: Queued): void => {
        if (typeof item === "object" && "type" in item && retryTransitions.has(item.type)) {
          queuedRetryTransitions.set(item.data.sessionID, item);
          if (
            item.type === SessionEventType.ExecutionStarted ||
            item.type === SessionEventType.Moved ||
            item.type === SessionEventType.Deleted ||
            settles.has(item.type)
          )
            cancelCatchUp(item.data.sessionID);
        }
        const last = queue.at(-1);
        if (
          typeof item === "object" &&
          "type" in item &&
          passiveTarget(item) !== undefined &&
          typeof last === "object" &&
          "type" in last &&
          passiveTarget(last) === passiveTarget(item) &&
          last.data.sessionID === item.data.sessionID
        )
          queue[queue.length - 1] = item;
        else queue.push(item);
        wake?.();
      };
      const cancelCatchUps = (): void => {
        for (const sessionID of catchUpRetries.keys()) cancelCatchUp(sessionID);
      };
      signal.addEventListener(
        "abort",
        () => {
          cancelCatchUps();
          wake?.();
          drained?.();
        },
        { once: true },
      );

      /**
       * Delivers a batch in stream order, fetching one snapshot per session. Message updates are
       * diffed once per session, and settling events (`session.idle`, `session.compacted`) wait
       * for that diff unless a later lifecycle event, from any session, forces them out first.
       */
      const deliver = async (events: readonly NativeEvent[]): Promise<void> => {
        for (const event of events) {
          const { sessionID } = event.data;
          if (queuedRetryTransitions.get(sessionID) === event)
            queuedRetryTransitions.delete(sessionID);
        }
        const snapshots = new Map<
          string,
          { session: SessionInfo; records: SessionMessageInfo[]; diffed: boolean }
        >();
        const groups = Map.groupBy(events, (event) => event.data.sessionID);
        const targets = new Map<string, Set<string>>();
        const scopes = new Set<string>();
        const changed = [...groups].filter(([id, group]) => {
          const ids = group.map(passiveTarget);
          if (!ids.every((value) => value !== undefined)) return true;
          targets.set(id, new Set(ids));
          return false;
        });
        for (const [sessionID] of changed) addSubagentScopes(scopes, sessions, sessionID);
        await Promise.all(
          Array.from(groups, async ([sessionID, group]) => {
            if (group.some((event) => event.type === SessionEventType.Deleted)) return;
            if (
              foreign.has(sessionID) &&
              !group.some((event) => event.type === SessionEventType.Moved)
            )
              return;
            try {
              const session = await raceAbort(signal, context.session.get({ sessionID }, options));
              if (!owns(session)) {
                disown(sessionID);
                return;
              }
              foreign.delete(sessionID);
              const records = await raceAbort(
                signal,
                context.session.context({ sessionID }, options),
              );
              sessions.set(sessionID, subagentSnapshot(session, records));
              snapshots.set(sessionID, { session, records, diffed: false });
            } catch (error) {
              if (stopped(error)) throw error;
              invalidateMessages(sessionID);
              console.error("Client bridge skipped events it could not snapshot", {
                sessionID,
                types: group.map((event) => event.type),
                error,
              });
              if (group.some((event) => settles.has(event.type))) retries.clear(sessionID);
              // Lifecycle events skipped here still need an authoritative catch-up.
              if (current !== undefined && group.some((event) => retryTransitions.has(event.type)))
                enqueue({ connection: current });
            }
          }),
        );
        const pending: { readonly sessionID: string; readonly event: LegacyEvent }[] = [];
        const diff = async (sessionID: string): Promise<void> => {
          const snapshot = snapshots.get(sessionID);
          if (snapshot === undefined || snapshot.diffed) return;
          snapshot.diffed = true;
          try {
            await emitMessages(snapshot.session, snapshot.records, targets.get(sessionID));
          } catch (error) {
            if (stopped(error)) throw error;
            invalidateMessages(sessionID);
            console.error("Client bridge could not diff session messages", { sessionID, error });
          }
        };
        const flush = async (): Promise<void> => {
          for (const { sessionID, event } of pending.splice(0)) {
            await diff(sessionID);
            await emit(sessionID, event);
          }
        };
        const now = async (sessionID: string, legacy: LegacyEvent): Promise<void> => {
          await flush();
          await emit(sessionID, legacy);
        };
        for (const event of events) {
          const { sessionID } = event.data;
          try {
            if (event.type === SessionEventType.Deleted) {
              await flush();
              await deleted(sessionID);
              continue;
            }
            const snapshot = snapshots.get(sessionID);
            if (snapshot === undefined) continue;
            const { session, records } = snapshot;
            if (event.type === SessionEventType.ExecutionStarted || settles.has(event.type))
              holds.running(sessionID, event.type === SessionEventType.ExecutionStarted);
            const settle = async (error?: LegacyEvent): Promise<void> => {
              retries.clear(sessionID);
              const early = holds.takeAnnounced(sessionID);
              const announced = resynced.get(sessionID);
              resynced.delete(sessionID);
              if (error !== undefined) await now(sessionID, error);
              if (early) settled.set(sessionID, session.time.idle);
              if (early || (announced !== undefined && announced === session.time.idle)) return;
              await now(sessionID, status(sessionID, SessionStatusKind.Idle));
              pending.push({
                sessionID,
                event: { type: LegacyEventType.SessionIdle, properties: { sessionID } },
              });
              settled.set(sessionID, session.time.idle);
            };
            switch (event.type) {
              case SessionEventType.Created:
                await now(sessionID, {
                  type: LegacyEventType.SessionCreated,
                  properties: { info: legacySession(session, context.app.version) },
                });
                break;
              case SessionEventType.Renamed:
              case SessionEventType.Moved:
              case SessionEventType.AgentSelected:
              case SessionEventType.ModelSelected:
              case SessionEventType.MetadataUpdated:
              case SessionEventType.Permissions:
              case SessionEventType.Archived:
              case SessionEventType.Unarchived:
                await now(sessionID, {
                  type: LegacyEventType.SessionUpdated,
                  properties: { info: legacySession(session, context.app.version) },
                });
                break;
              case SessionEventType.ExecutionStarted:
                retries.clear(sessionID);
                resynced.delete(sessionID);
                await now(sessionID, status(sessionID, SessionStatusKind.Busy));
                break;
              case SessionEventType.ExecutionFailed:
                waits.delete(sessionID);
                await settle({
                  type: LegacyEventType.SessionError,
                  properties: { sessionID, error: legacyError(event.data.error) },
                });
                break;
              case SessionEventType.ExecutionInterrupted:
                waits.delete(sessionID);
                await settle({
                  type: LegacyEventType.SessionError,
                  properties: {
                    sessionID,
                    error: { name: ErrorName.Aborted, data: { message: event.data.reason } },
                  },
                });
                break;
              case SessionEventType.ExecutionSucceeded:
                if (!waits.has(sessionID)) await settle();
                else retries.clear(sessionID);
                break;
              case SessionEventType.RetryScheduled: {
                const retry = retryStatus(event.data);
                if (
                  retries.set(sessionID, retry) &&
                  holds.status(session, retry).type === SessionStatusKind.Retry
                )
                  await now(sessionID, status(sessionID, retry));
                break;
              }
              case SessionEventType.StepStarted: {
                const retried = retries.clear(sessionID);
                if (
                  holds.ranOn(sessionID) ||
                  (retried &&
                    holds.status(session, { type: SessionStatusKind.Busy }).type ===
                      SessionStatusKind.Busy)
                )
                  await now(sessionID, status(sessionID, SessionStatusKind.Busy));
                break;
              }
              case SessionEventType.ToolSuccess: {
                if (pending.length > 0) await flush();
                const todos = await raceAbort(
                  signal,
                  currentTodoUpdate(context.session, { ...event.data, records }, options),
                );
                if (todos !== undefined)
                  await emit(sessionID, {
                    type: LegacyEventType.TodoUpdated,
                    properties: { sessionID, todos },
                  });
                break;
              }
              case SessionEventType.CompactionStarted:
                await now(sessionID, {
                  type: LegacyEventType.SessionCompactionStarted,
                  properties: { sessionID },
                });
                break;
              case SessionEventType.CompactionEnded:
                pending.push({
                  sessionID,
                  event: { type: LegacyEventType.SessionCompacted, properties: { sessionID } },
                });
                break;
              case SessionEventType.CompactionFailed:
                pending.push({
                  sessionID,
                  event: {
                    type: LegacyEventType.SessionCompactionFailed,
                    properties: { sessionID },
                  },
                });
                break;
              case SessionEventType.InboxDelivered:
              case SessionEventType.Synthetic:
              case SessionEventType.StepEnded:
              case SessionEventType.StepFailed:
              case SessionEventType.TextDelta:
              case SessionEventType.TextEnded:
              case SessionEventType.ReasoningDelta:
              case SessionEventType.ReasoningEnded:
              case SessionEventType.ToolCalled:
              case SessionEventType.ToolProgress:
              case SessionEventType.ToolFailed:
                break;
              default:
                assertNever(event);
            }
          } catch (error) {
            if (stopped(error)) throw error;
            console.error("Client bridge skipped an event it could not deliver", {
              type: event.type,
              sessionID,
              error,
            });
          }
        }
        await flush();
        for (const [sessionID] of changed) addSubagentScopes(scopes, sessions, sessionID);
        watches.refresh(scopes);
        for (const sessionID of groups.keys()) await diff(sessionID);
      };

      /** Announces what changed in a session while no stream was delivering its events. */
      const catchUp = async (session: SessionInfo, readSignal = signal): Promise<void> => {
        readSignal.throwIfAborted();
        const known = sessions.get(session.id)?.session;
        const busy = isBusy(session);
        const idle = session.time.idle;
        const finished =
          !busy && idle !== undefined && idle !== settled.get(session.id) && !waits.has(session.id);
        if (!busy && !queuedRetryTransitions.has(session.id)) retries.clear(session.id);
        const waitingChild = session.parentID !== undefined && waits.has(session.id);
        if (
          !busy &&
          !waitingChild &&
          !finished &&
          JSON.stringify(known) === JSON.stringify(session)
        )
          return;
        const records = await raceAbort(
          readSignal,
          context.session.context({ sessionID: session.id }, { signal: readSignal }),
        );
        readSignal.throwIfAborted();
        const retryChanged =
          busy &&
          !queuedRetryTransitions.has(session.id) &&
          retries.set(session.id, currentRetry(session, records));
        sessions.set(session.id, subagentSnapshot(session, records));
        const info = legacySession(session, context.app.version);
        if (known === undefined)
          await emit(session.id, { type: LegacyEventType.SessionCreated, properties: { info } });
        else if (JSON.stringify(legacySession(known, context.app.version)) !== JSON.stringify(info))
          await emit(session.id, { type: LegacyEventType.SessionUpdated, properties: { info } });
        if (busy && (retryChanged || known === undefined || !isBusy(known))) {
          const observed = holds.status(session, retries.status(session));
          if (observed.type !== SessionStatusKind.Idle)
            await emit(
              session.id,
              status(
                session.id,
                observed.type === SessionStatusKind.Busy ? observed.type : observed,
              ),
            );
        }
        await emitMessages(session, records);
        readSignal.throwIfAborted();
        holds.observed(session.id, busy, idle);
        if (!finished) return;
        settled.set(session.id, idle);
        resynced.set(session.id, idle);
        if (holds.takeAnnounced(session.id)) return;
        await emit(session.id, status(session.id, SessionStatusKind.Idle));
        await emit(session.id, {
          type: LegacyEventType.SessionIdle,
          properties: { sessionID: session.id },
        });
      };

      /** Announces a held child's idle ahead of the event that ends its turn. */
      const announceHeld = async (sessionID: string): Promise<void> => {
        if (!holds.parked(sessionID)) return;
        try {
          const session = await raceAbort(signal, context.session.get({ sessionID }, options));
          const records = await raceAbort(signal, context.session.context({ sessionID }, options));
          // A hold released meanwhile ends its turn as usual, idle and all.
          if (!holds.parked(sessionID)) return;
          const ranOn = holds.announce(sessionID);
          sessions.set(sessionID, subagentSnapshot(session, records));
          const scopes = new Set<string>();
          addSubagentScopes(scopes, sessions, sessionID);
          watches.refresh(scopes);
          if (ranOn) await emit(sessionID, status(sessionID, SessionStatusKind.Busy));
          await emitMessages(session, records);
          await emit(sessionID, status(sessionID, SessionStatusKind.Idle));
          await emit(sessionID, { type: LegacyEventType.SessionIdle, properties: { sessionID } });
        } catch (error) {
          if (stopped(error)) throw error;
          // The turn's own end then announces its idle.
          holds.delete(sessionID);
          console.error("Client bridge could not announce a held idle", { sessionID, error });
        }
      };

      const scheduleCatchUp = (sessionID: string, delay: number): void => {
        const retry: CatchUpRetry = {
          sessionID,
          delay,
          controller: new AbortController(),
          timer: setTimeout(() => {
            enqueue({ catchUpRetry: retry });
          }, delay),
        };
        catchUpRetries.set(sessionID, retry);
      };

      const retryCatchUp = async (retry: CatchUpRetry): Promise<void> => {
        const { sessionID } = retry;
        const live = AbortSignal.any([signal, retry.controller.signal]);
        if (live.aborted) return;
        try {
          const session = await raceAbort(
            live,
            context.session.get({ sessionID }, { signal: live }),
          );
          live.throwIfAborted();
          if (owns(session)) await catchUp(session, live);
          else disown(sessionID);
          cancelCatchUp(sessionID);
        } catch (error) {
          if (stopped(error)) throw error;
          if (live.aborted) return;
          if (error instanceof Error && error.name === ErrorName.SessionNotFound)
            await deleted(sessionID);
          else {
            invalidateMessages(sessionID);
            console.error("Client bridge could not retry a session resync", { sessionID, error });
            scheduleCatchUp(sessionID, Math.min(retry.delay * 2, reconnectDelay.maxMs));
            return;
          }
        }
        watches.refresh();
      };

      const reconcile = async (connection?: Connection): Promise<void> => {
        const listed = await raceAbort(
          signal,
          listSessions(context, new Request("http://omsago.invalid/session", { signal })),
        );
        const fresh = new Map<string, SessionInfo>();
        for (const session of listed) {
          if (owns(session)) fresh.set(session.id, session);
          else disown(session.id);
        }
        if (connection === undefined) {
          await Promise.all(
            Array.from(fresh.values(), async (session) => {
              let records: readonly SessionMessageInfo[] | undefined;
              if (isBusy(session)) {
                try {
                  records = await raceAbort(
                    signal,
                    context.session.context({ sessionID: session.id }, options),
                  );
                } catch (error) {
                  if (stopped(error)) throw error;
                  if (error instanceof Error && error.name === ErrorName.SessionNotFound) return;
                  console.warn("Client bridge could not seed an active session's context", {
                    sessionID: session.id,
                    error,
                  });
                }
              }
              signal.throwIfAborted();
              if (records !== undefined && !queuedRetryTransitions.has(session.id))
                retries.set(session.id, currentRetry(session, records));
              sessions.set(session.id, subagentSnapshot(session, records));
              settled.set(session.id, session.time.idle);
            }),
          );
          return;
        }
        for (const sessionID of [...sessions.keys()].filter((id) => !fresh.has(id))) {
          try {
            const session = await raceAbort(signal, context.session.get({ sessionID }, options));
            if (owns(session)) fresh.set(sessionID, session);
            else disown(sessionID);
          } catch (error) {
            if (!(error instanceof Error && error.name === ErrorName.SessionNotFound)) throw error;
            await deleted(sessionID);
          }
        }
        for (const session of fresh.values()) {
          try {
            await catchUp(session);
            cancelCatchUp(session.id);
          } catch (error) {
            if (stopped(error)) throw error;
            if (error instanceof Error && error.name === ErrorName.SessionNotFound) {
              await deleted(session.id);
              continue;
            }
            invalidateMessages(session.id);
            console.error("Client bridge could not resync a session", {
              sessionID: session.id,
              error,
            });
            if (current !== connection || signal.aborted || catchUpRetries.has(session.id))
              continue;
            scheduleCatchUp(session.id, reconnectDelay.initialMs);
          }
        }
      };

      const pump = async (): Promise<void> => {
        for (let attempt = 0; !signal.aborted; attempt++) {
          const connection: Connection = {
            controller: new AbortController(),
            synced: attempt === 0,
          };
          current = connection;
          const live = AbortSignal.any([signal, connection.controller.signal]);
          let iterator: AsyncIterator<NativeEvent> | undefined;
          try {
            iterator = context.event.subscribe({ types, signal: live })[Symbol.asyncIterator]();
            // The first pull opens the subscription, so the resync it queues reads state after that.
            const first = iterator.next();
            if (attempt > 0) enqueue({ connection });
            for (let next = await first; next.done !== true; next = await iterator.next()) {
              if (live.aborted) break;
              if (connection.synced) failures = 0;
              enqueue(next.value);
              if (queue.length >= nativeQueueLimit) {
                await new Promise<void>((resolve) => {
                  drained = resolve;
                });
                drained = undefined;
                if (live.aborted) break;
              }
            }
            if (signal.aborted) return;
            console.error("Client bridge event subscription ended; resubscribing");
          } catch (error) {
            if (stopped(error)) return;
            console.error("Client bridge event subscription failed; resubscribing", error);
          } finally {
            current = undefined;
            cancelCatchUps();
            try {
              await iterator?.return?.();
            } catch (error) {
              if (!stopped(error))
                console.error("Client bridge could not close an event subscription", error);
            }
          }
          const delay = Math.min(reconnectDelay.initialMs * 2 ** failures++, reconnectDelay.maxMs);
          try {
            await sleep(delay, undefined, { signal });
          } catch (error) {
            if (stopped(error)) return;
            throw error;
          }
        }
      };

      const work = async (): Promise<void> => {
        try {
          while (!signal.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              wake = undefined;
              continue;
            }
            const events: NativeEvent[] = [];
            const batch = queue.splice(0);
            drained?.();
            for (const item of batch) {
              if (item === seed) {
                try {
                  await reconcile();
                } catch (error) {
                  ready.reject(error);
                  return;
                }
                seeded.resolve();
                ready.resolve();
              } else if ("connection" in item) {
                await deliver(events.splice(0));
                try {
                  await reconcile(item.connection);
                  watches.refresh();
                  item.connection.synced = true;
                } catch (error) {
                  if (stopped(error)) throw error;
                  console.error("Client bridge could not resync; reconnecting", error);
                  item.connection.controller.abort(error);
                }
              } else if ("catchUpRetry" in item) {
                await deliver(events.splice(0));
                await retryCatchUp(item.catchUpRetry);
              } else if ("early" in item) {
                await deliver(events.splice(0));
                await announceHeld(item.early);
              } else events.push(item);
            }
            await deliver(events);
          }
        } catch (error) {
          if (!stopped(error)) throw error;
        } finally {
          ready.reject(new BridgeError(409, "The client bridge stopped before it started"));
        }
      };

      /**
       * Holds the turn of a child OmO created at its idle while its parent is idle, and has the event
       * loop announce that idle at once; see `IdleHolds`. Never rejects, since a failing idle hook
       * fails the child's execution.
       */
      let goalUnread = false;
      /**
       * Whether a goal may run the child's turn on from its own idle hook, which this hook cannot
       * see. Without OpenCode's goal plugin no goal runs. A goal that cannot be read may, and the
       * first of such failures in a row is logged.
       */
      const goalMayRunOn = async (sessionID: string): Promise<boolean> => {
        try {
          const goal = await raceAbort(signal, context.rpc(goalRpc).get({ sessionID }, options));
          goalUnread = false;
          return goal?.status === GoalStatus.Active;
        } catch (error) {
          if (stopped(error)) throw error;
          if (unavailableRpc.safeParse(error).success) return false;
          if (!goalUnread)
            console.error(
              "Client bridge could not read a child's goal, so it does not hold idles",
              {
                sessionID,
                error,
              },
            );
          goalUnread = true;
          return true;
        }
      };
      const hold = async (sessionID: string): Promise<void> => {
        const parentID = holds.parentOf(sessionID);
        if (parentID === undefined || waits.has(sessionID)) return;
        try {
          const [parent, goal] = await Promise.all([
            raceAbort(signal, context.session.get({ sessionID: parentID }, options)),
            goalMayRunOn(sessionID),
          ]);
          if (goal) return;
          if (!owns(parent) || isBusy(parent) || waits.has(parentID)) return;
          const held = holds.park(sessionID);
          enqueue({ early: sessionID });
          await raceAbort(signal, held);
        } catch (error) {
          if (!stopped(error))
            console.error("Client bridge could not hold a child's idle", { sessionID, error });
        }
      };
      // OpenCode runs this just before the session's `session.execution.succeeded`, which waits for it.
      await using registering = new AsyncDisposableStack();
      const idleHook = await context.session.hook(NativeSessionHook.Idle, async (event) => {
        waits.record(event);
        await hold(event.sessionID);
      });
      registering.defer(idleHook.dispose);
      const todoHook = await context.session.hook(NativeSessionHook.Compaction, async (request) => {
        try {
          await raceAbort(signal, checkpointTodos(context, request, options));
        } catch (error) {
          if (!stopped(error))
            console.warn("Client bridge could not checkpoint native todos", {
              sessionID: request.sessionID,
              error,
            });
        }
      });
      registering.defer(todoHook.dispose);
      if (notices) {
        const tracker = new QueuedStarts(context, signal);
        const startHook = await context.session.hook(NativeSessionHook.Context, (event) =>
          tracker.running(event.sessionID),
        );
        registering.defer(startHook.dispose);
        starts = tracker;
      }
      const registered = registering.move();

      // A task that dies unexpectedly stops the other, so the bridge never runs half-deaf.
      const guard = (task: Promise<void>): Promise<void> =>
        task.catch((error: unknown) => {
          console.error("Client bridge event subscription failed", error);
          run.abort(error);
        });
      const pumping = guard(pump());
      enqueue(seed);
      running = (async () => {
        try {
          await Promise.all([pumping, guard(work())]);
        } finally {
          await registered.disposeAsync();
        }
      })();
      const deadline = setTimeout(() => {
        run.abort(
          new BridgeError(504, `The client bridge did not load sessions within ${startMs}ms`),
        );
      }, startMs);
      try {
        await ready.promise;
      } catch (error) {
        run.abort();
        await running;
        running = undefined;
        throw error;
      } finally {
        clearTimeout(deadline);
      }
    },
    stop(): Promise<void> {
      stopping ??= halt();
      return stopping;
    },
    subagents: (parentID) => readSubagents()(parentID),
    async watchSubagents(input, signal) {
      const live = AbortSignal.any([signal, controller.signal]);
      await raceAbort(live, seeded.promise);
      return await watches.read(input, live);
    },
  };
}
