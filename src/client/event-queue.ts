import type { OpenCodeEvent } from "@opencode/client";
import type { SelectedEvent } from "@opencode/client/promise/api";
import { SessionEventType } from "../enums.js";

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

/** High-frequency events whose only effect is a fresh message diff; back-to-back ones collapse. */
export function passiveTarget(event: NativeEvent): string | undefined {
  if (
    event.type === SessionEventType.TextDelta ||
    event.type === SessionEventType.ReasoningDelta ||
    event.type === SessionEventType.ToolProgress
  )
    return event.data.assistantMessageID;
  return undefined;
}

const nativeQueueLimit = 256;

export interface Connection {
  readonly controller: AbortController;
  /** Whether a resync has caught up on the gap before this connection; only then does backoff reset. */
  synced: boolean;
}

/** `seed` loads the initial snapshots silently; a resync announces what a gap before `connection` hid. */
export const seed: unique symbol = Symbol("seed");
type Resync = { readonly connection: Connection };
export interface CatchUpRetry {
  readonly delay: number;
  readonly sessionID: string;
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
}
/** A held child's idle, announced before its turn ends; see `IdleHolds`. */
type Early = { readonly early: string };
export type Queued =
  | NativeEvent
  | typeof seed
  | Resync
  | Early
  | { readonly catchUpRetry: CatchUpRetry };

function passive(item: Queued): item is NativeEvent {
  return typeof item === "object" && "type" in item && passiveTarget(item) !== undefined;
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
    const sameSession =
      fragment &&
      last !== undefined &&
      passive(last) &&
      last.data.sessionID === item.data.sessionID;
    // Drain a waiting prefix first: a later session's idle, move or delete must not overtake its diff.
    // A continuously ready iterator can keep yielding microtasks before a due timer gets a turn.
    if (this.#timer !== undefined && (!sameSession || performance.now() >= this.#deadline))
      this.flush();
    if (
      sameSession &&
      this.#items.length > this.#prefix &&
      passiveTarget(last) === passiveTarget(item)
    )
      this.#items[this.#items.length - 1] = item;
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
