import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import type { SessionInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { Location } from "@opencode/schema/location";
import { z } from "zod";
import { BridgeError } from "../../../src/client/errors.js";
import { clientEvents } from "../../../src/client/events.js";
import { createClientBridge } from "../../../src/client/index.js";
import {
  BackgroundWaits,
  IdleHolds,
  isBusy,
  type RetryStatus,
  SessionLookupUnavailable,
  SessionRetries,
} from "../../../src/client/sessions.js";
import { sessionRoutes } from "../../../src/client/session-routes.js";
import { raceAbort } from "../../../src/client/signal.js";
import { ClientSessionState } from "../../../src/client/state.js";
import { forSession } from "../../../src/client/toast-session.js";
import { NativeSessionHook } from "../../../src/hooks.js";
import type { RequestHistory } from "../../../src/session/model.js";
import {
  ContentKind,
  ErrorName,
  LegacyEventType,
  MessageRole,
  SessionEventType,
  SessionStatusKind,
} from "../../../src/enums.js";
import { EventLog, idleOf } from "./events.js";
import type { ClientModel } from "./model.js";
import { hasCompletedTodo } from "./todos.js";
import { settledOrder } from "./turns.js";

type Bridge = ReturnType<typeof createClientBridge>;
type Outcome = { readonly done: true; readonly value: undefined };
const sessionData = z.object({ sessionID: z.string() });
const pendingRetry: RetryStatus = {
  type: SessionStatusKind.Retry,
  attempt: 1,
  message: "fixture retry",
  next: 1,
};

const emptyHistory = (sessionID: string): RequestHistory => ({
  records: [],
  message: { id: "request", sessionID, role: MessageRole.User, time: { created: 0 } },
});

const namedModel = { providerID: "fixture", id: "named" };

/** Gives a session an entry in each per-session store a deletion must clear. */
async function remember(
  state: ClientSessionState,
  retries: SessionRetries,
  sessionID: string,
): Promise<void> {
  await state.variant(sessionID, () => Promise.resolve(emptyHistory(sessionID)));
  state.named(sessionID, namedModel);
  retries.set(sessionID, pendingRetry);
}

function forgotten(state: ClientSessionState, retries: SessionRetries, sessionID: string): boolean {
  return (
    state.take(sessionID) === undefined &&
    !state.leftVariant(sessionID, namedModel) &&
    !retries.clear(sessionID)
  );
}

/** A native event stream the fixture can end, fail or hold down, counting what it delivers. */
export class FlakyStream {
  down = false;
  connections = 0;
  /** Relayed subscriptions their consumer has not closed yet. */
  active = 0;
  readonly delivered = new Map<string, number>();
  readonly #pulled = new Map<string, PromiseWithResolvers<void>>();
  #cut: PromiseWithResolvers<Outcome> | undefined;
  #reopened = Promise.withResolvers<void>();
  #resume: Promise<void> | undefined;

  readonly subscribe: Plugin.Context["event"]["subscribe"];

  constructor(context: Plugin.Context) {
    this.subscribe = (options) => this.#relay(() => context.event.subscribe(options));
  }

  /** Settles once a subscription opened after the last `end` or `fail` is delivering. */
  reopened(): Promise<void> {
    return this.#reopened.promise;
  }

  /** Settles once the consumer has taken the session's next event of this type and asked for more. */
  pulled(sessionID: string, type: string): Promise<void> {
    const waiter = Promise.withResolvers<void>();
    this.#pulled.set(`${sessionID} ${type}`, waiter);
    return waiter.promise;
  }

  end(): void {
    this.#reopened = Promise.withResolvers<void>();
    this.#cut?.resolve({ done: true, value: undefined });
  }

  fail(error: Error, resume?: Promise<void>): void {
    this.#reopened = Promise.withResolvers<void>();
    this.#resume = resume;
    this.#cut?.reject(error);
  }

  async *#relay<Event extends { readonly type: string }>(
    open: () => AsyncIterable<Event>,
  ): AsyncGenerator<Event, void> {
    if (this.down) throw new Error("fixture event stream is down");
    const cut = Promise.withResolvers<Outcome>();
    this.#cut = cut;
    const iterator = open()[Symbol.asyncIterator]();
    this.connections++;
    this.active++;
    try {
      const first = iterator.next();
      this.#reopened.resolve();
      for (let next = await Promise.race([first, cut.promise]); next.done !== true;) {
        const event: { readonly type: string; readonly data?: unknown } = next.value;
        const sessionID = sessionData.parse(event.data).sessionID;
        this.delivered.set(sessionID, (this.delivered.get(sessionID) ?? 0) + 1);
        yield next.value;
        const key = `${sessionID} ${event.type}`;
        this.#pulled.get(key)?.resolve();
        this.#pulled.delete(key);
        next = await Promise.race([iterator.next(), cut.promise]);
      }
    } finally {
      this.active--;
      await iterator.return?.();
      const resume = this.#resume;
      this.#resume = undefined;
      await resume;
    }
  }
}

interface Held {
  sessionID?: string;
  /** Settles once the sink starts stalling on the held session's busy status. */
  readonly entered: PromiseWithResolvers<void>;
  readonly release: PromiseWithResolvers<void>;
}

/** An event log whose sink stalls on the held session's busy status until released. */
function holdingLog(): { readonly log: EventLog; readonly held: Held } {
  const held: Held = {
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  const log = new EventLog(async (event) => {
    if (
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === held.sessionID &&
      event.properties.status.type === SessionStatusKind.Busy
    ) {
      held.entered.resolve();
      await held.release.promise;
    }
  });
  return { log, held };
}

/** Runs `action` and returns the first argument of every `console.error` call made meanwhile. */
async function errorsDuring(action: () => Promise<void>): Promise<unknown[]> {
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...data: unknown[]) => {
    logged.push(data[0]);
    original(...data);
  };
  try {
    await action();
  } finally {
    console.error = original;
  }
  return logged;
}

async function createSession(bridge: Bridge, title: string): Promise<string> {
  const created = await bridge.input.client.session.create({ body: { title } });
  assert.ok(created.data, JSON.stringify(created.error));
  return created.data.id;
}

