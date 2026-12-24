import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type Subagent,
  type SubagentWatchInput,
  type SubagentWatchSnapshot,
  subagentWatchMs,
} from "../subagents.js";

type Listener = (snapshot: SubagentWatchSnapshot) => void;
type ReadRows = (sessionID: string) => Subagent[];
type Scope = {
  snapshot: SubagentWatchSnapshot;
  present: boolean;
  readonly listeners: Set<Listener>;
};

// Keep room for recent navigation and lost replies without revisiting every past session on reconnect.
const maxIdlePresentScopes = 128;

export interface SubagentWatchOptions {
  /** The longest a request waits for a change before it answers unchanged. */
  readonly watchMs?: number;
  /**
   * Reads the rows to answer with until `seed`, while the projection is still incomplete. Without
   * it the watch has no such phase.
   */
  readonly unseeded?: ReadRows;
}

/**
 * Tracks recent scopes between requests, so a lost answer or a change back cannot hide a revision.
 * A request always answers: with a change, with the unchanged snapshot once the bound passes, or
 * with the current snapshot when its caller or the bridge stops waiting. None of those rejects.
 */
export class SubagentWatch {
  readonly #generation = randomUUID();
  readonly #unseededCursor = `${this.#generation}:unseeded`;
  readonly #scopes = new Map<string, Scope>();
  readonly #idlePresentScopes = new Set<string>();
  readonly #seeding = new Set<PromiseWithResolvers<void>["resolve"]>();
  readonly #readRows: ReadRows;
  readonly #exists: (sessionID: string) => boolean;
  readonly #watchMs: number;
  #unseeded: ReadRows | undefined;
  #revision = 0;

  constructor(
    readRows: ReadRows,
    exists: (sessionID: string) => boolean,
    { watchMs = subagentWatchMs, unseeded }: SubagentWatchOptions = {},
  ) {
    this.#exists = exists;
    this.#readRows = readRows;
    this.#watchMs = watchMs;
    this.#unseeded = unseeded;
  }

  async read(input: SubagentWatchInput, signal: AbortSignal): Promise<SubagentWatchSnapshot> {
    if (this.#unseeded !== undefined)
      return await this.#readUnseeded(this.#unseeded, input, signal);
    const { sessionID, cursor } = input;
    let scope = this.#scopes.get(sessionID);
    if (scope === undefined) {
      const exists = this.#exists(sessionID);
      const snapshot = exists
        ? this.#snapshot(this.#readRows(sessionID))
        : this.#missing(sessionID);
      // An absent ID has no history to retain. Store it only while a caller is actually waiting.
      if (!exists && cursor !== snapshot.cursor) return snapshot;
      scope = { snapshot, present: exists, listeners: new Set() };
      this.#scopes.set(sessionID, scope);
    }
    if (cursor !== scope.snapshot.cursor) {
      if (scope.present && scope.listeners.size === 0) this.#retainIdle(sessionID);
      return scope.snapshot;
    }

    const { promise, resolve } = Promise.withResolvers<SubagentWatchSnapshot>();
    if (scope.present && scope.listeners.size === 0) this.#idlePresentScopes.delete(sessionID);
    scope.listeners.add(resolve);
    try {
      return (await this.#within(signal, promise)) ?? scope.snapshot;
    } finally {
      // Refresh detaches the listeners it answered. Their cleanup must not touch the index again.
      if (scope.listeners.delete(resolve) && scope.listeners.size === 0) {
        if (scope.present) this.#retainIdle(sessionID);
        else this.#scopes.delete(sessionID);
      }
    }
  }

  /** Publishes what `SubagentProjection` has, and only when membership or a scope's ordered rows differ. */
  refresh(sessionIDs: Iterable<string> = this.#scopes.keys()): void {
    for (const sessionID of sessionIDs) {
      const scope = this.#scopes.get(sessionID);
      if (scope === undefined) continue;
      if (this.#exists(sessionID)) {
        const rows = this.#readRows(sessionID);
        if (scope.present && isDeepStrictEqual(rows, scope.snapshot.rows)) continue;
        scope.present = true;
        scope.snapshot = this.#snapshot(rows);
      } else {
        if (!scope.present) continue;
        scope.present = false;
        scope.snapshot = this.#missing(sessionID);
        this.#scopes.delete(sessionID);
        this.#idlePresentScopes.delete(sessionID);
      }
      // A refresh without readers updates the snapshot, but does not make it more recently used.
      if (scope.listeners.size === 0) continue;
      for (const resolve of scope.listeners) resolve(scope.snapshot);
      scope.listeners.clear();
      if (scope.present) this.#retainIdle(sessionID);
    }
  }

  /**
   * The first seed landed, so the projection is complete. Every request held for it answers with a
   * snapshot whose cursor differs from the one it holds.
   */
  seed(): void {
    this.#unseeded = undefined;
    for (const wake of this.#seeding) wake();
    this.#seeding.clear();
  }

  /** Before the seed, answer like a list under one cursor, and hold a request for it only up to the bound. */
  async #readUnseeded(
    rows: ReadRows,
    input: SubagentWatchInput,
    signal: AbortSignal,
  ): Promise<SubagentWatchSnapshot> {
    const { sessionID, cursor } = input;
    const answer = (): SubagentWatchSnapshot => ({
      cursor: this.#unseededCursor,
      rows: rows(sessionID),
    });
    if (cursor !== this.#unseededCursor) return answer();

    const { promise, resolve } = Promise.withResolvers<void>();
    this.#seeding.add(resolve);
    try {
      await this.#within(signal, promise);
    } finally {
      this.#seeding.delete(resolve);
    }
    return this.#unseeded === undefined ? await this.read(input, signal) : answer();
  }

  /** Settles like `answer`, or with undefined once the bound passes or `signal` aborts. Never rejects for either. */
  async #within<T>(signal: AbortSignal, answer: Promise<T>): Promise<T | undefined> {
    const lapsed = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => {
      lapsed.resolve(undefined);
    }, this.#watchMs);
    const detach = new AbortController();
    if (signal.aborted) lapsed.resolve(undefined);
    else
      signal.addEventListener(
        "abort",
        () => {
          lapsed.resolve(undefined);
        },
        { once: true, signal: detach.signal },
      );
    try {
      return await Promise.race([answer, lapsed.promise]);
    } finally {
      clearTimeout(timer);
      detach.abort();
    }
  }

  #retainIdle(sessionID: string): void {
    this.#idlePresentScopes.delete(sessionID);
    this.#idlePresentScopes.add(sessionID);
    if (this.#idlePresentScopes.size <= maxIdlePresentScopes) return;

    const oldest = this.#idlePresentScopes.values().next();
    if (oldest.done !== true) {
      this.#idlePresentScopes.delete(oldest.value);
      this.#scopes.delete(oldest.value);
    }
  }

  #missing(sessionID: string): SubagentWatchSnapshot {
    return { cursor: `${this.#generation}:absent:${sessionID}`, rows: [] };
  }

  #snapshot(rows: Subagent[]): SubagentWatchSnapshot {
    return { cursor: `${this.#generation}:${this.#revision++}`, rows };
  }
}
