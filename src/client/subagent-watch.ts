import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Subagent, SubagentWatchInput, SubagentWatchSnapshot } from "../subagents.js";
import { raceAbort } from "./signal.js";

type Listener = (snapshot: SubagentWatchSnapshot) => void;
type Scope = {
  snapshot: SubagentWatchSnapshot;
  readonly listeners: Set<Listener>;
};

/** Tracks a scope even between requests, so a lost answer or a change back cannot hide a revision. */
export class SubagentWatch {
  readonly #generation = randomUUID();
  readonly #scopes = new Map<string, Scope>();
  readonly #rows: (sessionID: string) => Subagent[];
  #revision = 0;

  constructor(rows: (sessionID: string) => Subagent[]) {
    this.#rows = rows;
  }

  async read(
    { sessionID, cursor }: SubagentWatchInput,
    signal: AbortSignal,
  ): Promise<SubagentWatchSnapshot> {
    signal.throwIfAborted();
    let scope = this.#scopes.get(sessionID);
    if (scope === undefined) {
      scope = { snapshot: this.#snapshot(this.#rows(sessionID)), listeners: new Set() };
      this.#scopes.set(sessionID, scope);
    }
    if (cursor !== scope.snapshot.cursor) return scope.snapshot;

    const { promise, resolve } = Promise.withResolvers<SubagentWatchSnapshot>();
    scope.listeners.add(resolve);
    try {
      return await raceAbort(signal, promise);
    } finally {
      scope.listeners.delete(resolve);
    }
  }

  /** Publish only completed reconciliations, and only when a scope's ordered rows differ. */
  refresh(sessionIDs: Iterable<string> = this.#scopes.keys()): void {
    for (const sessionID of sessionIDs) {
      const scope = this.#scopes.get(sessionID);
      if (scope === undefined) continue;
      const rows = this.#rows(sessionID);
      if (isDeepStrictEqual(rows, scope.snapshot.rows)) continue;
      scope.snapshot = this.#snapshot(rows);
      for (const resolve of scope.listeners) resolve(scope.snapshot);
      scope.listeners.clear();
    }
  }

  #snapshot(rows: Subagent[]): SubagentWatchSnapshot {
    return { cursor: `${this.#generation}:${this.#revision++}`, rows };
  }
}
