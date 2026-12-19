import type { Plugin } from "@opencode/plugin";
import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { todoSource } from "./todo-source.js";
import { type TodoUpdate, sourceTodos } from "./todos.js";

/** What OmO was last sent for a session: the key of its source and, once sent, the list. */
interface Sent {
  readonly key: string;
  readonly list: string | undefined;
}

/**
 * Per session, the write or checkpoint behind the last todo list OmO was sent. OmO caches only
 * whether a session has unfinished work, so a list it never got can leave a stale answer, while
 * one it already got must not go out twice. A session OmO heard nothing about stands for no list.
 */
export class TodoLedger {
  readonly #sent = new Map<string, Sent>();
  /** Sessions whose list a catch-up still owes OmO, so their next one reads their records. */
  readonly #stale = new Set<string>();

  #key(sessionID: string): string {
    return this.#sent.get(sessionID)?.key ?? "";
  }

  /** Takes the list `records` show as sent: history the seed or an earlier settle covered. */
  seed(session: SessionInfo, records: readonly SessionMessageInfo[]): void {
    const source = todoSource(session, records);
    if (source !== undefined && !this.#sent.has(session.id))
      this.#sent.set(session.id, { key: source.key, list: undefined });
  }

  /** Whether this list is still to be sent; if so, from here on it counts as sent. */
  claim(sessionID: string, { key, todos }: TodoUpdate): boolean {
    if (this.#key(sessionID) === key) return false;
    this.#sent.set(sessionID, { key, list: JSON.stringify(todos) });
    this.#stale.delete(sessionID);
    return true;
  }

  /**
   * What a catch-up must send: the list these records stand on, unless OmO already has it.
   * Records that cannot place the list send nothing, which is never a clear, and neither does a
   * list OmO already has that now sits behind a new source, such as a compaction checkpoint. A
   * failed read throws and leaves the session stale, so its next catch-up reads and tries again.
   */
  async changed(
    storage: Plugin.Context["storage"],
    session: SessionInfo,
    records: readonly SessionMessageInfo[],
  ): Promise<TodoUpdate | undefined> {
    const source = todoSource(session, records);
    if (source === undefined || source.key === this.#key(session.id)) {
      this.#stale.delete(session.id);
      return undefined;
    }
    this.#stale.add(session.id);
    const todos = await sourceTodos(storage, session.id, source);
    const list = todos === undefined ? undefined : JSON.stringify(todos);
    if (todos !== undefined && list !== this.#sent.get(session.id)?.list)
      return { key: source.key, todos };
    if (list !== undefined) this.#sent.set(session.id, { key: source.key, list });
    this.#stale.delete(session.id);
    return undefined;
  }

  markStale(sessionID: string): void {
    this.#stale.add(sessionID);
  }

  stale(sessionID: string): boolean {
    return this.#stale.has(sessionID);
  }

  delete(sessionID: string): void {
    this.#sent.delete(sessionID);
    this.#stale.delete(sessionID);
  }

  clear(): void {
    this.#sent.clear();
    this.#stale.clear();
  }
}