async function promptSession(bridge: Bridge, id: string, text: string): Promise<void> {
  const reply = await bridge.input.client.session.prompt({
    path: { id },
    body: { parts: [{ type: ContentKind.Text, text }] },
  });
  assert.ok(reply.data, JSON.stringify(reply.error));
}

/** A todo lookup failure must not cost a coalesced turn its idle. */
export async function verifyTodoFailure(
  context: Plugin.Context,
  bridge: Bridge,
): Promise<"passed"> {
  const stream = new FlakyStream(context);
  const { log, held } = holdingLog();
  let observed = false;
  let failed = false;
  const failing: Plugin.Context = {
    ...context,
    event: { subscribe: stream.subscribe },
    session: {
      ...context.session,
      async context(input, options) {
        if (input.sessionID !== held.sessionID)
          return await context.session.context(input, options);
        if (observed && !failed) {
          failed = true;
          throw new Error("fixture todo lookup failure");
        }
        const records = await context.session.context(input, options);
        observed = hasCompletedTodo(records);
        return records;
      },
    },
  };
  const events = clientEvents(
    failing,
    new SessionRetries(),
    new BackgroundWaits(),
    new IdleHolds(),
    new ClientSessionState(),
  );
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => events.stop());
  await events.start(log.sink);
  const id = await createSession(bridge, "stability todo failure");
  await log.until(
    (event) => event.type === LegacyEventType.SessionCreated && event.properties.info.id === id,
    "the todo failure session's creation",
  );
  held.sessionID = id;
  const queued = stream.pulled(id, SessionEventType.ExecutionSucceeded);
  await promptSession(bridge, id, "CLIENT_TODO");
  await queued;
  held.release.resolve();
  await log.until(idleOf(id), "idle after a todo lookup failure");
  assert.ok(failed, "the fixture must force a todo lookup failure");
  const types = settledOrder(log.since(0, id));
  assert.equal(types.filter((type) => type === LegacyEventType.SessionIdle).length, 1);
  assert.ok(!types.includes(LegacyEventType.TodoUpdated), JSON.stringify(types));
  return "passed";
}

export async function verifyStability(
  context: Plugin.Context,
  bridge: Bridge,
): Promise<Readonly<Record<"startup" | "recovery" | "coalescing", "passed">>> {
  const stream = new FlakyStream(context);
  const fetches = new Map<string, number>();
  let seedFailures = 1;
  let failCatchUpFor: string | undefined;
  let transientFailures = 0;
  let failPersistentlyFor: string | undefined;
  let persistentReads = 0;
  const flaky: Plugin.Context = {
    ...context,
    event: { subscribe: stream.subscribe },
    session: {
      ...context.session,
      async list(input, options) {
        if (seedFailures-- > 0) throw new Error("fixture seed failure");
        return await context.session.list(input, options);
      },
      async context(input, options) {
        fetches.set(input.sessionID, (fetches.get(input.sessionID) ?? 0) + 1);
        if (input.sessionID === failPersistentlyFor) {
          persistentReads++;
          throw new Error("fixture persistent reconnect context failure");
        }
        if (input.sessionID === failCatchUpFor) {
          if (++transientFailures === 2) failCatchUpFor = undefined;
          throw new Error("fixture reconnect context failure");
        }
        return await context.session.context(input, options);
      },
    },
  };
  const { log, held } = holdingLog();
  const retries = new SessionRetries();
  const state = new ClientSessionState();
  const events = clientEvents(flaky, retries, new BackgroundWaits(), new IdleHolds(), state);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => events.stop());

  // Startup succeeds through a failed seed, which retries while delivery runs.
  await events.start(log.sink);
  const unseeded = await events.watchSubagents(
    { sessionID: "unseeded" },
    AbortSignal.timeout(10_000),
  );
  // The answer may come before the retried seed lands; holding its cursor waits for that seed.
  await events.watchSubagents(
    { sessionID: "unseeded", cursor: unseeded.cursor },
    AbortSignal.timeout(10_000),
  );
  assert.ok(seedFailures < 0, "the fixture must fail the first seed");

  const create = (title: string): Promise<string> => createSession(bridge, title);
  const prompt = (id: string): Promise<void> => promptSession(bridge, id, "CLIENT_STABILITY");
  const idles = (mark: number, id: string): number =>
    log.since(mark, id).filter((event) => event.type === LegacyEventType.SessionIdle).length;
  const live = async (id: string, label: string): Promise<void> => {
    const mark = log.mark();
    await prompt(id);
    await log.until(idleOf(id), label, mark);
    settledOrder(log.since(mark, id));
    assert.equal(idles(mark, id), 1, label);
  };

  const ended = await create("stability ended");
  const doomed = await create("stability deleted");
  await log.until(
    (event) => event.type === LegacyEventType.SessionCreated && event.properties.info.id === doomed,
    "the doomed session's creation",
  );
  stream.end();
  await stream.reopened();
  await live(ended, "idle after the stream ended and resubscribed");

  await remember(state, retries, doomed);
  const gap = log.mark();
  stream.down = true;
  stream.fail(new Error("fixture event stream failure"));
  const missed = await create("stability gap");
  await prompt(missed);
  assert.equal((await bridge.input.client.session.delete({ path: { id: doomed } })).data, true);
  stream.down = false;
  await stream.reopened();
  await log.until(idleOf(missed), "idle for a turn that ran while the stream was down", gap);
  await log.until(
    (event) => event.type === LegacyEventType.SessionDeleted && event.properties.info.id === doomed,
    "deletion of a session removed while the stream was down",
    gap,
  );
  assert.ok(forgotten(state, retries, doomed), "a resync kept a deleted session's state");
  const caught = log.since(gap, missed);
  const types = settledOrder(caught);
  assert.ok(
    log
      .since(gap)
      .some(
        (event) =>
          event.type === LegacyEventType.SessionCreated && event.properties.info.id === missed,
      ),
    "a session created while the stream was down was never announced",
  );
  assert.equal(idles(gap, missed), 1, JSON.stringify(types));
  assert.ok(
    caught.some(
      (event) =>
        event.type === LegacyEventType.MessageUpdated &&
        event.properties.info.role === MessageRole.Assistant,
    ),
    JSON.stringify(types),
  );
  await live(missed, "idle for a live turn after the outage");

  const persistent = await create("stability persistent reconnect failure");
  await live(persistent, "initial idle for persistent reconnect failure");
  const failedRead = log.mark();
  const deliveredBeforeGap = stream.delivered.get(ended);
  const connectionsBeforeGap = stream.connections;
  const resume = Promise.withResolvers<void>();
  stream.fail(new Error("fixture reconnect gap"), resume.promise);
  try {
    await prompt(ended);
    await prompt(missed);
    await prompt(persistent);
    failCatchUpFor = ended;
    failPersistentlyFor = persistent;
  } finally {
    resume.resolve();
  }
  await stream.reopened();
  await log.until(idleOf(missed), "a healthy session's recovered idle", failedRead);
  await log.until(idleOf(ended), "idle after a failed reconnect context read", failedRead);
  assert.equal(failCatchUpFor, undefined, "the fixture must force a catch-up context failure");
  assert.equal(stream.delivered.get(ended), deliveredBeforeGap, "no live event recovered the idle");
  assert.equal(stream.connections, connectionsBeforeGap + 1, "idle needed another reconnect");
  const recovered = settledOrder(log.since(failedRead, ended));
  assert.ok(recovered.includes(LegacyEventType.MessagePartUpdated), JSON.stringify(recovered));
  assert.equal(idles(failedRead, ended), 1, JSON.stringify(recovered));
  const gapEvents = log.since(failedRead);
  assert.ok(gapEvents.findIndex(idleOf(missed)) < gapEvents.findIndex(idleOf(ended)));

  const busy = await create("stability coalescing");
  await log.until(
    (event) => event.type === LegacyEventType.SessionCreated && event.properties.info.id === busy,
    "the coalescing session's creation",
  );
  held.sessionID = busy;
  const before = { fetches: fetches.get(busy) ?? 0, delivered: stream.delivered.get(busy) ?? 0 };
  const coalesced = log.mark();
  const queued = stream.pulled(busy, SessionEventType.ExecutionSucceeded);
  await prompt(busy);
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === busy &&
      event.properties.status.type === SessionStatusKind.Busy,
    "the held busy status",
    coalesced,
  );
  await queued;
  held.release.resolve();
  await log.until(idleOf(busy), "idle after a coalesced turn", coalesced);
  settledOrder(log.since(coalesced, busy));
  const delivered = (stream.delivered.get(busy) ?? 0) - before.delivered;
  const fetched = (fetches.get(busy) ?? 0) - before.fetches;
  assert.ok(delivered >= 4, `only ${delivered} native events reached the bridge`);
  assert.ok(fetched <= 2, `${fetched} snapshot fetches for ${delivered} native events`);
  // Leave the stream open long enough to catch another delayed read or an unsolicited reconnect.
  await sleep(300);
  assert.ok(persistentReads >= 2, "persistent errors also exercise the retry path");
  assert.equal(transientFailures, 2, "a quiet session recovered after two failed reads");
  assert.equal(idles(failedRead, persistent), 0, "a failed context read must not publish idle");
  assert.equal(idles(failedRead, ended), 1, "the recovered idle must not repeat");
  assert.equal(stream.connections, connectionsBeforeGap + 1);
  return { startup: "passed", recovery: "passed", coalescing: "passed" };
}

