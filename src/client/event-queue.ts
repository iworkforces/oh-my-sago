import type { OpenCodeEvent } from "@opencode/client";
import type { SelectedEvent } from "@opencode/client/promise/api";
import { SessionEventType } from "../enums.js";
import type { RetryStatus } from "./sessions.js";

export const types: readonly SessionEventType[] = Object.values(SessionEventType);

export type NativeEvent = SelectedEvent<OpenCodeEvent, SessionEventType>;

export const settles: ReadonlySet<NativeEvent["type"]> = new Set([
  SessionEventType.ExecutionSucceeded,
  SessionEventType.ExecutionFailed,
  SessionEventType.ExecutionInterrupted,
]);

/** Queued live changes take precedence over retry state read during catch-up. */
export const retryTransitions: ReadonlySet<NativeEvent["type"]> = new Set([
  ...settles,
  SessionEventType.ExecutionStarted,
  SessionEventType.StepStarted,
  SessionEventType.RetryScheduled,
  SessionEventType.Moved,
  SessionEventType.Deleted,
]);

export type Fragment = Extract<
  NativeEvent,
  {
    readonly type:
      | typeof SessionEventType.TextDelta
      | typeof SessionEventType.ReasoningDelta
      | typeof SessionEventType.ToolProgress;
  }
>;

/** High-frequency live-only events: the host never stores them, so each carries its own content. */
export function isFragment(event: NativeEvent): event is Fragment {
  return (
    event.type === SessionEventType.TextDelta ||
    event.type === SessionEventType.ReasoningDelta ||
    event.type === SessionEventType.ToolProgress
  );
}

/** The part a fragment extends. Text and reasoning ordinals count within a step, per kind. */
function fragmentKey(event: Fragment): string {
  const { sessionID, assistantMessageID } = event.data;
  const part = event.type === SessionEventType.ToolProgress ? event.data.id : event.data.ordinal;
  return `${event.type} ${sessionID} ${assistantMessageID} ${part}`;
}

/** Deltas of one part concatenate; tool progress is replacement metadata, so the latest wins. */
function merge(last: Fragment, item: Fragment): Fragment {
  if (last.type === SessionEventType.ToolProgress || item.type === SessionEventType.ToolProgress)
    return item;
  return { ...item, data: { ...item.data, delta: last.data.delta + item.data.delta } };
}

const nativeQueueLimit = 256;

export interface Connection {
  readonly controller: AbortController;
  /** Whether a resync has caught up on the gap before this connection; only then does backoff reset. */
  synced: boolean;
}

/** `seed` loads the initial snapshots silently; a resync announces what a gap before `connection` hid. */
export const seed: unique symbol = Symbol("seed");
/** A hand-off changed the view without a native event. Publish it after any pending delivery. */
export const refresh: unique symbol = Symbol("refresh");
type Resync = { readonly connection: Connection };
export interface CatchUpRetry {
  readonly delay: number;
  readonly sessionID: string;
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
}
/** A held child's idle, announced before its turn ends; see `IdleHolds`. */
type Early = { readonly early: string };
/** A pending retry whose time has passed; see `SessionRetries.onExpire`. */
export interface ExpiredRetry {
  readonly sessionID: string;
  readonly expected: RetryStatus;
}
export type Queued =
  | NativeEvent
  | typeof seed
  | typeof refresh
  | Resync
  | Early
  | { readonly catchUpRetry: CatchUpRetry }
  | { readonly expireRetry: ExpiredRetry };

function passive(item: Queued | undefined): item is Fragment {
  return typeof item === "object" && "type" in item && isFragment(item);
}

/** A passive-only prefix gets one deadline from its first arrival, never from its last. */
export class EventQueue {
  readonly #items: Queued[] = [];
  readonly #passiveMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #deadline = 0;
  #prefix = 0;
  #wake: (() => void) | undefined;
  #drained: (() => void) | undefined;

  constructor(passiveMs: number) {
    this.#passiveMs = passiveMs;
  }

  flush(): void {
    if (this.#timer !== undefined) {
      this.#prefix = this.#items.length;
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#wake?.();
  }

  stop(): void {
    this.flush();
    this.#drained?.();
  }

  push(item: Queued): void {
    const last = this.#items.at(-1);
    const fragment = passive(item);
    // Passive fragments share a window across sessions, but lifecycle events must not overtake it.
    // A continuously ready iterator can keep yielding microtasks before a due timer gets a turn.
    if (this.#timer !== undefined && (!fragment || performance.now() >= this.#deadline))
      this.flush();
    if (
      passive(item) &&
      passive(last) &&
      this.#items.length > this.#prefix &&
      fragmentKey(last) === fragmentKey(item)
    )
      this.#items[this.#items.length - 1] = merge(last, item);
    else this.#items.push(item);
    if (last === undefined && fragment) {
      this.#deadline = performance.now() + this.#passiveMs;
      this.#timer = setTimeout(() => {
        this.flush();
      }, this.#passiveMs);
    } else if (this.#timer === undefined || this.#items.length >= nativeQueueLimit) this.flush();
  }

  waitForCapacity(): Promise<void> | undefined {
    if (this.#items.length >= nativeQueueLimit)
      return new Promise((resolve) => {
        this.#drained = resolve;
      });
    return undefined;
  }

  async take(): Promise<Queued[]> {
    if (this.#items.length === 0 || this.#timer !== undefined)
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    this.#wake = undefined;
    const batch = this.#items.splice(0, this.#prefix || this.#items.length);
    this.#prefix = 0;
    this.#drained?.();
    this.#drained = undefined;
    return batch;
  }
}
