import type { Plugin } from "@opencode/plugin";
import type {
  SessionInfo,
  SessionMessageAssistantRetry,
  SessionMessageInfo,
} from "@opencode/client";
import type { SessionIdle } from "@opencode/plugin/promise/session";
import type { Session, SessionStatus } from "@opencode-ai/sdk";
import { legacyAction } from "../domains/permissions.js";
import {
  BackgroundWorkKind,
  type PermissionEffect,
  RecordType,
  SessionOutcome,
  SessionStatusKind,
} from "../enums.js";
import { BridgeError } from "./errors.js";
import {
  concerns,
  finishedTasks,
  isLastNotice,
  isNotice,
  retrySessions,
  startsTask,
  taskPrompt,
} from "./notices.js";
import { omoTaskTtlMs } from "./omo-files.js";
import { isLive } from "./task-registry.js";

// The legacy SDK version used by OmO omits this field from its Session type.
type LegacySession = Session & {
  readonly permission: { permission: string; pattern: string; action: PermissionEffect }[];
};

export function legacySession(session: SessionInfo, version: string): LegacySession {
  return {
    id: session.id,
    projectID: session.projectID,
    directory: session.location.directory,
    ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
    title: session.title ?? "",
    version,
    time: { created: session.time.created, updated: session.time.updated },
    permission: (session.permissions ?? []).map(({ action, resource, effect }) => ({
      permission: legacyAction(action),
      pattern: resource,
      action: effect,
    })),
  };
}

export function isBusy(session: SessionInfo): boolean {
  const { busy, idle } = session.time;
  return busy !== undefined && (idle === undefined || busy > idle);
}

export type RetryStatus = Extract<SessionStatus, { type: typeof SessionStatusKind.Retry }>;

export function retryStatus({ attempt, at, error }: SessionMessageAssistantRetry): RetryStatus {
  return { type: SessionStatusKind.Retry, attempt, message: error.message, next: at };
}

/** A failed step may still be pending a retry. Only the current execution can own it. */
export function currentRetry(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
): RetryStatus | undefined {
  const busy = session.time.busy;
  if (busy === undefined || !isBusy(session)) return undefined;
  const current = records.findLast(
    (record) => record.type === RecordType.Assistant || record.type === RecordType.Idle,
  );
  if (current?.type !== RecordType.Assistant || current.time.created < busy) return undefined;
  // OpenCode 2.4.4 announces nothing when it sends a retried attempt, so a retry whose time has
  // passed is over: the record keeps naming it, and `SessionRetries` expires it on the same clock.
  if (current.retry === undefined || current.retry.at <= Date.now()) return undefined;
  return retryStatus(current.retry);
}

/**
 * Pending provider retries, shared by one bridge's event loop and its status route. Only a busy
 * session reports one, and none survive the bridge's event loop stopping. A listener hears of each
 * retry once its time has passed; reading a status never consults the clock.
 */
export class SessionRetries {
  readonly #pending = new Map<string, RetryStatus>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #expired: ((sessionID: string, expected: RetryStatus) => void) | undefined;
  #stopped = false;

  /**
   * Reports a retry whose time has passed, with the status that was pending. The listener decides
   * whether it still stands and ends it with `clearIf`. Only a changed retry arms a timer, and only
   * while a listener is registered.
   */
  onExpire(listener: (sessionID: string, expected: RetryStatus) => void): void {
    this.#expired = listener;
  }
  set(sessionID: string, status: RetryStatus | undefined): boolean {
    if (this.#stopped) return false;
    if (status === undefined) return this.clear(sessionID);
    const previous = this.#pending.get(sessionID);
    if (
      previous?.attempt === status.attempt &&
      previous.next === status.next &&
      previous.message === status.message
    )
      return false;
    this.#pending.set(sessionID, status);
    this.#arm(sessionID, status);
    return true;
  }
  clear(sessionID: string): boolean {
    this.#disarm(sessionID);
    return this.#pending.delete(sessionID);
  }
  /** Clears the retry only while `expected` itself is still the pending one. */
  clearIf(sessionID: string, expected: RetryStatus): boolean {
    return this.#pending.get(sessionID) === expected && this.clear(sessionID);
  }
  /** Drops every pending retry and ignores later ones, since no event will ever clear them. */
  stop(): void {
    this.#stopped = true;
    this.#expired = undefined;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#pending.clear();
  }
  status(session: SessionInfo, owned = true): SessionStatus {
    if (!isBusy(session)) return { type: SessionStatusKind.Idle };
    return (owned ? this.#pending.get(session.id) : undefined) ?? { type: SessionStatusKind.Busy };
  }
  #arm(sessionID: string, status: RetryStatus): void {
    this.#disarm(sessionID);
    const expired = this.#expired;
    if (expired === undefined) return;
    const timer = setTimeout(
      () => {
        this.#timers.delete(sessionID);
        expired(sessionID, status);
      },
      Math.max(0, status.next - Date.now()),
    );
    // A stalled retry's timer never keeps the process alive.
    timer.unref();
    this.#timers.set(sessionID, timer);
  }
  #disarm(sessionID: string): void {
    clearTimeout(this.#timers.get(sessionID));
    this.#timers.delete(sessionID);
  }
}

export interface BackgroundWait {
  readonly sessionID: string;
  readonly work: readonly BackgroundWorkKind[];
  /** The hook runs before the host commits this execution's idle. */
  readonly recorded: number;
  readonly idle: number | null;
}

type Waiting = Omit<BackgroundWait, "idle"> & { idle: number | null };

/**
 * Sessions that went idle while work they own still runs, such as a background shell or a Code Mode
 * script that outlived its call. That work's notice wakes the session for another execution, so the
 * turn is not over: a v1 session went idle once per turn, and OmO reads that idle as the end of it,
 * completing and then deleting a background task's session. Shared by one bridge's event loop,
 * which holds such a session's idle back, and its status route, which keeps reporting it busy.
 */
export class BackgroundWaits {
  readonly #waiting = new Map<string, Waiting>();

