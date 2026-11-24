import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Subagent, SubagentWatchInput, SubagentWatchSnapshot } from "../subagents.js";
import { raceAbort } from "./signal.js";

type Listener = (snapshot: SubagentWatchSnapshot) => void;
type ReadRows = (sessionID: string) => Subagent[];
type Scope = {
  snapshot: SubagentWatchSnapshot;
  present: boolean;
  readonly listeners: Set<Listener>;
};

// Keep room for recent navigation and lost replies without revisiting every past session on reconnect.
const maxIdlePresentScopes = 128;

/** Tracks recent scopes between requests, so a lost answer or a change back cannot hide a revision. */
export class SubagentWatch {
  readonly #generation = randomUUID();
  readonly #scopes = new Map<string, Scope>();
  readonly #idlePresentScopes = new Set<string>();
  readonly #readRows: () => ReadRows;
  readonly #exists: (sessionID: string) => boolean;
  #revision = 0;

  constructor(readRows: () => ReadRows, exists: (sessionID: string) => boolean) {
    this.#exists = exists;
    this.#readRows = readRows;
  }

  async read(
    { sessionID, cursor }: SubagentWatchInput,
    signal: AbortSignal,
  ): Promise<SubagentWatchSnapshot> {
    signal.throwIfAborted();
    let scope = this.#scopes.get(sessionID);
    if (scope === undefined) {
      const exists = this.#exists(sessionID);
      const snapshot = exists
        ? this.#snapshot(this.#readRows()(sessionID))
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
      return await raceAbort(signal, promise);
    } finally {
      // Refresh detaches the listeners it answered. Their cleanup must not touch the index again.
      if (scope.listeners.delete(resolve) && scope.listeners.size === 0) {
        if (scope.present) this.#retainIdle(sessionID);
        else this.#scopes.delete(sessionID);
      }
    }
  }

  /** Publish only completed reconciliations, and when membership or a scope's ordered rows differ. */
  refresh(sessionIDs: Iterable<string> = this.#scopes.keys()): void {
    let readRows: ReadRows | undefined;
    for (const sessionID of sessionIDs) {
      const scope = this.#scopes.get(sessionID);
      if (scope === undefined) continue;
      if (this.#exists(sessionID)) {
        const rows = (readRows ??= this.#readRows())(sessionID);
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