/**
 * OpenCode publishes every location's session events on one bus, so a bridge announces only its own
 * location's sessions. The bridge here lives in another directory, where only a relocated sentinel
 * session belongs; the bus delivers in order, so the sentinel's idle and deletion arrive after
 * everything the foreign session did.
 */
export async function verifyLocationScope(
  context: Plugin.Context,
  bridge: Bridge,
): Promise<"passed"> {
  const elsewhere = Location.Info.fields.directory.make(`${context.location.directory}-elsewhere`);
  const foreign = await createSession(bridge, "location scope foreign");
  const sentinel = await createSession(bridge, "location scope sentinel");
  const relocate = (session: SessionInfo): SessionInfo =>
    session.id === sentinel ? { ...session, location: { directory: elsewhere } } : session;
  const scoped: Plugin.Context = {
    ...context,
    location: new Location.Info({ directory: elsewhere, project: context.location.project }),
    session: {
      ...context.session,
      async get(input, options) {
        return relocate(await context.session.get(input, options));
      },
      async list(input, options) {
        const page = await context.session.list(input, options);
        return { ...page, data: page.data.map(relocate) };
      },
    },
  };
  const log = new EventLog();
  const events = clientEvents(
    scoped,
    new SessionRetries(),
    new BackgroundWaits(),
    new IdleHolds(),
    new ClientSessionState(),
  );
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => events.stop());
  const logged = await errorsDuring(async () => {
    await events.start(log.sink);
    await promptSession(bridge, foreign, "CLIENT_STABILITY");
    await promptSession(bridge, sentinel, "CLIENT_STABILITY");
    await log.until(idleOf(sentinel), "the sentinel's idle in its own location");
    await context.session.remove({ sessionID: foreign });
    await context.session.remove({ sessionID: sentinel });
    await log.until(
      (event) =>
        event.type === LegacyEventType.SessionDeleted && event.properties.info.id === sentinel,
      "the sentinel's deletion",
    );
  });
  assert.deepEqual(
    log.since(0, foreign).map((event) => event.type),
    [],
  );
  const idles = log
    .since(0, sentinel)
    .filter((event) => event.type === LegacyEventType.SessionIdle);
  assert.equal(idles.length, 1);
  assert.deepEqual(logged, []);
  return "passed";
}

const routesKey = Symbol.for("omsago.bridge.routes.v1");
const loopbackKey = Symbol.for("omsago.bridge.session-loopback.v1");
const handOffsKey = Symbol.for("omsago.bridge.handoffs.v1");
const parkedHandOff = z.object({
  handOff: z.object({ children: z.array(z.object({ sessionID: z.string() })) }),
});