  /**
   * Records the work OpenCode listed as the session went idle; only its own work wakes it, even a
   * kind this bridge cannot name.
   */
  record(idle: SessionIdle): void {
    const owned = new Set(
      idle.background.flatMap((work) => (work.sessionID === idle.sessionID ? [work.kind] : [])),
    );
    if (owned.size === 0) this.#waiting.delete(idle.sessionID);
    else {
      this.#waiting.set(idle.sessionID, {
        sessionID: idle.sessionID,
        work: Object.values(BackgroundWorkKind).filter((kind) => owned.has(kind)),
        recorded: Date.now(),
        idle: null,
      });
    }
  }
  has(sessionID: string): boolean {
    return this.#waiting.has(sessionID);
  }
  /** The kinds of its own work a waiting session waits for, in a fixed order. */
  work(sessionID: string): readonly BackgroundWorkKind[] | undefined {
    return this.#waiting.get(sessionID)?.work;
  }
  delete(sessionID: string): void {
    this.#waiting.delete(sessionID);
  }
  clear(): void {
    this.#waiting.clear();
  }
  handOff(): BackgroundWait[] {
    return Array.from(this.#waiting.values(), (wait) => ({ ...wait }));
  }
  /**
   * Make a hand-off available to the successor's first seed and live events. Once session lookup
   * completes, drop imported waits that aren't still here. An idle hook can replace one meanwhile.
   */
  restore(handed: readonly BackgroundWait[]): (found: ReadonlyMap<string, SessionInfo>) => void {
    const imported: Waiting[] = [];
    for (const wait of [...handed].sort((a, b) => b.recorded - a.recorded)) {
      if (this.#waiting.has(wait.sessionID)) continue;
      const value = { ...wait };
      imported.push(value);
      this.#waiting.set(wait.sessionID, value);
    }
    return (found) => {
      for (const wait of imported) {
        if (this.#waiting.get(wait.sessionID) !== wait) continue;
        const session = found.get(wait.sessionID);
        if (session === undefined) this.delete(wait.sessionID);
        else this.observe(session);
      }
    };
  }
  /** Compare a wait with a native read without changing state in the parallel catch-up reader. */
  blocks(session: SessionInfo, pending?: BackgroundWait): boolean {
    const wait = this.#waiting.get(session.id) ?? pending;
    return wait !== undefined && !this.#ended(wait, session);
  }
  /** Record the idle this hook preceded, or discard a wait when a later execution has ended. */
  observe(session: SessionInfo): void {
    const wait = this.#waiting.get(session.id);
    if (wait === undefined) return;
    if (this.#ended(wait, session)) this.delete(session.id);
    else if (wait.idle === null && (session.time.idle ?? -Infinity) >= wait.recorded)
      wait.idle = session.time.idle ?? null;
  }
  status(session: SessionInfo, status: SessionStatus, pending?: BackgroundWait): SessionStatus {
    return status.type === SessionStatusKind.Idle && this.blocks(session, pending)
      ? { type: SessionStatusKind.Busy }
      : status;
  }
  #ended(wait: BackgroundWait, { time: { busy, idle }, outcome }: SessionInfo): boolean {
    if (idle === undefined) return false;
    if (wait.idle !== null) return idle > wait.idle;
    // We may have stopped before seeing the first completion. It can end after the hook, even
    // after the next execution has started. A later *settled* execution cannot be that first one.
    return (
      (busy !== undefined && busy > wait.recorded && idle >= busy) ||
      (idle >= wait.recorded && outcome !== undefined && outcome !== SessionOutcome.Succeeded)
    );
  }
}

/** How long each wait of a held idle may last before the child's turn ends as usual. */
export interface IdleHoldBounds {
  /** From the child's idle until OmO claims its task by aborting the session. */
  readonly claimMs: number;
  /**
   * From that claim, or OmO's latest notice to the parent, until OmO's notice reaches the parent,
   * which reports idle that long for it. OmO holds a parent's prompts for 2 seconds after each one
   * it sends and tries a held notice again 2 seconds later, so a notice can trail the one before it
   * by over 4 seconds.
   */
  readonly notifyMs: number;
  /**
   * How long after a child's creation OmO ignores its idle, reading it again only then (OmO's
   * `MIN_IDLE_TIME_MS`); a younger child's claim bound runs from that point.
   */
  readonly minTaskMs: number;
  /**
   * How long a child running one of OmO's background tasks runs before OmO has surely checked its
   * queue: OmO checks every 3 seconds while such a task runs, and skips a check while one is slow.
   */
  readonly pollMs: number;
}

export const defaultIdleHoldBounds: IdleHoldBounds = {
  claimMs: 1_000,
  notifyMs: 6_000,
  minTaskMs: 5_000,
  pollMs: 30_000,
};

interface Adoption {
  readonly parentID: string;
  readonly created: number;
  readonly title: string | undefined;
}

/** A background task OmO launched but did not start, with the titles OmO may give its session. */
interface Launch {
  readonly taskID: string;
  readonly titles: readonly string[];
  /** The task's prompt, as `taskPrompt` gives it, which starts the first prompt of its session. */
  readonly prompt: string;
  /** Where the launch falls in the order the bridge learned of launches. */
  readonly order: number;
  /** When the bridge learned of the launch, or a child that took it gave it back. */
  readonly recorded: number;
}

/** A launch a child took, and where that falls in the order children took launches. */
interface Assignment {
  readonly launch: Launch;
  readonly order: number;
}

/** A parent awaiting OmO's notice of the children OmO claimed, until its bound ends. */
interface NoticeWait {
  readonly owed: Set<string>;
  timer: ReturnType<typeof setTimeout> | undefined;
  until: number;
}

/** A launch as a closed bridge hands it on, in the order that bridge learned of launches. */
export interface HandedLaunch {
  readonly taskID: string;
  readonly titles: readonly string[];
  readonly prompt: string;
  readonly order: number;
  readonly recorded: number;
}

/** A child a closed bridge adopted, with what that bridge learned of the child's task. */
export interface HandedChild {
  readonly sessionID: string;
  readonly parentID: string;
  readonly created: number;
  readonly title: string | null;
  /** The background tasks OmO reported the child runs, or the one its launch names. */
  readonly tasks: readonly string[];
  /** Whether OmO continued the child in a synchronous `task` since its last background one. */
  readonly synchronous?: boolean | undefined;
  /** The launch the child took, and where that fell in the order children took launches. */
  readonly assigned: { readonly launch: HandedLaunch; readonly order: number } | null;
  /** Whether the child started, and then its first prompt; `null` once it can take no launch. */
  readonly started: boolean;
  readonly firstPrompt: string | null;
  /** When the child's first execution started, while it runs. */
  readonly runningSince: number | null;
  readonly ranOnce: boolean;
}

/**
 * What a closed bridge hands the next one in its directory of the children it adopted: plain data
 * with deadlines as times, never its timers or closures.
 */
export interface IdleHoldHandOff {
  readonly children: readonly HandedChild[];
  /** The tasks OmO launched from a parent but did not start yet. */
  readonly launches: readonly (HandedLaunch & { readonly parentID: string })[];
  /** Parents awaiting OmO's notice, the children it owes them, and when each wait ends. */
  readonly notices: readonly {
    readonly parentID: string;
    readonly owed: readonly string[];
    readonly until: number;
  }[];
  /** A time OmO surely checked its queue at or after, if a run showed one. */
  readonly checked: number | null;
}

interface Hold extends Adoption {
  readonly release: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  claimed: boolean;
  announced: boolean;
}

/**
 * Background children whose turn the bridge holds open at its idle, and parents it reports idle
 * for OmO's notice. OpenCode reports a child's end to its parent itself as the turn ends, waking an
 * idle parent or steering the report into a running turn, and OmO's own notice then finds the
 * parent busy and waits for that turn to end, up to a minute. So the bridge holds the turn of a
 * child OmO created that goes idle under an idle parent, and of a child running a task OmO reported
 * that goes idle under a root parent that is busy or waits on its own work. Its idle reaches OmO
 * while the turn waits: OmO completes the task by aborting the child, which claims the hold, and
 * prompts the parent, which releases it. A root parent of a child OmO aborts reports idle until
 * OmO's notices name every child it aborted, or its last notice arrives, even while its own work
 * runs. A notice that releases a child is admitted without waking the parent, so the child's report
 * wakes it, or reaches its running turn, right behind the notice and in the same step, unless
 * that turn starts a step between the two. Each wait is bounded, after which the turn ends, or the
 * parent reports busy, as usual. Shared by one bridge's event loop, which holds and announces the
 * idle, and its routes.
 */
export class IdleHolds {
  readonly #bounds: IdleHoldBounds;
  readonly #adopted = new Map<string, Adoption>();
  /** The background tasks OmO reported an adopted child runs, which its notices name by id. */
  readonly #tasks = new Map<string, Set<string>>();
  /** Adopted children OmO last ran in a synchronous `task`, not a background one. */
  readonly #synchronous = new Set<string>();
  /**
   * The tasks OmO reported a session runs before this bridge adopted it, each with whether a report
   * started it, as a closed bridge's tool call reports them ahead of the hand-off; they link once
   * the bridge adopts the session.
   */
  readonly #unadoptedTasks = new Map<string, Map<string, boolean>>();
  /** The tasks OmO launched from a session but could not start yet, oldest first. */
  readonly #launches = new Map<string, Launch[]>();
  /** The launch each adopted child took, until OmO reports the task the child runs. */
  readonly #assigned = new Map<string, Assignment>();
  /**
   * Each started adopted child's first prompt, as `taskPrompt` gives it, in the order children
   * started; `undefined` once the child can take no launch, as OmO reported its task or it runs a
   * task in its parent's tool call.
   */
  readonly #firstPrompts = new Map<string, string | undefined>();
  #order = 0;
  #launchMs = omoTaskTtlMs;
  /** When each adopted child's first execution started, while it runs. */
  readonly #running = new Map<string, number>();
  /** Adopted children whose first execution is over. */
  readonly #ranOnce = new Set<string>();
  /** A time OmO surely checked its queue at or after, shown by a run that ended. */
  #checked = Number.NEGATIVE_INFINITY;
  readonly #holds = new Map<string, Hold>();
  /** Sessions whose idle the event loop announced before their turn ended. */
  readonly #announced = new Set<string>();
  /** Parents awaiting OmO's notice. */
  readonly #notices = new Map<string, NoticeWait>();
  #stopped = false;

  constructor(bounds: Partial<IdleHoldBounds> = {}) {
    this.#bounds = { ...defaultIdleHoldBounds, ...bounds };
  }

  /** Records a child created through this bridge; only such a child's idle is held. */
  adopt(sessionID: string, parentID: string, title: string | undefined): void {
    if (this.#stopped) return;
    this.#adopted.set(sessionID, { parentID, created: Date.now(), title });
    this.#linkReported(sessionID);
  }
  parentOf(sessionID: string): string | undefined {
    return this.#adopted.get(sessionID)?.parentID;
  }
  /**
   * Whether an adopted child runs a background task OmO reported or launched for it, and OmO has
   * not continued it in a synchronous `task` since.
   */
  runsTask(sessionID: string): boolean {
    return this.#tasks.has(sessionID) && !this.#synchronous.has(sessionID);
  }
  /**
   * Records that an adopted child runs OmO's background task, as OmO reported, or that a session
   * this bridge adopts later does. A launch the child took for another task goes back with the
   * launches its parent's children took after it, each of which the child before it may have
   * started. Only a task OmO starts or continues, not a read of its output, ends the synchronous
   * `task` OmO continued the child in.
   */
  link(sessionID: string, taskID: string, started: boolean = true): void {
    const parentID = this.#adopted.get(sessionID)?.parentID;
    if (parentID === undefined) {
      if (this.#stopped) return;
      const reported = this.#unadoptedTasks.get(sessionID) ?? new Map<string, boolean>();
      reported.set(taskID, started || reported.get(taskID) === true);
      this.#unadoptedTasks.set(sessionID, reported);
      return;
    }
    if (started) this.#synchronous.delete(sessionID);
    if (this.#assigned.get(sessionID)?.launch.taskID === taskID) this.#assigned.delete(sessionID);
    else this.#giveBack(sessionID);
    this.#tasks.set(sessionID, (this.#tasks.get(sessionID) ?? new Set<string>()).add(taskID));
    this.#firstPrompts.set(sessionID, undefined);
    this.#forgetLaunch(parentID, taskID);
    this.#pair(parentID);
  }
  /** Sets the minimum age for removing orphaned launch records if a notice was lost. */
  expireLaunchesAfter(launchMs: number): void {
    this.#launchMs = launchMs;
  }
  /**
   * Records an adopted child's execution starting, or ending at a time. OmO checks its queue only
   * while one of its background tasks runs, which the first execution of a child running a task OmO
   * reported shows until OmO completes the task. A later execution may run after that.
   */
  running(sessionID: string, busy: boolean, at: number = Date.now()): void {
    if (!this.#adopted.has(sessionID) || this.#ranOnce.has(sessionID)) return;
    if (!busy) this.#ended(sessionID, at);
    else if (!this.#running.has(sessionID)) this.#running.set(sessionID, at);
  }
  /**
   * Records an adopted child's state as a snapshot after a stream gap shows it. Once any execution
   * ended, the first is over, at a time the gap may hide.
   */
  observed(sessionID: string, busy: boolean, idle: number | undefined): void {
    if (idle === undefined) {
      if (busy) this.running(sessionID, true);
    } else if (this.#adopted.has(sessionID)) {
      this.#running.delete(sessionID);
      this.#ranOnce.add(sessionID);
    }
  }
  /** Records a task OmO launched from a session without starting it, for the child it starts. */
  launched(parentID: string, taskID: string, titles: readonly string[], prompt: string): void {
    if (this.#stopped || [...this.#tasks.values()].some((tasks) => tasks.has(taskID))) return;
    const launches = this.#queue(parentID);
    if (!launches.some((launch) => launch.taskID === taskID))
      launches.push({
        taskID,
        titles,
        prompt: taskPrompt(prompt),
        order: this.#next(),
        recorded: Date.now(),
      });
    this.#store(parentID, launches);
    this.#pair(parentID);
  }
  /**
   * Records that an adopted child runs a task in its parent's tool call, which OmO never queues,
   * until OmO reports a background task for it again.
   */
  synchronous(sessionID: string): void {
    const parentID = this.#adopted.get(sessionID)?.parentID;
    if (parentID === undefined) return;
    this.#synchronous.add(sessionID);
    this.#giveBack(sessionID);
    this.#firstPrompts.set(sessionID, undefined);
    this.#pair(parentID);
  }
  /** Drops the launches of tasks OmO cancelled, which it does without a notice. */
  cancelled(taskIDs: readonly string[]): void {
    for (const parentID of [...this.#launches.keys()])
      for (const taskID of taskIDs) this.#forgetLaunch(parentID, taskID);
  }
  /**
   * Drops the launches OmO cancels without a notice as it stops continuation in a session: those of
   * the session's tasks and of the tasks below them, which OmO finds through each task's session.
   * A child running no task OmO reported, as one running a task in its parent's tool call, is not
   * one of them, so its own launches stay.
   */
  stopped(sessionID: string): void {
    const sessions = [sessionID];
    for (const stopped of sessions) {
      this.#launches.delete(stopped);
      for (const [childID, { parentID }] of this.#adopted)
        if (parentID === stopped && this.#tasks.has(childID)) sessions.push(childID);
    }
  }
  /** Holds an adopted child's turn until a release or the claim bound; never rejects. */
  park(sessionID: string): Promise<void> {
    const adoption = this.#adopted.get(sessionID);
    if (this.#stopped || adoption === undefined) return Promise.resolve();
    this.release(sessionID);
    const { promise, resolve } = Promise.withResolvers<void>();
    const hold: Hold = {
      ...adoption,
      release: resolve,
      timer: undefined,
      claimed: false,
      announced: false,
    };
    this.#holds.set(sessionID, hold);
    this.#awaitClaim(sessionID, hold);
    return promise;
  }
  parked(sessionID: string): boolean {
    return this.#holds.has(sessionID);
  }
  /**
   * Records that OmO was told of the held idle, which restarts an unclaimed hold's bound. Returns
   * whether an earlier announced idle of the turn ran on unseen, so the session is busy first.
   */
  announce(sessionID: string): boolean {
    const hold = this.#holds.get(sessionID);
    if (hold === undefined) return false;
    const ranOn = this.#announced.has(sessionID);
    hold.announced = true;
    this.#announced.add(sessionID);
    if (!hold.claimed) this.#awaitClaim(sessionID, hold);
    return ranOn;
  }
  /** Claims a held session, which then waits for its parent's notice; whether it was held. */
  claim(sessionID: string): boolean {
    const hold = this.#holds.get(sessionID);
    if (hold === undefined) return false;
    if (!hold.claimed) {
      hold.claimed = true;
      this.#wait(sessionID, hold, this.#bounds.notifyMs);
      // OmO completes or cancels the child's task as it aborts the child.
      this.#ended(sessionID, Date.now());
    }
    return true;
  }
  /** Reports the parent idle until OmO's notice of this child reaches it, within the bound. */
  notice(parentID: string, childID: string): void {
    if (this.#stopped) return;
    const wait = this.#notices.get(parentID) ?? {
      owed: new Set<string>(),
      timer: undefined,
      until: Date.now(),
    };
    wait.owed.add(childID);
    this.#notices.set(parentID, wait);
    this.#awaitNotice(parentID, wait);
  }
  /** Whether a prompt to the session releases a child whose report then wakes the session. */
  reports(sessionID: string, text: string): boolean {
    return this.#notified(sessionID, text).length > 0;
  }
  /**
   * Releases the hold of a session a prompt reached, whose turn runs on with the prompt. OmO's
   * background notice to a parent also releases the children OmO claimed whose task it names, and
   * ends the parent's wait for them, or for all once OmO's last notice says none of the parent's
   * tasks still runs. OmO sends a parent its notices in turn, each held back by the one before, so
   * a notice restarts the bounds of the claimed children and the wait it leaves. Any other prompt
   * leaves both, so a child OmO claimed while it notified the parent of a sibling still reports
   * after its own notice. A notice drops the launches of the tasks it names as finished. An adopted
   * child's first prompt is the prompt of the task OmO started in it, which pairs it with a launch.
   * Returns whether the prompt released such a child, whose report then wakes the parent.
   */
  prompted(sessionID: string, text: string): boolean {
    const parentID = this.#adopted.get(sessionID)?.parentID;
    if (parentID !== undefined && !this.#firstPrompts.has(sessionID)) {
      this.#firstPrompts.set(sessionID, taskPrompt(text));
      this.#pair(parentID);
    }
    for (const retry of retrySessions(text)) this.link(retry.sessionID, retry.taskID);
    const notified = this.#notified(sessionID, text);
    if (isNotice(text)) {
      for (const taskID of finishedTasks(text)) this.#forgetLaunch(sessionID, taskID);
      for (const childID of notified) this.release(childID);
      for (const [childID, hold] of this.#holds)
        if (hold.parentID === sessionID && hold.claimed)
          this.#wait(childID, hold, this.#bounds.notifyMs);
      const wait = this.#notices.get(sessionID);
      if (wait !== undefined) {
        for (const childID of wait.owed)
          if (this.#concerns(childID, text)) wait.owed.delete(childID);
        if (isLastNotice(text) || wait.owed.size === 0) this.#endWait(sessionID);
        else this.#awaitNotice(sessionID, wait);
      }
    }
    this.release(sessionID);
    return notified.length > 0;
  }
  /**
   * Whether a step started after an announced idle, outside the hold that announced it, so the
   * session is busy again. A later hold of the same turn may already be parked by then.
   */
  ranOn(sessionID: string): boolean {
    return this.#holds.get(sessionID)?.announced !== true && this.#announced.delete(sessionID);
  }
  /** Ends the session's hold with its turn; whether its idle was already announced. */
  takeAnnounced(sessionID: string): boolean {
    const announced = this.#announced.has(sessionID);
    this.release(sessionID);
    this.#announced.delete(sessionID);
    return announced;
  }
  release(sessionID: string): void {
    const hold = this.#holds.get(sessionID);
    if (hold === undefined) return;
    this.#holds.delete(sessionID);
    clearTimeout(hold.timer);
    hold.release();
  }
  delete(sessionID: string): void {
    this.release(sessionID);
    this.#announced.delete(sessionID);
    this.#adopted.delete(sessionID);
    this.#tasks.delete(sessionID);
    this.#synchronous.delete(sessionID);
    this.#unadoptedTasks.delete(sessionID);
    this.#assigned.delete(sessionID);
    this.#firstPrompts.delete(sessionID);
    this.#launches.delete(sessionID);
    this.#running.delete(sessionID);
    this.#ranOnce.delete(sessionID);
    this.#endWait(sessionID);
    for (const [parentID, wait] of this.#notices)
      if (wait.owed.delete(sessionID) && wait.owed.size === 0) this.#endWait(parentID);
  }
  /**
   * Releases every hold and notice and ignores later ones, since no event loop announces them, or
   * OmO sends no notice for them.
   */
  stop(): void {
    this.#stopped = true;
    for (const sessionID of [...this.#holds.keys()]) this.release(sessionID);
    for (const wait of this.#notices.values()) clearTimeout(wait.timer);
    this.#notices.clear();
    this.#announced.clear();
    this.#adopted.clear();
    this.#tasks.clear();
    this.#synchronous.clear();
    this.#unadoptedTasks.clear();
    this.#launches.clear();
    this.#assigned.clear();
    this.#firstPrompts.clear();
    this.#running.clear();
    this.#ranOnce.clear();
  }
  /**
   * What this bridge knows of the children it adopted, for the bridge that takes over after a
   * reload. Held turns are not part of it: they end as this bridge stops.
   */
  handOff(): IdleHoldHandOff {
    const handed = ({ taskID, titles, prompt, order, recorded }: Launch): HandedLaunch => ({
      taskID,
      titles: [...titles],
      prompt,
      order,
      recorded,
    });
    return {
      children: [...this.#adopted].map(([sessionID, { parentID, created, title }]) => {
        const assigned = this.#assigned.get(sessionID);
        return {
          sessionID,
          parentID,
          created,
          title: title ?? null,
          tasks: [...(this.#tasks.get(sessionID) ?? [])],
          synchronous: this.#synchronous.has(sessionID),
          assigned:
            assigned === undefined
              ? null
              : { launch: handed(assigned.launch), order: assigned.order },
          started: this.#firstPrompts.has(sessionID),
          firstPrompt: this.#firstPrompts.get(sessionID) ?? null,
          runningSince: this.#running.get(sessionID) ?? null,
          ranOnce: this.#ranOnce.has(sessionID),
        };
      }),
      launches: [...this.#launches].flatMap(([parentID, launches]) =>
        launches.map((launch) => ({ parentID, ...handed(launch) })),
      ),
      notices: [...this.#notices].map(([parentID, wait]) => ({
        parentID,
        owed: [...wait.owed],
        until: wait.until,
      })),
      checked: Number.isFinite(this.#checked) ? this.#checked : null,
    };
  }
  /**
   * Takes over what a closed bridge handed on, for the sessions in `kept`, which the caller found
   * still here under the same parents. Children this bridge adopted itself stay as they are. The
   * handed orders follow this bridge's own, and each wait keeps only the time it had left. The
   * tasks OmO reported a restored child runs before then link to it now. Returns false, taking
   * nothing, once this bridge stopped.
   */
  restore(handOff: IdleHoldHandOff, kept: ReadonlySet<string>): boolean {
    if (this.#stopped) return false;
    const orders = new Map<number, number>();
    for (const order of new Set(
      [
        ...handOff.launches.map((launch) => launch.order),
        ...handOff.children.flatMap(({ assigned }) =>
          assigned === null ? [] : [assigned.order, assigned.launch.order],
        ),
      ].sort((one, other) => one - other),
    ))
      orders.set(order, this.#next());
    const reorder = (order: number): number => orders.get(order) ?? this.#next();
    const launch = ({ taskID, titles, prompt, order, recorded }: HandedLaunch): Launch => ({
      taskID,
      titles: [...titles],
      prompt,
      order: reorder(order),
      recorded,
    });
    const parents = new Set<string>();
    const restored: string[] = [];
    for (const child of handOff.children) {
      const { sessionID, parentID } = child;
      if (!kept.has(sessionID) || this.#adopted.has(sessionID)) continue;
      this.#adopted.set(sessionID, {
        parentID,
        created: child.created,
        title: child.title ?? undefined,
      });
      if (child.tasks.length > 0) this.#tasks.set(sessionID, new Set(child.tasks));
      if (child.synchronous === true) this.#synchronous.add(sessionID);
      if (child.assigned !== null)
        this.#assigned.set(sessionID, {
          launch: launch(child.assigned.launch),
          order: reorder(child.assigned.order),
        });
      if (child.started) this.#firstPrompts.set(sessionID, child.firstPrompt ?? undefined);
      if (child.runningSince !== null) this.#running.set(sessionID, child.runningSince);
      if (child.ranOnce) this.#ranOnce.add(sessionID);
      restored.push(sessionID);
      parents.add(parentID);
    }
    const known = new Set([...this.#tasks.values()].flatMap((tasks) => [...tasks]));
    for (const { parentID, ...handed } of handOff.launches) {
      if (!kept.has(parentID) || known.has(handed.taskID)) continue;
      const launches = this.#launches.get(parentID) ?? [];
      if (!launches.some(({ taskID }) => taskID === handed.taskID)) launches.push(launch(handed));
      this.#store(
        parentID,
        launches.sort((one, other) => one.order - other.order),
      );
      parents.add(parentID);
    }
    const now = Date.now();
    for (const { parentID, owed, until } of handOff.notices) {
      if (!kept.has(parentID) || until <= now) continue;
      const wait = this.#notices.get(parentID) ?? {
        owed: new Set<string>(),
        timer: undefined,
        until: now,
      };
      for (const childID of owed) wait.owed.add(childID);
      this.#notices.set(parentID, wait);
      this.#awaitNotice(parentID, wait, Math.max(until, wait.until) - now);
    }
    if (handOff.checked !== null) this.#checked = Math.max(this.#checked, handOff.checked);
    for (const sessionID of restored) this.#linkReported(sessionID);
    for (const parentID of parents) this.#pair(parentID);
    return true;
  }
  /**
   * A held session has finished its work, and a parent awaiting OmO's notice must look idle to
   * OmO, which otherwise waits for its turn to end.
   */
  status(session: SessionInfo, status: SessionStatus): SessionStatus {
    return this.#holds.has(session.id) || this.#notices.has(session.id)
      ? { type: SessionStatusKind.Idle }
      : status;
  }
  /** Links the tasks OmO reported a session runs before this bridge adopted it. */
  #linkReported(sessionID: string): void {
    const reported = this.#unadoptedTasks.get(sessionID);
    this.#unadoptedTasks.delete(sessionID);
    for (const [taskID, started] of reported ?? []) this.link(sessionID, taskID, started);
  }
  /** The claimed children of a parent that OmO's notice in this prompt concerns. */
  #notified(parentID: string, text: string): string[] {
    if (!isNotice(text)) return [];
    return [...this.#holds].flatMap(([childID, hold]) =>
      hold.parentID === parentID && hold.claimed && this.#concerns(childID, text) ? [childID] : [],
    );
  }
  /** Whether OmO's notice concerns an adopted child, which runs no task OmO reported others run. */
  #concerns(childID: string, text: string): boolean {
    const tasks = this.#tasks.get(childID);
    const others = new Set(
      tasks === undefined ? [...this.#tasks.values()].flatMap((linked) => [...linked]) : [],
    );
    return concerns(text, this.#adopted.get(childID)?.title, tasks, others);
  }
  /**
   * Gives each started child of a parent that runs no known task the oldest launch titled as the
   * child whose prompt the child started with. OmO starts a parent's tasks that share an agent,
   * category and model in launch order, so of launches alike in both, a child started the oldest.
   */
  #pair(parentID: string): void {
    const launches = this.#queue(parentID);
    for (const [childID, first] of this.#firstPrompts) {
      const adoption = this.#adopted.get(childID);
      if (
        first === undefined ||
        adoption?.parentID !== parentID ||
        adoption.title === undefined ||
        this.#tasks.has(childID)
      )
        continue;
      const { title } = adoption;
      const index = launches.findIndex(
        (launch) => launch.titles.includes(title) && startsTask(first, launch.prompt),
      );
      const [launch] = index < 0 ? [] : launches.splice(index, 1);
      if (launch === undefined) continue;
      this.#tasks.set(childID, new Set([launch.taskID]));
      this.#assigned.set(childID, { launch, order: this.#next() });
    }
    this.#store(parentID, launches);
  }
  /**
   * Returns the launch a child took, with those its parent's children took after it, to the queue.
   * Each waits again from now, so one given back late still reaches the child of its task.
   */
  #giveBack(sessionID: string): void {
    const assignment = this.#assigned.get(sessionID);
    const parentID = this.#adopted.get(sessionID)?.parentID;
    if (assignment === undefined || parentID === undefined) return;
    const recorded = Date.now();
    const returned: Launch[] = [];
    for (const [childID, taken] of this.#assigned) {
      if (this.#adopted.get(childID)?.parentID !== parentID || taken.order < assignment.order)
        continue;
      this.#assigned.delete(childID);
      const tasks = this.#tasks.get(childID);
      tasks?.delete(taken.launch.taskID);
      if (tasks?.size === 0) this.#tasks.delete(childID);
      returned.push({ ...taken.launch, recorded });
    }
    this.#store(
      parentID,
      [...this.#queue(parentID), ...returned].sort((one, other) => one.order - other.order),
    );
  }
  /** Keep live launches even after a poll: a task can start long before its child is paired. */
  #queue(parentID: string): Launch[] {
    const now = Date.now();
    const checked = Math.max(
      this.#checked,
      ...[...this.#running].map(([childID, since]) => this.#checkedDuring(childID, since, now)),
    );
    return (this.#launches.get(parentID) ?? []).filter(
      (launch) => launch.recorded + this.#launchMs > checked || isLive(launch.taskID, parentID),
    );
  }
  /** Ends an adopted child's first execution, which may show OmO checked its queue. */
  #ended(sessionID: string, at: number): void {
    const since = this.#running.get(sessionID);
    if (since !== undefined)
      this.#checked = Math.max(this.#checked, this.#checkedDuring(sessionID, since, at));
    this.#running.delete(sessionID);
    this.#ranOnce.add(sessionID);
  }
  /** The latest time a child's run shows OmO checked its queue at or after, if any. */
  #checkedDuring(childID: string, since: number, end: number): number {
    const { pollMs } = this.#bounds;
    return this.#tasks.has(childID) && end - since >= pollMs
      ? end - pollMs
      : Number.NEGATIVE_INFINITY;
  }
  #store(parentID: string, launches: Launch[]): void {
    if (launches.length === 0) this.#launches.delete(parentID);
    else this.#launches.set(parentID, launches);
  }
  #forgetLaunch(parentID: string, taskID: string): void {
    this.#store(
      parentID,
      this.#queue(parentID).filter((launch) => launch.taskID !== taskID),
    );
  }
  #next(): number {
    this.#order += 1;
    return this.#order;
  }
  #awaitNotice(parentID: string, wait: NoticeWait, ms: number = this.#bounds.notifyMs): void {
    clearTimeout(wait.timer);
    wait.until = Date.now() + ms;
    wait.timer = setTimeout(() => {
      if (this.#notices.get(parentID) === wait) this.#notices.delete(parentID);
    }, ms);
    wait.timer.unref();
  }
  #endWait(parentID: string): void {
    clearTimeout(this.#notices.get(parentID)?.timer);
    this.#notices.delete(parentID);
  }
  /** OmO reads an idle no sooner than `minTaskMs` after creating the child, then claims it. */
  #awaitClaim(sessionID: string, hold: Hold): void {
    const { claimMs, minTaskMs } = this.#bounds;
    this.#wait(sessionID, hold, Math.max(claimMs, hold.created + minTaskMs + claimMs - Date.now()));
  }
  #wait(sessionID: string, hold: Hold, ms: number): void {
    clearTimeout(hold.timer);
    hold.timer = setTimeout(() => {
      this.release(sessionID);
    }, ms);
    hold.timer.unref();
  }
}

/**
 * OpenCode sorts and pages a listing by last update, 50 at a time unless asked for more. A session
 * that updates between two pages moves ahead of the cursor and out of the listing, and OmO takes a
 * session its status poll lacks for gone, so one page should hold a location's sessions.
 */
const listingPage = 1000;

/** Every location's sessions, unless `directory` selects one by exact match. */
export async function listSessions(
  context: Plugin.Context,
  { directory, signal }: { readonly directory: string | undefined; readonly signal: AbortSignal },
): Promise<SessionInfo[]> {
  const sessions = new Map<string, SessionInfo>();
  const requested = new Set<string>();
  let cursor: string | undefined;
  do {
    if (cursor !== undefined) requested.add(cursor);
    const page = await context.session.list({ directory, cursor, limit: listingPage }, { signal });
    for (const session of page.data) sessions.set(session.id, session);
    cursor = page.cursor.next ?? undefined;
    if (cursor !== undefined && requested.has(cursor)) {
      console.warn("omsago: Session pagination repeated a cursor", { cursor });
      break;
    }
  } while (cursor !== undefined);
  return [...sessions.values()];
}

/** The native listing failed. This is not a location without sessions. */
export class SessionLookupUnavailable extends BridgeError {
  constructor(cause: unknown) {
    super(503, "Native session statuses are unavailable");
    this.cause = cause;
  }
}
