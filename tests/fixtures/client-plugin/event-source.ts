import assert from "node:assert/strict";
import type { OpenCodeEvent, SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { SelectedEvent, SubscribeOptions } from "@opencode/client/promise/api";
import type { Plugin } from "@opencode/plugin";
import { clientEvents, type ClientEvents, type EventBounds } from "../../../src/client/events.js";
import { BackgroundWaits, IdleHolds, SessionRetries } from "../../../src/client/sessions.js";
import { ClientSessionState } from "../../../src/client/state.js";
import { ErrorName } from "../../../src/enums.js";
import { EventLog } from "./events.js";

export function eventSession(id: string, directory = "/project"): SessionInfo {
  return {
    id,
    projectID: "project",
    location: { directory },
    time: { created: 0, updated: 1 },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

/** Live only, including the native type filter. A reconnect starts a fresh, empty stream. */
type Delivery = { readonly event: OpenCodeEvent; readonly pulled: () => void };

function notFound(sessionID: string): Error {
  return Object.assign(new Error(`fixture session ${sessionID} is gone`), {
    name: ErrorName.SessionNotFound,
  });
}

export class EventSource {
  readonly sessions: SessionInfo[] = [];
  readonly gets: string[] = [];
  readonly contexts: string[] = [];
  readonly lists: (string | undefined)[] = [];
  readonly log = new EventLog();
  /** The hooks the bridge registered, by name. */
  readonly hooks = new Map<string, (event: object) => Promise<void>>();
  subscriptions = 0;
  read: (sessionID: string) => Promise<SessionMessageInfo[]> = async () => [];
  list: (directory: string | undefined) => Promise<SessionInfo[]> = async (directory) =>
    this.sessions.filter(
      (session) => directory === undefined || session.location.directory === directory,
    );
  lookup: (sessionID: string) => Promise<SessionInfo> = async (sessionID) => {
    const found = this.sessions.find(({ id }) => id === sessionID);
    if (found === undefined) throw notFound(sessionID);
    return found;
  };
  remove: (key: string) => Promise<void> = async () => {};
  stored: (key: string) => Promise<unknown> = async () => undefined;
  #stream: ReadableStreamDefaultController<Delivery> | undefined;

  /** Resolves when the consumer has enqueued the event and pulled again, or filtered it out. */
  send(event: OpenCodeEvent): Promise<void> {
    assert.ok(this.#stream);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#stream.enqueue({ event, pulled: resolve });
    return promise;
  }

  end(): void {
    assert.ok(this.#stream);
    this.#stream.close();
    this.#stream = undefined;
  }

  async *subscribe<T extends OpenCodeEvent["type"]>(
    options?: SubscribeOptions<T>,
  ): AsyncGenerator<SelectedEvent<OpenCodeEvent, T>> {
    this.subscriptions++;
    const stream = new ReadableStream<Delivery>({
      start: (ctrl) => {
        this.#stream = ctrl;
      },
    });
    const types: readonly string[] | undefined = options?.types;
    const selected = (event: OpenCodeEvent): event is SelectedEvent<OpenCodeEvent, T> =>
      types === undefined || types.includes(event.type);
    const stop = () => {
      if (this.#stream !== undefined) this.end();
    };
    options?.signal?.addEventListener("abort", stop, { once: true });
    try {
      for await (const { event, pulled } of stream) {
        if (selected(event)) yield event;
        pulled();
      }
    } finally {
      options?.signal?.removeEventListener("abort", stop);
    }
  }

  async run(
    check: (events: ClientEvents) => Promise<void>,
    bounds?: Partial<EventBounds>,
  ): Promise<void> {
    const hook = async (name: string, handler: (event: object) => Promise<void>) => {
      this.hooks.set(name, handler);
      return { dispose: async () => {} };
    };
    const session = {
      hook,
      list: async ({ directory } = {}) => {
        this.lists.push(directory);
        return { data: await this.list(directory), cursor: {} };
      },
      get: async ({ sessionID }) => {
        this.gets.push(sessionID);
        return await this.lookup(sessionID);
      },
      context: async ({ sessionID }) => {
        this.contexts.push(sessionID);
        return await this.read(sessionID);
      },
    } satisfies Pick<Plugin.Context["session"], "list" | "get" | "context"> & { hook: typeof hook };
    const event = { subscribe: this.subscribe.bind(this) } satisfies Plugin.Context["event"];
    const host = {
      session,
      event,
      tool: { hook },
      location: { directory: "/project" },
      app: { version: "fixture" },
      storage: {
        get: async (key: string) => await this.stored(key),
        set: async () => {},
        remove: async (key: string) => {
          await this.remove(key);
        },
      },
    };
    // As in the TUI fixture, supply only the host capabilities this entry point actually calls.
    await Reflect.apply(
      async (context: Plugin.Context) => {
        const events = clientEvents(
          context,
          new SessionRetries(),
          new BackgroundWaits(),
          new IdleHolds(),
          new ClientSessionState(),
          bounds,
        );
        try {
          await events.start(this.log.sink, false);
          await check(events);
        } finally {
          await events.stop();
        }
      },
      undefined,
      [host],
    );
  }
}