/** The children closed bridges in the directory handed on that no bridge took over yet. */
function parkedChildren(directory: string): string[] {
  const registry: unknown = Reflect.get(globalThis, handOffsKey);
  if (!(registry instanceof Map)) return [];
  const parked: unknown = registry.get(directory);
  if (!(parked instanceof Set)) return [];
  return [...parked].flatMap((entry) => {
    const found = parkedHandOff.safeParse(entry);
    return found.success ? found.data.handOff.children.map(({ sessionID }) => sessionID) : [];
  });
}

/** The session loopback answers OmO's global-fetch client with NotFoundError. */
async function notFound(serverUrl: URL): Promise<void> {
  const response = await fetch(new URL("/session", serverUrl));
  assert.equal(response.status, 404);
  assert.equal(
    z.object({ name: z.string() }).parse(await response.json()).name,
    ErrorName.NotFound,
  );
}

/** Settles at the next directory lookup in the bridge registry, as a closed bridge makes one. */
function nextLookup(): Promise<void> {
  const registry: unknown = Reflect.get(globalThis, routesKey);
  assert.ok(registry instanceof Map);
  const looked = Promise.withResolvers<void>();
  Reflect.set(registry, "get", (key: unknown): unknown => {
    Reflect.deleteProperty(registry, "get");
    looked.resolve();
    return registry.get(key);
  });
  return looked.promise;
}

function isRoute(value: unknown): value is (request: Request) => Promise<Response> {
  return typeof value === "function";
}

const bridgeError =
  (status: number) =>
  (error: unknown): boolean =>
    error instanceof BridgeError && error.status === status;

/** Stopping is bounded and final even while a handler or the seed listing never settles. */
export async function verifyStop(
  context: Plugin.Context,
  bridge: Bridge,
): Promise<
  Readonly<
    Record<
      | "stalledHandler"
      | "stalledSeed"
      | "stoppedDelivery"
      | "closedTransport"
      | "rejectedHalt"
      | "successor"
      | "olderHandOff"
      | "unreadableHandOff",
      "passed"
    >
  >
