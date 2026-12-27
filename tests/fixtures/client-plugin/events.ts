import type { Plugin } from "@opencode/plugin";
import type { LegacyEvent, LegacyEventSink } from "../../../src/client/events.js";
import { abortedBy } from "../../../src/client/signal.js";
import { LegacyEventType, SessionEventType } from "../../../src/enums.js";

type Match = (event: LegacyEvent) => boolean;

export function sessionOf(event: LegacyEvent): string | undefined {
  if (event.type === LegacyEventType.MessageUpdated) return event.properties.info.sessionID;
  if (event.type === LegacyEventType.MessagePartUpdated) return event.properties.part.sessionID;
  return "sessionID" in event.properties && typeof event.properties.sessionID === "string"
    ? event.properties.sessionID
    : undefined;
}

export const idleOf =
  (sessionID: string): Match =>
  (event) =>
    event.type === LegacyEventType.SessionIdle && event.properties.sessionID === sessionID;

export const compactionOf =
  (
    type:
      | typeof LegacyEventType.SessionCompactionStarted
      | typeof LegacyEventType.SessionCompactionEnded
      | typeof LegacyEventType.SessionCompactionFailed
      | typeof LegacyEventType.SessionCompacted,
    sessionID: string,
  ): Match =>
  (event) =>
    event.type === type && event.properties.sessionID === sessionID;

export class EventLog {
  readonly #events: LegacyEvent[] = [];
  readonly #waiters = new Set<{ readonly match: Match; readonly resolve: () => void }>();
  readonly sink: LegacyEventSink;

  constructor(observe?: (event: LegacyEvent) => Promise<void>) {
    this.sink = {
      event: async ({ event }) => {
        this.#events.push(event);
        await observe?.(event);
        for (const waiter of this.#waiters)
          if (waiter.match(event)) {
            this.#waiters.delete(waiter);
            waiter.resolve();
          }
      },
    };
  }

  mark(): number {
    return this.#events.length;
  }

  since(mark: number, sessionID?: string): LegacyEvent[] {
    return this.#events
      .slice(mark)
      .filter((event) => sessionID === undefined || sessionOf(event) === sessionID);
  }

  async until(match: Match, label: string, mark = 0): Promise<void> {
    if (this.#events.slice(mark).some(match)) return;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      this.#waiters.delete(waiter);
      reject(new Error(`Timed out waiting for ${label}`));
    }, 20_000);
    const waiter = {
      match,
      resolve: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    this.#waiters.add(waiter);
    await promise;
  }
}

/**
 * The host's text starts, which a held request waits for. OpenCode 2.4.4 starts a step, and records
 * its assistant message, only once the provider streams content, and publishes a text start right
 * after. An attempt that fails before content publishes a step start of its own, late and together
 * with its retry, but never a text start, so only a response that has begun satisfies a wait.
 */
export class StepWatch implements AsyncDisposable {
  readonly #waiting = new Map<string, PromiseWithResolvers<void>[]>();
  readonly #stop = new AbortController();
  readonly #reading: Promise<void>;

  constructor(context: Plugin.Context) {
    const events = context.event.subscribe({
      types: [SessionEventType.TextStarted],
      signal: this.#stop.signal,
    });
    const iterator = events[Symbol.asyncIterator]();
    // Pull at once, so the subscription is live before any request can start a response.
    const first = iterator.next();
    this.#reading = (async () => {
      for (let next = await first; next.done !== true; next = await iterator.next())
        for (const waiter of this.#waiting.get(next.value.data.sessionID)?.splice(0) ?? [])
          waiter.resolve();
    })();
  }

  /**
   * Settles when the host next starts a text part of the session. Ask before the response begins.
   */
  next(sessionID: string): Promise<void> {
    const waiter = Promise.withResolvers<void>();
    this.#waiting.set(sessionID, [...(this.#waiting.get(sessionID) ?? []), waiter]);
    return waiter.promise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#stop.abort();
    try {
      await this.#reading;
    } catch (error) {
      if (!abortedBy(this.#stop.signal, error)) throw error;
    }
  }
}
