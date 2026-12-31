import { setTimeout as sleep } from "node:timers/promises";
import { type Plugin, Rpc } from "@opencode/plugin";
import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { Event, EventTodoUpdated } from "@opencode-ai/sdk";
import type { Todo } from "@opencode-ai/sdk/v2";
import { z } from "zod";
import {
  ErrorName,
  GoalStatus,
  LegacyEventType,
  MessageRole,
  PartKind,
  RecordType,
  RpcErrorKind,
  SessionEventType,
  SessionOutcome,
  SessionStatusKind,
  ToolStateStatus,
  goalStatuses,
} from "../enums.js";
import { NativeSessionHook, NativeToolHook } from "../hooks.js";
import {
  type Subagent,
  type SubagentWatchInput,
  type SubagentWatchSnapshot,
  subagentWatchMs,
} from "../subagents.js";
import { BridgeError, assertNever } from "./errors.js";
import { catchUpReads } from "./event-catch-up.js";
import {
  EventQueue,
  isFragment,
  messageOnly,
  refresh,
  retryTransitions,
  seed,
  settles,
  types,
  type CatchUpRetry,
  type Connection,
  type ExpiredRetry,
  type Fragment,
  type NativeEvent,
  type Queued,
} from "./event-queue.js";
import { legacyError, legacyMessageEntries, streamedParts, type StreamedPart } from "./messages.js";
import { idleError, mutedError } from "./message-entries.js";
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
import { SubagentProjection, subagentSnapshot, type SubagentSnapshot } from "./subagents.js";
import { forSession } from "./toast-session.js";
import { TodoLedger } from "./todo-ledger.js";
import { copiedRecord } from "./todo-source.js";
import {
  checkpointTodos,
  currentTodoUpdate,
  keepWrittenTodos,
  runningCompaction,
  todoCheckpointKey,
  writtenTodosKey,
} from "./todos.js";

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

/** Bounds on passive delivery, reads, startup, shutdown and a subagent watch's wait. */
export interface EventBounds {
  readonly passiveMs: number;
  readonly startMs: number;
  readonly stopMs: number;
  readonly snapshotMs: number;
  readonly watchMs: number;
}

const defaultBounds: EventBounds = {
  startMs: 15_000,
  stopMs: 5_000,
  snapshotMs: 3_000,
  passiveMs: 16,
  watchMs: subagentWatchMs,
};

/**
 * The model that ran the turn which ended at `idle`: that of its last reply, or the session's own.
 * OmO otherwise takes the one its config names, and may run the one that failed again.
 */
function turnModel(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  idle: number,
): { readonly providerID: string; readonly modelID: string } | undefined {
  const end = records.findLastIndex(
    (record) => record.type === RecordType.Idle && record.time.created === idle,
  );
  const last = records
    .slice(0, end === -1 ? undefined : end)
    .findLast((record) => record.type === RecordType.Assistant || record.type === RecordType.Idle);
  const model = last?.type === RecordType.Assistant ? last.model : session.model;
  return model === undefined ? undefined : { providerID: model.providerID, modelID: model.id };
}

/**
 * v1 todos carry no `id`; OmO keys them by content and priority. The legacy SDK defines no
 * compaction start, end or failure, but OmO's compaction registry reads them, by session only. Nor
 * does it define the part delta OmO reads as streaming activity, which takes the shape of later
 * SDKs.
 */
export type LegacyEvent =
  | Exclude<Event, EventTodoUpdated>
  | { type: typeof LegacyEventType.PermissionAsked; properties: { sessionID: string; id: string } }
  | { type: typeof LegacyEventType.TodoUpdated; properties: { sessionID: string; todos: Todo[] } }
  | {
      type: typeof LegacyEventType.MessagePartDelta;
      properties: {
        sessionID: string;
        messageID: string;
        partID: string;
        field: string;
        delta: string;
      };
    }
  | {
      type:
        | typeof LegacyEventType.SessionCompactionStarted
        | typeof LegacyEventType.SessionCompactionEnded
        | typeof LegacyEventType.SessionCompactionFailed;
      properties: { sessionID: string };
    };

export interface LegacyEventSink {
  // Method syntax keeps OmO's `Hooks`, typed against the id-carrying todo, assignable here.
  event?(input: { event: LegacyEvent }): Promise<void>;
}

type PermissionWait = Extract<NativeEvent, { type: typeof SessionEventType.PermissionAsked }>;
type SessionChange = Exclude<NativeEvent, PermissionWait>;