> {
  await using cleanup = new AsyncDisposableStack();

  const stall = Promise.withResolvers<void>();
  cleanup.defer(() => {
    stall.resolve();
  });
  const entered = Promise.withResolvers<void>();
  let handled = 0;
  const stalled = clientEvents(
    context,
    new SessionRetries(),
    new BackgroundWaits(),
    new IdleHolds(),
    new ClientSessionState(),
    {
      stopMs: 50,
    },
  );
  cleanup.defer(() => stalled.stop());
  await stalled.start({
    async event() {
      handled++;
      entered.resolve();
      await stall.promise;
    },
  });
  await createSession(bridge, "stop with a stalled handler");
  await entered.promise;
  const logged = await errorsDuring(() => stalled.stop());
  assert.equal(handled, 1);
  assert.equal(
    logged.filter(
      (message) => typeof message === "string" && message.startsWith("Client bridge stopped"),
    ).length,
    1,
    JSON.stringify(logged),
  );

  const listing = Promise.withResolvers<void>();
  cleanup.defer(() => {
    listing.resolve();
  });
  let listed: AbortSignal | undefined;
  const seedStream = new FlakyStream(context);
  const unlisted: Plugin.Context = {
    ...context,
    event: { subscribe: seedStream.subscribe },
    session: {
      ...context.session,
      async list(input, options) {
        listed = options?.signal;
        await listing.promise;
        return await context.session.list(input, options);
      },
    },
  };
  const seedless = clientEvents(
    unlisted,
    new SessionRetries(),
    new BackgroundWaits(),
    new IdleHolds(),
    new ClientSessionState(),
    {
      startMs: 50,
    },
  );
  cleanup.defer(() => seedless.stop());
  const seedlessLog = new EventLog();
  await seedless.start(seedlessLog.sink);
  assert.equal(listed?.aborted, true);
  // Delivery runs while the seed retries.
  const unseeded = await createSession(bridge, "delivery while the seed stalls");
  await seedlessLog.until(
    (event) =>
      event.type === LegacyEventType.SessionCreated && event.properties.info.id === unseeded,
    "a creation delivered while the seed stalls",
  );
  await seedless.stop();
  assert.equal(seedStream.active, 0);

  const stream = new FlakyStream(context);
  const flaky: Plugin.Context = { ...context, event: { subscribe: stream.subscribe } };
  const { log, held } = holdingLog();
  const delivering = clientEvents(
    flaky,
    new SessionRetries(),
    new BackgroundWaits(),
    new IdleHolds(),
    new ClientSessionState(),
    {
      stopMs: 60_000,
    },
  );
  cleanup.defer(() => delivering.stop());
  cleanup.defer(() => {
    held.release.resolve();
  });
  await delivering.start(log.sink);
  const id = await createSession(bridge, "stop during delivery");
  await log.until(
    (event) => event.type === LegacyEventType.SessionCreated && event.properties.info.id === id,
    "the stopped session's creation",
  );
  held.sessionID = id;
  const queued = stream.pulled(id, SessionEventType.ExecutionSucceeded);
  await promptSession(bridge, id, "CLIENT_STABILITY");
  await held.entered.promise;
  await queued;
  const mark = log.mark();
  const stopping = delivering.stop();
  held.release.resolve();
  await stopping;
  assert.deepEqual(
    log.since(mark).map((event) => event.type),
    [],
  );

  const closing = createClientBridge(context, { emit: () => Promise.resolve() });
  cleanup.defer(() => closing.close());
  await notFound(closing.input.serverUrl);
  await closing.start(new EventLog().sink);
  closing.sessionState.noticed(id, ["CLIENT_CLOSED_NOTICE"], "fixture-prompt");
  await closing.stop();
  const sessions = await closing.input.client.session.list();
  assert.ok(sessions.data, JSON.stringify(sessions.error));
  // A stopped bridge still routes prompts, so it keeps their notices until it closes.
  assert.equal(closing.sessionState.noticeID(id, "CLIENT_CLOSED_NOTICE"), "fixture-prompt");
  await closing.close();
  assert.equal(closing.sessionState.noticeID(id, "CLIENT_CLOSED_NOTICE"), undefined);
  await closing.close();
  // The fixture's own bridge for this directory is still open, so it answers for the closed one.
  const forwarded = await closing.input.client.session.list();
  assert.ok(forwarded.data, JSON.stringify(forwarded.error));
  // That bridge holds the loopback every bridge shares, so the closed one's address still answers.
  await notFound(closing.input.serverUrl);

  // A hook that fails to dispose fails the first stop alone. The rest of the bridge still stops,
  // and as it closes it forgets its sessions, hands its children on and forwards like any other.
  const disposal = new Error("fixture hook disposal failure");
  const failing = createClientBridge(
    {
      ...context,
      session: {
        ...context.session,
        hook: async (name, callback, options) => {
          const registered = await context.session.hook(name, callback, options);
          if (name !== NativeSessionHook.Idle) return registered;
          return {
            async dispose() {
              await registered.dispose();
              throw disposal;
            },
          };
        },
      },
    },
    { emit: () => Promise.resolve() },
  );
  cleanup.defer(() => failing.close());
  await failing.start(new EventLog().sink);
  const failingParent = await createSession(failing, "a parent before a failed stop");
  const failingChild = await failing.input.client.session.create({
    body: { parentID: failingParent, title: "a child before a failed stop" },
  });
  assert.ok(failingChild.data, JSON.stringify(failingChild.error));
  failing.sessionState.noticed(failingParent, ["CLIENT_FAILED_NOTICE"], "fixture-prompt");
  await assert.rejects(failing.stop(), (error) => error === disposal);
  await failing.stop();
  await failing.close();
  assert.equal(failing.sessionState.noticeID(failingParent, "CLIENT_FAILED_NOTICE"), undefined);
  assert.ok(parkedChildren(context.location.directory).includes(failingChild.data.id));
  // A bridge without OmO's notices holds no idle, one that fails to start holds nothing, and one
  // stopped while it checks the children it claimed holds them no longer, so each leaves them for
  // the next bridge that can hold them.
  const quiet = createClientBridge(context, { emit: () => Promise.resolve() }, { successorMs: 0 });
  cleanup.defer(() => quiet.close());
  await quiet.start(new EventLog().sink, { notices: false });
  await quiet.close();
  const unstartable = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { successorMs: 0 },
  );
  cleanup.defer(() => unstartable.close());
  await unstartable.stop();
  await assert.rejects(unstartable.start(new EventLog().sink), bridgeError(409));
  await unstartable.close();
  const childID = failingChild.data.id;
  const checking = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  cleanup.defer(() => {
    checked.resolve();
  });
  // The seed reads no session by ID, so this holds only the check of the child handed on.
  const racing = createClientBridge(
    {
      ...context,
      session: {
        ...context.session,
        async get(input, options) {
          if (input.sessionID === childID) {
            checking.resolve();
            await checked.promise;
          }
          return await context.session.get(input, options);
        },
      },
    },
    { emit: () => Promise.resolve() },
    { successorMs: 0 },
  );
  cleanup.defer(() => racing.close());
  const guard = AbortSignal.timeout(20_000);
  const beforeSeed = await racing.watchSubagents({ sessionID: failingParent }, guard);
  const racingStart = racing.start(new EventLog().sink);
  await raceAbort(guard, checking.promise);
  // Its seed lands, so only the check stands between startup and taking the child.
  const seeded = await racing.watchSubagents(
    { sessionID: failingParent, cursor: beforeSeed.cursor },
    guard,
  );
  assert.notEqual(seeded.cursor, beforeSeed.cursor, "the seed lands while the child is checked");
  // A bridge started since the hand-off and still running, as one for another workspace of the
  // directory would be, takes the child when the bridge that claimed it parks it again.
  const taken = Promise.withResolvers<void>();
  const bystander = createClientBridge(
    {
      ...context,
      session: {
        ...context.session,
        async get(input, options) {
          const found = await context.session.get(input, options);
          if (input.sessionID === childID) taken.resolve();
          return found;
        },
      },
    },
    { emit: () => Promise.resolve() },
  );
  cleanup.defer(() => bystander.close());
  await bystander.start(new EventLog().sink);
  await racing.stop();
  checked.resolve();
  await racingStart;
  await racing.close();
  assert.ok(
    !parkedChildren(context.location.directory).includes(childID),
    "a running bridge started since the hand-off takes it when it is parked again",
  );
  await raceAbort(guard, taken.promise);
  // The rest of the take-over settles without I/O once the child's session is read.
  await setImmediate();
  assert.ok(
    !parkedChildren(context.location.directory).includes(childID),
    "the running bridge holds the child it took",
  );
  await bystander.close();
  assert.ok(
    parkedChildren(context.location.directory).includes(childID),
    "a bridge hands on the child it took when it closes",
  );
  const claiming = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { successorMs: 0 },
  );
  cleanup.defer(() => claiming.close());
  await claiming.start(new EventLog().sink);
  assert.ok(!parkedChildren(context.location.directory).includes(failingChild.data.id));
  await claiming.close();
  const handedOff = await failing.input.client.session.list();
  assert.ok(handedOff.data, JSON.stringify(handedOff.error));

  const unstarted = createClientBridge(context, { emit: () => Promise.resolve() });
  await unstarted.close();
  await assert.rejects(unstarted.start(new EventLog().sink), bridgeError(409));
  return {
    stalledHandler: "passed",
    stalledSeed: "passed",
    stoppedDelivery: "passed",
    closedTransport: "passed",
    rejectedHalt: "passed",
    successor: await verifySuccessor(context),
    olderHandOff: await verifyOlderHandOff(context),
    unreadableHandOff: await verifyUnreadableHandOff(context),
  };
}

/**
 * A closed bridge waits for a reloaded one in its directory, gives up with 503 when none opens, and
 * stops waiting when its caller aborts. Only a session read made during a session's work does not
 * wait, for as long as the work lasts: an open bridge of another directory answers it for the
 * session's location. The loopback every bridge shares outlives the last of them by that window, so
 * a reloaded bridge shares the address and the closed runtime's session tools keep an answering
 * one; the last release stops it. The registry forgets a directory once its bridges close.
 */
async function verifySuccessor(context: Plugin.Context): Promise<"passed"> {
  const directory = Location.Info.fields.directory.make(
    `${context.location.directory}/omsago-successor-${crypto.randomUUID()}`,
  );
  const located: Plugin.Context = {
    ...context,
    location: new Location.Info({ directory, project: context.location.project }),
  };
  const toasts = { emit: () => Promise.resolve() };
  await using cleanup = new AsyncDisposableStack();
  await mkdir(directory);
  cleanup.defer(() => rm(directory, { recursive: true, force: true }));

  const late = createClientBridge(located, toasts, { successorMs: 10_000 });
  await late.close();
  await notFound(late.input.serverUrl);
  const lookup = nextLookup();
  // Discover agents in the loaded location. Looking them up in the synthetic transport directory
  // starts another native plugin instance there, defeating the no-successor checks below.
  const query = { directory: context.location.directory };
  const pending = late.input.client.app.agents({ query });
  await Promise.race([lookup, pending]);
  const reloaded = createClientBridge(located, toasts);
  cleanup.defer(() => reloaded.close());
  assert.equal(reloaded.input.serverUrl.href, late.input.serverUrl.href);
  const agents = await pending;
  assert.ok(agents.data, JSON.stringify(agents.error));
  // A registered route ignores the origin, which other versions' clients choose for themselves.
  const routes: unknown = Reflect.get(globalThis, routesKey);
  assert.ok(routes instanceof Map);
  const registered: unknown = routes.get(directory);
  assert.ok(registered instanceof Set && registered.size === 1);
  const route: unknown = [...registered][0];
  assert.ok(isRoute(route));
  const foreign = await route(
    new Request(`http://omsago-next.invalid/agent?${new URLSearchParams(query).toString()}`),
  );
  assert.equal(foreign.status, 200);
  await foreign.body?.cancel();
  const misdirected = await reloaded.input.client.app.agents({
    baseUrl: "http://omsago-next.invalid",
  });
  assert.equal(misdirected.response.status, 400);
  await reloaded.close();

  const unanswered = createClientBridge(located, toasts, { successorMs: 50 });
  await unanswered.close();
  await assert.rejects(unanswered.input.client.app.agents(), bridgeError(503));

  const waiting = createClientBridge(located, toasts, { successorMs: 60_000 });
  await waiting.close();
  const controller = new AbortController();
  const reason = new Error("fixture abort");
  const waited = nextLookup();
  const abandoned = waiting.input.client.app.agents({ signal: controller.signal });
  await Promise.race([waited, abandoned]);
  controller.abort(reason);
  await assert.rejects(abandoned, (error) => error === reason);

  // A session read made during a session's work does not wait for a bridge that is not coming. An
  // open bridge of another directory answers it for the session's location, by list or by id.
  const here = createClientBridge(context, toasts, { successorMs: 0 });
  cleanup.defer(() => here.close());
  const caller = await createSession(here, "a caller elsewhere");
  cleanup.defer(() => context.session.remove({ sessionID: caller }));
  const guard = AbortSignal.timeout(20_000);
  const gone = createClientBridge(located, toasts, { successorMs: 60_000 });
  await gone.close();
  const listed = await forSession(caller, () => gone.input.client.session.list({ signal: guard }));
  assert.ok(listed.data, JSON.stringify(listed.error));
  assert.ok(
    listed.data.some((session) => session.id === caller),
    `the caller's location lists ${caller}`,
  );
  const messages = await forSession(caller, () =>
    gone.input.client.session.messages({ path: { id: caller }, signal: guard }),
  );
  assert.ok(messages.data, JSON.stringify(messages.error));
  const todos = await forSession(caller, () =>
    gone.input.client.session.todo({ path: { id: caller }, signal: guard }),
  );
  assert.ok(todos.data, JSON.stringify(todos.error));
  const found = await forSession(caller, () =>
    gone.input.client.session.get({ path: { id: caller }, signal: guard }),
  );
  assert.equal(found.data?.id, caller, JSON.stringify(found.error));
  // The status map is one bridge's own, and only a session's work reads sessions this way.
  const quick = createClientBridge(located, toasts, { successorMs: 50 });
  await quick.close();
  await assert.rejects(
    forSession(caller, () => quick.input.client.session.status()),
    bridgeError(503),
  );
  await assert.rejects(
    forSession(caller, () => quick.input.client.app.agents()),
    bridgeError(503),
  );
  await assert.rejects(quick.input.client.session.list(), bridgeError(503));

  // The work behind a read can end while a closed bridge still waits. While it lasts, a bridge that
  // opens elsewhere on a later pass answers, with the client's directory replaced by its own. After
  // it, nothing asks for a session and that bridge must not answer. The registry is swapped for an
  // empty one, so that no bridge is open when the wait begins.
  const lapsing = createClientBridge(located, toasts, { successorMs: 60_000 });
  await lapsing.close();
  const elsewhere = `${directory}-elsewhere`;
  let answered: string[] = [];
  const fake = (request: Request): Promise<Response> => {
    answered.push(request.url);
    return Promise.resolve(Response.json([]));
  };
  const empty = new Map<unknown, unknown>();
  const ended = new AbortController();
  try {
    Reflect.set(globalThis, routesKey, empty);
    const during = nextLookup();
    const reading = await forSession(caller, async () => {
      const asking = lapsing.input.client.session.list({ signal: guard });
      await Promise.race([during, asking]);
      empty.set(elsewhere, new Set([fake]));
      return await asking;
    });
    assert.deepEqual(reading.data, []);
    assert.deepEqual(
      answered.map((url) => new URL(url).searchParams.get("directory")),
      [elsewhere],
    );

    empty.clear();
    answered = [];
    const began = nextLookup();
    const started = await forSession(caller, async () => {
      const asking = lapsing.input.client.session.list({ signal: ended.signal });
      await Promise.race([began, asking]);
      return { asking };
    });
    // The attribution ends at the next macrotask after the work settles.
    await setImmediate();
    empty.set(elsewhere, new Set([fake]));
    await Promise.race([nextLookup(), started.asking]);
    assert.deepEqual(answered, [], "a bridge that opened after the work ended answered its read");
    ended.abort(reason);
    await assert.rejects(started.asking, (error) => error === reason);
  } finally {
    ended.abort(reason);
    Reflect.set(globalThis, routesKey, routes);
  }

  const last = createClientBridge(located, toasts, { successorMs: 0 });
  await notFound(last.input.serverUrl);
  assert.equal(last.input.serverUrl.href, here.input.serverUrl.href);
  await last.close();
  // Bridges of other directories are open, so the one address still answers for the closed one.
  await notFound(last.input.serverUrl);
  assert.equal(routes.has(directory), false);

  // Out of the shared slot, a bridge that opens inside the window adopts the listener, and the last
  // release without a window stops it. Nothing else creates a bridge meanwhile.
  const shared: unknown = Reflect.get(globalThis, loopbackKey);
  Reflect.deleteProperty(globalThis, loopbackKey);
  try {
    const alone = createClientBridge(located, toasts, { successorMs: 60_000 });
    await alone.close();
    await notFound(alone.input.serverUrl);
    const adopting = createClientBridge(located, toasts, { successorMs: 0 });
    assert.equal(adopting.input.serverUrl.href, alone.input.serverUrl.href);
    await adopting.close();
    await assert.rejects(fetch(new URL("/session", adopting.input.serverUrl)));
    assert.equal(Reflect.get(globalThis, loopbackKey), undefined);
  } finally {
    if (shared !== undefined) Reflect.set(globalThis, loopbackKey, shared);
  }
  return "passed";
}