export interface ClientEvents {
  start(hooks: LegacyEventSink, notices?: boolean): Promise<void>;
  queued(parentID: string, taskID: string): void;
  /**
   * Starts no handler from now on and waits up to `stopMs` for the one in flight; idempotent. Only
   * the first call reports a failure; later ones wait for that stop to end.
   */
  stop(): Promise<void>;
  /** Stops, then forgets every session, even when stopping fails; for a closed bridge. */
  close(): Promise<void>;
  /** Updates the view when a bridge hands on state after this bridge seeded its sessions. */
  refresh(): void;
  /** A session's descendants doing work now, from the snapshots of this location's sessions. */
  subagents(parentID: string): Subagent[];
  /**
   * Answers a change to the session's descendants, the unchanged snapshot once `watchMs` passes, or
   * the current snapshot when `signal` or a stop ends the wait; it never rejects for those. Until a
   * seed lands it answers like `subagents`, and holds a request for the seed's snapshot.
   */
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
  const { startMs, stopMs, snapshotMs, passiveMs, watchMs } = { ...defaultBounds, ...bounds };
  const controller = new AbortController();
  const sessions = new Map<string, SubagentSnapshot>();
  const subagents = new SubagentProjection({ sessions, retries, waits, holds });
  // The projection is complete only once a seed lands. Until then a watch answers like a list.
  const watches = new SubagentWatch(
    (id) => subagents.rows(id),
    (id) => subagents.has(id),
    { watchMs, unseeded: (id) => subagents.list(id) },
  );
  const refreshSubagents = (ids?: Iterable<string>): void => {
    watches.refresh(subagents.update(ids));
  };
  // Keep a hash of what OmO was sent, not payloads a legacy hook may mutate after delivery.
  type Fingerprint = number | bigint;
  const fingerprint = (value: unknown): Fingerprint => Bun.hash(JSON.stringify(value));
  type Baseline = Map<string, { info: Fingerprint; parts: Map<string, Fingerprint> }>;
  const messages = new Map<string, Baseline>();
  /**
   * When the last turn of a session the seed did not read had settled. Records up to then are
   * history OmO's runtime may already have acted on, so the first diff only records them.
   */
  const seededUpTo = new Map<string, number>();
  /** Per session, where live fragments land: the open text and reasoning, and running tools. */
  const streams = new Map<string, Map<string, StreamedPart>>();
  const streamKey = (
    type: StreamedPart["part"]["type"],
    messageID: string,
    callID?: string,
  ): string => (callID === undefined ? `${type} ${messageID}` : `${type} ${messageID} ${callID}`);
  /** The latest `time.idle` per session that OmO has been told about, so a resync can spot missed turns. */
  const settled = new Map<string, number | undefined>();
  /** Settlements replayed by a resync. A late event can still carry an error missing from history. */
  const resynced = new Map<string, { readonly idle: number; readonly error: boolean }>();
  /**
   * OpenCode starts one plugin instance, and so one OmO runtime, per location, but publishes every
   * location's session events on one bus. A bridge announces only its own location's sessions, or
   * each runtime would answer every turn: N idles, N todo-continuation countdowns and N prompts.
   */
  const owns = (session: SessionInfo): boolean =>
    session.location.directory === context.location.directory;
  /** Sessions of other locations, whose events need no snapshot unless a move brings them here. */
  const foreign = new Set<string>();
  /**
   * Sessions OmO has been told were created, by a live event or a resync, whichever came first, so
   * the other stays quiet. A seeded session is not in it: its own creation event still counts.
   */
  const introduced = new Set<string>();
  const todoLedger = new TodoLedger();
  let running: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let starts: QueuedStarts | undefined;
  let publishHandOff: (() => void) | undefined;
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
    seededUpTo.delete(sessionID);
    streams.delete(sessionID);
    settled.delete(sessionID);
    resynced.delete(sessionID);
    foreign.delete(sessionID);
    introduced.delete(sessionID);
    todoLedger.delete(sessionID);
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
  /** Forgets every session this bridge served. */
  const forgetAll = (): void => {
    for (const sessionID of catchUpRetries.keys()) cancelCatchUp(sessionID);
    sessions.clear();
    messages.clear();
    seededUpTo.clear();
    streams.clear();
    settled.clear();
    resynced.clear();
    foreign.clear();
    introduced.clear();
    todoLedger.clear();
    starts = undefined;
    refreshSubagents();
  };
  const halt = async (): Promise<void> => {
    retries.stop();
    controller.abort();
    if (running === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let late = false;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        late = true;
        resolve(true);
      }, stopMs);
    });
    // A failure after the bound has no caller left to see it.
    const ended = running.then(
      () => false,
      (error: unknown) => {
        if (!late) throw error;
        console.error("Client bridge event subscription failed after it was stopped", error);
        return false;
      },
    );
    try {
      // Only this wait is bounded: racing each handler would let the next event overtake it.
      if (await Promise.race([ended, expired]))
        console.error(`Client bridge stopped while an event handler ran past ${stopMs}ms`);
    } finally {
      clearTimeout(timer);
    }
  };
  const stop = (): Promise<void> => {
    if (stopping !== undefined) return stopping;
    const halting = halt();
    // The first caller sees a failure, as later ones only wait for this stop to end.
    stopping = halting.catch(() => undefined);
    return halting;
  };
  return {
    refresh: () => publishHandOff?.(),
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
      /** Tells OmO a session exists, once, whether a live event or a resync finds it first. */
      const introduce = async (session: SessionInfo): Promise<void> => {
        if (introduced.has(session.id)) return;
        introduced.add(session.id);
        await emit(session.id, {
          type: LegacyEventType.SessionCreated,
          properties: { info: legacySession(session, context.app.version) },
        });
      };
      /**
       * Diffs a full snapshot against what OmO was told and records it, with the parts live fragments
       * extend. A baseline holds durable content only, so a read in mid-stream, which shows no
       * fragment text, changes nothing. Without `announce`, as at the seed, it only records.
       */
      const emitMessages = async (
        session: SessionInfo,
        records: readonly SessionMessageInfo[],
        announce = true,
      ): Promise<void> => {
        const previous = messages.get(session.id);
        const settledUpTo = previous === undefined ? seededUpTo.get(session.id) : undefined;
        const baseline: Baseline = new Map();
        const stream = new Map<string, StreamedPart>();
        for (const message of legacyMessageEntries(session, records)) {
          const { info, parts } = message;
          for (const open of streamedParts(message))
            stream.set(
              streamKey(
                open.part.type,
                open.part.messageID,
                open.part.type === PartKind.Tool ? open.part.callID : undefined,
              ),
              structuredClone(open),
            );
          const old = previous?.get(info.id);
          // A fork opens with the records it copied from its source: history, not this session's work.
          const copy = previous === undefined && copiedRecord(session, info.id);
          const news =
            announce && !copy && (settledUpTo === undefined || info.time.created > settledUpTo);
          const entry = { info: fingerprint(info), parts: new Map<string, Fingerprint>() };
          if (!baseline.has(info.id)) baseline.set(info.id, entry);
          if (news && entry.info !== old?.info)
            await emit(session.id, {
              type: LegacyEventType.MessageUpdated,
              properties: {
                info:
                  info.role === MessageRole.Assistant && info.error !== undefined
                    ? { ...info, error: mutedError(info.error) }
                    : info,
              },
            });
          for (const part of parts) {
            const value = fingerprint(part);
            if (!entry.parts.has(part.id)) entry.parts.set(part.id, value);
            if (news && old?.parts.get(part.id) !== value)
              await emit(session.id, {
                type: LegacyEventType.MessagePartUpdated,
                properties: { part },
              });
          }
        }
        // The records the seed or an earlier settle covered are the list OmO already knows.
        if (previous === undefined && (!announce || settledUpTo !== undefined))
          todoLedger.seed(
            session,
            settledUpTo === undefined
              ? records
              : records.filter((record) => record.time.created <= settledUpTo),
          );
        messages.set(session.id, baseline);
        seededUpTo.delete(session.id);
        if (stream.size > 0) streams.set(session.id, stream);
        else streams.delete(session.id);
      };
      /** Relays a fragment to the part the session's latest snapshot shows open, reading nothing. */
      const fragment = async (event: Fragment): Promise<void> => {
        const { sessionID, assistantMessageID: messageID } = event.data;
        const stream = streams.get(sessionID);
        if (event.type === SessionEventType.ToolProgress) {
          const part = stream?.get(streamKey(PartKind.Tool, messageID, event.data.id))?.part;
          if (part?.type !== PartKind.Tool || part.state.status !== ToolStateStatus.Running) return;
          const live = { ...part.state, metadata: event.data.metadata };
          await emit(sessionID, {
            type: LegacyEventType.MessagePartUpdated,
            properties: { part: structuredClone({ ...part, state: live }) },
          });
          return;
        }
        // OmO counts a `text` field as assistant output, and a `reasoning` one as activity only.
        const field =
          event.type === SessionEventType.TextDelta ? PartKind.Text : PartKind.Reasoning;
        // A snapshot read after this fragment may show its part ended and the next one open; the
        // ordinals then differ, and the diff has already sent the ended part's final value.
        const open = stream?.get(streamKey(field, messageID));
        if (open === undefined || !("ordinal" in open) || open.ordinal !== event.data.ordinal)
          return;
        await emit(sessionID, {
          type: LegacyEventType.MessagePartDelta,
          properties: {
            sessionID,
            messageID,
            partID: open.part.id,
            field,
            delta: event.data.delta,
          },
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
        try {
          await raceAbort(
            signal,
            Promise.all([
              context.storage.remove(todoCheckpointKey(sessionID)),
              context.storage.remove(writtenTodosKey(sessionID)),
            ]),
          );
        } catch (error) {
          if (stopped(error)) throw error;
          console.error("Client bridge could not remove a deleted session's todo checkpoint", {
            sessionID,
            error,
          });
        }
      };

      const queue = new EventQueue(passiveMs);
      const queuedRetryTransitions = new Map<string, NativeEvent>();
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
        queue.push(item);
      };
      // The listener only queues: the ordered consumer decides what an expired retry means.
      retries.onExpire((sessionID, expected) => {
        enqueue({ expireRetry: { sessionID, expected } });
      });
      const cancelCatchUps = (): void => {
        for (const sessionID of catchUpRetries.keys()) cancelCatchUp(sessionID);
      };
      let loaded = false;
      let loadFailures = 0;
      let loadRetry: ReturnType<typeof setTimeout> | undefined;
      signal.addEventListener(
        "abort",
        () => {
          cancelCatchUps();
          clearTimeout(loadRetry);
          queue.stop();
        },
        { once: true },
      );

      const snapshotSignal = (parent = signal) =>
        AbortSignal.any([parent, AbortSignal.timeout(snapshotMs)]);

      /**
       * Delivers a batch in stream order, fetching one snapshot per session. Message updates are
       * diffed once per session, before the event that follows theirs, and settling events
       * (`session.idle`, `session.compacted`) wait for that diff unless a later lifecycle event,
       * from any session, forces them out first.
       */
      const deliver = async (events: readonly SessionChange[]): Promise<void> => {
        for (const event of events) {
          const { sessionID } = event.data;
          if (queuedRetryTransitions.get(sessionID) === event)
            queuedRetryTransitions.delete(sessionID);
        }
        const snapshots = new Map<
          string,
          { session: SessionInfo; records: SessionMessageInfo[]; diffed: boolean; newFork: boolean }
        >();
        const groups = Map.groupBy(events, (event) => event.data.sessionID);
        const readFrom = performance.now();
        await Promise.all(
          Array.from(groups, async ([sessionID, group]) => {
            // The host never stores fragments, so a read would not even show what they carry.
            if (group.every(isFragment)) return;
            if (group.some((event) => event.type === SessionEventType.Deleted)) return;
            if (
              foreign.has(sessionID) &&
              !group.some((event) => event.type === SessionEventType.Moved)
            )
              return;
            try {
              const readSignal = snapshotSignal();
              const readOptions = { signal: readSignal };
              const session = await raceAbort(
                readSignal,
                context.session.get({ sessionID }, readOptions),
              );
              if (!owns(session)) {
                disown(sessionID);
                return;
              }
              foreign.delete(sessionID);
              const records = await raceAbort(
                readSignal,
                context.session.context({ sessionID }, readOptions),
              );
              const newFork = session.fork !== undefined && !sessions.has(sessionID);
              sessions.set(sessionID, subagentSnapshot(session, records));
              snapshots.set(sessionID, { session, records, diffed: false, newFork });
            } catch (error) {
              if (stopped(error)) throw error;
              console.error("Client bridge skipped events it could not snapshot", {
                sessionID,
                types: group.map((event) => event.type),
                error,
              });
              // Parts these events opened or ended are unknown until the next snapshot.
              streams.delete(sessionID);
              if (group.some((event) => settles.has(event.type))) retries.clear(sessionID);
              // Lifecycle events skipped here still need an authoritative catch-up.
              if (!catchUpRetries.has(sessionID))
                scheduleCatchUp(sessionID, reconnectDelay.initialMs);
            }
          }),
        );
        if (snapshots.size > 0) queue.paceBy(performance.now() - readFrom);
        const pending: { readonly sessionID: string; readonly event: LegacyEvent }[] = [];
        const diff = async (sessionID: string): Promise<void> => {
          const snapshot = snapshots.get(sessionID);
          if (snapshot === undefined || snapshot.diffed) return;
          snapshot.diffed = true;
          try {
            await emitMessages(snapshot.session, snapshot.records);
          } catch (error) {
            if (stopped(error)) throw error;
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
        /** Sessions whose message events went by without their diff. */
        const owed = new Set<string>();
        for (const event of events) {
          const { sessionID } = event.data;
          try {
            if (messageOnly.has(event.type)) owed.add(sessionID);
            else if (owed.size > 0 && !isFragment(event)) {
              // OmO takes a message update behind an idle for new activity, so what came first in
              // the stream goes out first.
              await flush();
              for (const id of owed) await diff(id);
              owed.clear();
            }
            const snapshot = snapshots.get(sessionID);
            // If the fork event's read failed, a newer live change can beat its retry.
            if (snapshot?.newFork === true && !introduced.has(sessionID)) {
              await flush();
              await introduce(snapshot.session);
            }
            if (isFragment(event)) {
              // A fragment extends what its batch's snapshot shows, so that diff goes out first.
              await diff(sessionID);
              await fragment(event);
              continue;
            }
            if (event.type === SessionEventType.Deleted) {
              await flush();
              await deleted(sessionID);
              continue;
            }
            if (settles.has(event.type)) streams.delete(sessionID);
            if (snapshot === undefined) continue;
            const { session, records } = snapshot;
            const announced = resynced.get(sessionID);
            if (
              event.type === SessionEventType.ExecutionStarted &&
              announced !== undefined &&
              event.created < announced.idle
            )
              continue;
            if (event.type === SessionEventType.ExecutionStarted || settles.has(event.type))
              holds.running(sessionID, event.type === SessionEventType.ExecutionStarted);
            const settle = async (error?: LegacyEvent): Promise<void> => {
              retries.clear(sessionID);
              // The rows drop a finished child before OmO hears of it, as they do for a held one.
              refreshSubagents([sessionID]);
              const early = holds.takeAnnounced(sessionID);
              const recovered = announced?.idle === event.created ? announced : undefined;
              if (error !== undefined && recovered?.error !== true) {
                if (recovered !== undefined) resynced.set(sessionID, { ...recovered, error: true });
                await now(sessionID, error);
              }
              if (early) settled.set(sessionID, session.time.idle);
              if (early || recovered !== undefined) return;
              await now(sessionID, status(sessionID, SessionStatusKind.Idle));
              pending.push({
                sessionID,
                event: { type: LegacyEventType.SessionIdle, properties: { sessionID } },
              });
              settled.set(sessionID, session.time.idle);
            };
            switch (event.type) {
              case SessionEventType.Created:
              case SessionEventType.Forked:
                await flush();
                await introduce(session);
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
                  properties: {
                    sessionID,
                    error: legacyError(event.data.error),
                    ...turnModel(session, records, event.created),
                  },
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
                waits.observe(session);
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
                const update = await raceAbort(
                  signal,
                  currentTodoUpdate(context.session, { ...event.data, session, records }, options),
                );
                if (update !== undefined && todoLedger.claim(sessionID, update))
                  await emit(sessionID, {
                    type: LegacyEventType.TodoUpdated,
                    properties: { sessionID, todos: update.todos },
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
              case SessionEventType.TextStarted:
              case SessionEventType.TextEnded:
              case SessionEventType.ReasoningStarted:
              case SessionEventType.ReasoningEnded:
              case SessionEventType.ToolCalled:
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
            // A todo list lost here reaches OmO only through a catch-up that reads the session again.
            if (event.type === SessionEventType.ToolSuccess) {
              todoLedger.markStale(sessionID);
              if (!catchUpRetries.has(sessionID))
                scheduleCatchUp(sessionID, reconnectDelay.initialMs);
            }
          }
        }
        await flush();
        refreshSubagents(groups.keys());
        for (const sessionID of groups.keys()) await diff(sessionID);
      };

      const missedIdle = (session: SessionInfo): boolean =>
        !isBusy(session) &&
        session.time.idle !== undefined &&
        session.time.idle !== settled.get(session.id) &&
        !waits.blocks(session);
      const readCatchUp = async (session: SessionInfo, readSignal = snapshotSignal()) => {
        readSignal.throwIfAborted();
        const known = sessions.get(session.id)?.session;
        const waitingChild = session.parentID !== undefined && waits.blocks(session);
        if (
          !isBusy(session) &&
          !waitingChild &&
          !missedIdle(session) &&
          !todoLedger.stale(session.id) &&
          JSON.stringify(known) === JSON.stringify(session)
        )
          return undefined;
        return await raceAbort(
          readSignal,
          context.session.context({ sessionID: session.id }, { signal: readSignal }),
        );
      };
      /** Only the ordered consumer applies state; queued live transitions may have arrived during the read. */
      const catchUp = async (
        session: SessionInfo,
        records: readonly SessionMessageInfo[] | undefined,
        readSignal = signal,
      ): Promise<void> => {
        readSignal.throwIfAborted();
        const busy = isBusy(session);
        waits.observe(session);
        if (!busy && !queuedRetryTransitions.has(session.id)) retries.clear(session.id);
        if (records === undefined) return;
        const known = sessions.get(session.id)?.session;
        const idle = session.time.idle;
        const finished = idle !== undefined && missedIdle(session);
        const retryChanged =
          busy &&
          !queuedRetryTransitions.has(session.id) &&
          retries.set(session.id, currentRetry(session, records));
        sessions.set(session.id, subagentSnapshot(session, records));
        const info = legacySession(session, context.app.version);
        if (known === undefined) await introduce(session);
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
        // A write missed behind a gap reaches OmO before the idle it would have changed.
        const update = await raceAbort(
          snapshotSignal(readSignal),
          todoLedger.changed(context.storage, session, records),
        );
        if (update !== undefined && todoLedger.claim(session.id, update))
          await emit(session.id, {
            type: LegacyEventType.TodoUpdated,
            properties: { sessionID: session.id, todos: update.todos },
          });
        holds.observed(session.id, busy, idle);
        if (!finished) return;
        refreshSubagents([session.id]);
        settled.set(session.id, idle);
        const terminal = records.findLast(
          (record) => record.type === RecordType.Idle && record.time.created === idle,
        );
        const error =
          terminal?.type === RecordType.Idle &&
          (terminal.outcome === SessionOutcome.Failed ||
            terminal.outcome === SessionOutcome.Interrupted)
            ? idleError(terminal)
            : undefined;
        resynced.set(session.id, { idle, error: error !== undefined });
        if (error !== undefined) {
          await emit(session.id, {
            type: LegacyEventType.SessionError,
            properties: { sessionID: session.id, error, ...turnModel(session, records, idle) },
          });
        }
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
          refreshSubagents([sessionID]);
          if (ranOn) await emit(sessionID, status(sessionID, SessionStatusKind.Busy));
          await emitMessages(session, records);
          await emit(sessionID, status(sessionID, SessionStatusKind.Idle));
          await emit(sessionID, { type: LegacyEventType.SessionIdle, properties: { sessionID } });
        } catch (error) {
          if (stopped(error)) throw error;
          // The turn's own end then announces its idle.
          holds.delete(sessionID);
          refreshSubagents([sessionID]);
          console.error("Client bridge could not announce a held idle", { sessionID, error });
        }
      };

      /**
       * A retry whose time has passed was sent, though OpenCode 2.4.4 announces an attempt only once
       * its provider streams. Until then the session reads busy again, on the route, the event
       * stream and the subagent rows. A stream gap decides nothing: the resync recomputes it.
       */
      const expireRetry = async ({ sessionID, expected }: ExpiredRetry): Promise<void> => {
        const session = sessions.get(sessionID)?.session;
        if (current?.synced !== true || session === undefined || !isBusy(session)) return;
        if (!retries.clearIf(sessionID, expected)) return;
        refreshSubagents([sessionID]);
        if (holds.status(session, { type: SessionStatusKind.Busy }).type === SessionStatusKind.Busy)
          await emit(sessionID, status(sessionID, SessionStatusKind.Busy));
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
          const readSignal = snapshotSignal(live);
          const session = await raceAbort(
            readSignal,
            context.session.get({ sessionID }, { signal: readSignal }),
          );
          live.throwIfAborted();
          if (owns(session)) await catchUp(session, await readCatchUp(session, readSignal), live);
          else disown(sessionID);
          cancelCatchUp(sessionID);
        } catch (error) {
          if (stopped(error)) throw error;
          if (live.aborted) return;
          if (error instanceof Error && error.name === ErrorName.SessionNotFound)
            await deleted(sessionID);
          else {
            console.error("Client bridge could not retry a session resync", { sessionID, error });
            scheduleCatchUp(sessionID, Math.min(retry.delay * 2, reconnectDelay.maxMs));
            return;
          }
        }
        refreshSubagents([sessionID]);
      };

      /**
       * Lists this location's sessions. The seed (no `connection`) records them silently, reading
       * only busy sessions and waiting children; a resync announces what a gap before
       * `connection` hid.
       */
      const reconcile = async (
        connection?: Connection,
        readSignal = snapshotSignal(),
      ): Promise<void> => {
        const listed = await raceAbort(
          readSignal,
          listSessions(context, { directory: context.location.directory, signal: readSignal }),
        );
        const fresh = new Map(listed.map((session) => [session.id, session]));
        if (connection === undefined) {
          const busyRecords = async (session: SessionInfo) =>
            isBusy(session) || (session.parentID !== undefined && waits.blocks(session))
              ? await raceAbort(
                  readSignal,
                  context.session.context({ sessionID: session.id }, { signal: readSignal }),
                )
              : undefined;
          for await (const read of catchUpReads(fresh.values(), busyRecords, readSignal)) {
            readSignal.throwIfAborted();
            const { session } = read;
            let records: readonly SessionMessageInfo[] | undefined;
            if ("error" in read) {
              if (read.error instanceof Error && read.error.name === ErrorName.SessionNotFound)
                continue;
              console.warn("Client bridge could not seed an active session's context", {
                sessionID: session.id,
                error: read.error,
              });
            } else records = read.records;
            if (records !== undefined && !queuedRetryTransitions.has(session.id))
              retries.set(session.id, currentRetry(session, records));
            waits.observe(session);
            sessions.set(session.id, subagentSnapshot(session, records));
            settled.set(session.id, session.time.idle);
            // A seed retried after live delivery began must not hide what that delivery will diff.
            if (messages.has(session.id)) continue;
            if (records !== undefined) await emitMessages(session, records, false);
            else {
              // A busy session's running step moves `time.updated` past its own records.
              const cut = isBusy(session)
                ? session.time.idle
                : Math.max(session.time.updated, session.time.idle ?? 0);
              if (cut !== undefined) seededUpTo.set(session.id, cut);
            }
          }
          return;
        }
        for (const sessionID of [...sessions.keys()].filter((id) => !fresh.has(id))) {
          try {
            const lookup = snapshotSignal();
            const session = await raceAbort(
              lookup,
              context.session.get({ sessionID }, { signal: lookup }),
            );
            if (owns(session)) fresh.set(sessionID, session);
            else disown(sessionID);
          } catch (error) {
            if (stopped(error)) throw error;
            if (error instanceof Error && error.name === ErrorName.SessionNotFound) {
              await deleted(sessionID);
              continue;
            }
            // One unreadable session catches up on its own instead of failing the whole resync.
            console.error("Client bridge could not recheck a session missing from its location", {
              sessionID,
              error,
            });
            if (current === connection && !catchUpRetries.has(sessionID))
              scheduleCatchUp(sessionID, reconnectDelay.initialMs);
          }
        }
        for await (const read of catchUpReads(fresh.values(), readCatchUp, signal)) {
          const { session } = read;
          try {
            if ("error" in read) throw read.error;
            await catchUp(session, read.records);
            cancelCatchUp(session.id);
          } catch (error) {
            if (stopped(error)) throw error;
            if (error instanceof Error && error.name === ErrorName.SessionNotFound) {
              await deleted(session.id);
              continue;
            }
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
              const capacity = queue.waitForCapacity();
              if (capacity !== undefined) {
                await capacity;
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
            queue.flush();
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

      // A wait is ephemeral: verify its owner, but never read history, replay it or answer it.
      const permissionWait = async ({ data, location, created }: PermissionWait): Promise<void> => {
        const { sessionID, id, source } = data;
        if (location !== undefined && location.directory !== context.location.directory) return;
        try {
          if (!owns(await raceAbort(signal, context.session.get({ sessionID }, options)))) return;
          // The v1 SDK requires a message ID. OmO also understands asked for source-less requests.
          await emit(
            sessionID,
            source === undefined
              ? {
                  type: LegacyEventType.PermissionAsked,
                  properties: { sessionID, id },
                }
              : {
                  type: LegacyEventType.PermissionUpdated,
                  properties: {
                    sessionID,
                    id,
                    type: data.action,
                    pattern: data.resources,
                    messageID: source.messageID,
                    callID: source.id,
                    title: data.message ?? data.action,
                    metadata: data.metadata ?? {},
                    time: { created },
                  },
                },
          );
        } catch (error) {
          if (stopped(error)) throw error;
          if (!(error instanceof Error && error.name === ErrorName.SessionNotFound))
            console.error("Client bridge could not deliver a permission wait", {
              sessionID,
              error,
            });
        }
      };

      /**
       * Seeds within `startMs`. A failed attempt does not fail startup: live delivery goes on, and
       * the seed retries from the queue so it never stalls the events behind it.
       */
      const load = async (): Promise<boolean> => {
        clearTimeout(loadRetry);
        loadRetry = undefined;
        const deadline = new AbortController();
        const timer = setTimeout(() => {
          deadline.abort(
            new BridgeError(504, `The client bridge did not load sessions within ${startMs}ms`),
          );
        }, startMs);
        try {
          await reconcile(undefined, AbortSignal.any([signal, deadline.signal]));
          refreshSubagents();
          loaded = true;
          watches.seed();
          ready.resolve();
          return true;
        } catch (error) {
          if (stopped(error)) throw error;
          // A stop that lands after the deadline fired must not leave a retry behind.
          signal.throwIfAborted();
          console.error("Client bridge could not load sessions; retrying", error);
          loadRetry = setTimeout(
            () => {
              loadRetry = undefined;
              enqueue(seed);
            },
            Math.min(reconnectDelay.initialMs * 2 ** loadFailures++, reconnectDelay.maxMs),
          );
          ready.resolve();
          return false;
        } finally {
          clearTimeout(timer);
        }
      };

      const work = async (): Promise<void> => {
        try {
          while (!signal.aborted) {
            const batch = await queue.take();
            signal.throwIfAborted();
            const events: SessionChange[] = [];
            for (const item of batch) {
              if (item === seed) {
                await deliver(events.splice(0));
                if (!loaded) await load();
              } else if (item === refresh) {
                await deliver(events.splice(0));
                refreshSubagents();
              } else if ("connection" in item) {
                await deliver(events.splice(0));
                // Fragments from before the gap went to parts the resync reads afresh.
                streams.clear();
                // Until a seed succeeds, nothing records which idles OmO has heard about.
                if (!loaded) {
                  if (await load()) item.connection.synced = true;
                  continue;
                }
                try {
                  await reconcile(item.connection);
                  refreshSubagents();
                  item.connection.synced = true;
                } catch (error) {
                  if (stopped(error)) throw error;
                  console.error("Client bridge could not resync; reconnecting", error);
                  item.connection.controller.abort(error);
                }
              } else if ("catchUpRetry" in item) {
                await deliver(events.splice(0));
                await retryCatchUp(item.catchUpRetry);
              } else if ("expireRetry" in item) {
                await deliver(events.splice(0));
                await expireRetry(item.expireRetry);
              } else if ("early" in item) {
                await deliver(events.splice(0));
                await announceHeld(item.early);
              } else if ("laneEnded" in item) {
                await deliver(events.splice(0));
                if (await item.background)
                  await emit(item.laneEnded, {
                    type: LegacyEventType.SessionCompactionEnded,
                    properties: { sessionID: item.laneEnded },
                  });
              } else if (item.type === SessionEventType.PermissionAsked) {
                await deliver(events.splice(0));
                await permissionWait(item);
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
       * Holds the turn of a child OmO created at its idle while its parent is idle, or of a child
       * running a task OmO reported while its root parent is busy or waits on its own work, and has
       * the event loop announce that idle at once; see `IdleHolds`. Never rejects, since a failing
       * idle hook fails the child's execution.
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
          if (goal || !owns(parent)) return;
          // Under a busy or waiting parent only a root's child running a task OmO reported waits for
          // OmO's notice: a synchronous task's child ends within its parent's turn, and OmO reads a
          // child parent's status as its own task still running.
          const occupied = isBusy(parent) || waits.has(parentID);
          if (occupied && (parent.parentID !== undefined || !holds.runsTask(sessionID))) return;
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
        if (signal.aborted) return;
        waits.record(event);
        await hold(event.sessionID);
      });
      registering.defer(idleHook.dispose);
      const compactionHook = await context.session.hook(
        NativeSessionHook.Compaction,
        async (request) => {
          const { sessionID } = request;
          const reading = raceAbort(
            signal,
            Promise.all([
              context.session.get({ sessionID }, options),
              context.session.context({ sessionID }, options),
            ]),
          );
          // OmO's compacting hook, which ran before this one, counts the session as compacting until
          // an event ends that, and ignores its model errors. OpenCode announces nothing for a
          // background summary, and the session works on beside it. Queued before the read answers,
          // so the start of a compaction the read misses comes after this end and counts again.
          enqueue({
            laneEnded: sessionID,
            background: reading.then(
              ([session, records]) => owns(session) && runningCompaction(records) === undefined,
              () => false,
            ),
          });
          try {
            const [session, records] = await reading;
            if (!owns(session)) return;
            await raceAbort(
              signal,
              checkpointTodos(context.storage, request, session, records, options),
            );
          } catch (error) {
            if (!stopped(error))
              console.warn("Client bridge could not checkpoint native todos", {
                sessionID,
                error,
              });
          }
        },
      );
      registering.defer(compactionHook.dispose);
      const toolHook = await context.tool.hook(NativeToolHook.ExecuteAfter, async (event) => {
        try {
          await raceAbort(signal, keepWrittenTodos(context.storage, event));
        } catch (error) {
          // The tool already ran, and a failing hook would fail its call.
          if (!stopped(error))
            console.warn("Client bridge could not keep a written todo list", {
              sessionID: event.sessionID,
              error,
            });
        }
      });
      registering.defer(toolHook.dispose);
      if (notices) {
        const tracker = new QueuedStarts(context, signal);
        const startHook = await context.session.hook(NativeSessionHook.Context, (event) =>
          tracker.running(event.sessionID),
        );
        registering.defer(startHook.dispose);
        starts = tracker;
      }
      const registered = registering.move();
      publishHandOff = () => {
        enqueue(refresh);
      };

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
          publishHandOff = undefined;
          await registered.disposeAsync();
        }
      })();
      try {
        await ready.promise;
      } catch (error) {
        run.abort();
        await running;
        running = undefined;
        throw error;
      }
    },
    stop,
    async close(): Promise<void> {
      try {
        await stop();
      } finally {
        forgetAll();
        // A handler that outlived the bound may still record a session as it unwinds.
        void running?.then(forgetAll, forgetAll);
      }
    },
    subagents: (parentID) => subagents.list(parentID),
    async watchSubagents(input, signal) {
      const live = AbortSignal.any([signal, controller.signal]);
      return await watches.read(input, live);
    },
  };
}