const shippedLaunch = z.object({
  taskID: z.string(),
  titles: z.array(z.string()),
  prompt: z.string(),
  order: z.number(),
  recorded: z.number(),
});
/** What a bridge that already shipped reads of a parked hand-off: it drops any other field. */
const shippedHandOff = z.object({
  expires: z.number(),
  handed: z.number().optional(),
  handOff: z.object({
    children: z.array(
      z.object({
        sessionID: z.string(),
        parentID: z.string(),
        created: z.number(),
        title: z.string().nullable(),
        tasks: z.array(z.string()),
        assigned: z.object({ launch: shippedLaunch, order: z.number() }).nullable(),
        started: z.boolean(),
        firstPrompt: z.string().nullable(),
        runningSince: z.number().nullable(),
        ranOnce: z.boolean(),
      }),
    ),
    launches: z.array(shippedLaunch.extend({ parentID: z.string() })),
    notices: z.array(
      z.object({ parentID: z.string(), owed: z.array(z.string()), until: z.number() }),
    ),
    checked: z.number().nullable(),
  }),
});

type Taking = { readonly bridge: Bridge; readonly log: EventLog };

/** Closes a bridge that adopted a child, which parks it, and finds the entry among the parked. */
async function parkChild(
  context: Plugin.Context,
  cleanup: AsyncDisposableStack,
): Promise<{
  readonly child: string;
  readonly entries: Set<unknown>;
  readonly entry: unknown;
  readonly forget: (entry: unknown) => void;
}> {
  const directory = context.location.directory;
  const parting = createClientBridge(context, { emit: () => Promise.resolve() });
  cleanup.defer(() => parting.close());
  const parent = await createSession(parting, "a parent whose child is parked");
  const created = await parting.input.client.session.create({
    body: { parentID: parent, title: "[quick] parked task (@explore subagent)" },
  });
  assert.ok(created.data, JSON.stringify(created.error));
  const child = created.data.id;
  await parting.close();
  const registry: unknown = Reflect.get(globalThis, handOffsKey);
  assert.ok(registry instanceof Map);
  const entries: unknown = registry.get(directory);
  assert.ok(entries instanceof Set);
  const entry: unknown = [...entries].find((parked: unknown) => {
    const found = parkedHandOff.safeParse(parked);
    return (
      found.success && found.data.handOff.children.some(({ sessionID }) => sessionID === child)
    );
  });
  assert.ok(entry !== undefined, "the closed bridge parked its child");
  // As a parker's timer does: drop the entry, and the directory once nothing is parked in it.
  const forget = (parked: unknown): void => {
    entries.delete(parked);
    if (entries.size === 0 && registry.get(directory) === entries) registry.delete(directory);
  };
  return { child, entries, entry, forget };
}

/** Starts the bridge that takes over what was parked, which holds a restored child's idle. */
async function takeOver(context: Plugin.Context, cleanup: AsyncDisposableStack): Promise<Taking> {
  const bridge = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { successorMs: 0, idleHold: { claimMs: 60_000, notifyMs: 60_000 } },
  );
  cleanup.defer(() => bridge.close());
  const log = new EventLog();
  await bridge.start(log.sink);
  return { bridge, log };
}

/** OmO sees a restored child's idle while the host's turn goes on. */
async function expectHeld(
  context: Plugin.Context,
  { bridge, log }: Taking,
  child: string,
): Promise<void> {
  const turn = log.mark();
  const queued = await bridge.input.client.session.promptAsync({
    path: { id: child },
    body: { parts: [{ type: ContentKind.Text, text: "CLIENT_PARKED" }] },
  });
  assert.equal(queued.response.status, 204);
  await log.until(idleOf(child), "the restored child's held idle", turn);
  assert.ok(
    isBusy(await context.session.get({ sessionID: child })),
    "the bridge that took the child over holds it",
  );
}

/**
 * A hand-off in the shape bridges that already shipped park, with no wait or admission, is claimed
 * and restored as before, and what this build parks reads the same to those bridges.
 */
async function verifyOlderHandOff(context: Plugin.Context): Promise<"passed"> {
  await using cleanup = new AsyncDisposableStack();
  const { child, entries, entry, forget } = await parkChild(context, cleanup);
  const older = shippedHandOff.parse(entry);
  entries.delete(entry);
  entries.add(older);
  cleanup.defer(() => {
    forget(older);
  });
  const taken = await takeOver(context, cleanup);
  assert.ok(!entries.has(older), "a hand-off in the older shape is claimed");
  await expectHeld(context, taken, child);
  return "passed";
}

/**
 * An entry no bridge here can read, as a newer bridge's or a damaged one, stays for the timer of
 * the bridge that parked it, and does not keep the readable hand-off beside it from being claimed.
 */
async function verifyUnreadableHandOff(context: Plugin.Context): Promise<"passed"> {
  await using cleanup = new AsyncDisposableStack();
  const { child, entries, entry: parked, forget } = await parkChild(context, cleanup);
  const unreadable: unknown[] = [
    { expires: Date.now() + 60_000, handOff: "from a newer bridge" },
    "not a hand-off",
  ];
  for (const entry of unreadable) {
    entries.add(entry);
    cleanup.defer(() => {
      forget(entry);
    });
  }
  const extra = { generation: 2 };
  const envelope = z.looseObject({ handOff: z.looseObject({}) }).parse(parked);
  entries.delete(parked);
  entries.add({ ...envelope, handOff: { ...envelope.handOff, extra } });
  const failedStart = new Error("fixture idle registration failed");
  const failing = createClientBridge(
    {
      ...context,
      session: { ...context.session, hook: () => Promise.reject(failedStart) },
    },
    { emit: () => Promise.resolve() },
    { successorMs: 0 },
  );
  cleanup.defer(() => failing.close());
  await assert.rejects(failing.start(new EventLog().sink), (error) => error === failedStart);
  const extended = z.object({ handOff: z.object({ extra: z.object({ generation: z.number() }) }) });
  assert.ok(
    [...entries].some((entry) => extended.safeParse(entry).data?.handOff.extra.generation === 2),
    "a failed start re-parks unrecognized hand-off data",
  );
  const taken = await takeOver(context, cleanup);
  assert.ok(
    unreadable.every((entry) => entries.has(entry)),
    "an unreadable entry is left in place",
  );
  await expectHeld(context, taken, child);
  return "passed";
}

/**
 * Deleting a session by a native event or the legacy route clears its per-session state, and a
 * stopped bridge reports no retry that no event will ever clear.
 */
export async function verifyLifecycle(
  context: Plugin.Context,
  bridge: Bridge,
  model: ClientModel,
): Promise<Readonly<Record<"deletedByEvent" | "deletedByRoute" | "retryAfterStop", "passed">>> {
  await using cleanup = new AsyncDisposableStack();

  const retries = new SessionRetries();
  const state = new ClientSessionState();
  const events = clientEvents(context, retries, new BackgroundWaits(), new IdleHolds(), state);
  cleanup.defer(() => events.stop());
  const log = new EventLog();
  await events.start(log.sink);
  const removed = await createSession(bridge, "deleted by event");
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionCreated && event.properties.info.id === removed,
    "the creation of a session deleted by event",
  );
  await remember(state, retries, removed);
  await context.session.remove({ sessionID: removed });
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionDeleted && event.properties.info.id === removed,
    "the deletion event",
  );
  assert.ok(forgotten(state, retries, removed), "a session.deleted event kept session state");

  const routeRetries = new SessionRetries();
  const routeState = new ClientSessionState();
  const routes = sessionRoutes(context, {
    state: routeState,
    retries: routeRetries,
    waits: new BackgroundWaits(),
    holds: new IdleHolds(),
    pendingHandOffs: () => [],
  });
  const routed = await createSession(bridge, "deleted by route");
  await remember(routeState, routeRetries, routed);
  const response = await routes(
    new Request(`http://omsago.invalid/session/${routed}`, { method: "DELETE" }),
    ["session", routed],
  );
  assert.equal(await response.json(), true);
  assert.ok(forgotten(routeState, routeRetries, routed), "DELETE /session/:id kept session state");
  const unlisted = createClientBridge(
    {
      ...context,
      session: {
        ...context.session,
        list: () => Promise.reject(new Error("fixture listing failure")),
      },
    },
    { emit: () => Promise.resolve() },
  );
  cleanup.defer(() => unlisted.close());
  // OmO reads a resolved status error as no running sessions, so only that route rejects.
  await assert.rejects(
    unlisted.input.client.session.status(),
    (error) => error instanceof SessionLookupUnavailable,
  );
  const listing = await unlisted.input.client.session.list();
  assert.equal(listing.response.status, 500);
  await unlisted.close();
  const deleted = await createSession(bridge, "deleted through the bridge");
  await bridge.sessionState.variant(deleted, () => Promise.resolve(emptyHistory(deleted)));
  assert.equal((await bridge.input.client.session.delete({ path: { id: deleted } })).data, true);
  assert.equal(bridge.sessionState.take(deleted), undefined);

  const stopping = createClientBridge(context, { emit: () => Promise.resolve() });
  cleanup.defer(() => stopping.close());
  const stoppingLog = new EventLog();
  await stopping.start(stoppingLog.sink);
  const stalled = await createSession(stopping, "retry after stop");
  model.stallRetries(stalled);
  const status = async () => (await stopping.input.client.session.status()).data?.[stalled];
  const scheduled = stoppingLog.mark();
  const queued = await stopping.input.client.session.promptAsync({
    path: { id: stalled },
    body: { parts: [{ type: ContentKind.Text, text: "CLIENT_STALLED_RETRY" }] },
  });
  assert.equal(queued.response.status, 204);
  await stoppingLog.until(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === stalled &&
      event.properties.status.type === SessionStatusKind.Retry,
    "a stalled provider retry",
    scheduled,
  );
  assert.equal((await status())?.type, SessionStatusKind.Retry);
  await stopping.stop();
  assert.deepEqual(await status(), { type: SessionStatusKind.Busy });
  assert.equal((await context.session.interrupt({ sessionID: stalled })).interrupted, true);
  await context.session.wait({ sessionID: stalled });
  assert.deepEqual(await status(), { type: SessionStatusKind.Idle });
  const idle = new SessionRetries();
  idle.set(stalled, pendingRetry);
  assert.deepEqual(idle.status(await context.session.get({ sessionID: stalled })), {
    type: SessionStatusKind.Idle,
  });
  await stopping.close();
  assert.equal(
    (await bridge.input.client.session.status()).data?.[stalled]?.type,
    SessionStatusKind.Idle,
  );
  return { deletedByEvent: "passed", deletedByRoute: "passed", retryAfterStop: "passed" };
}
