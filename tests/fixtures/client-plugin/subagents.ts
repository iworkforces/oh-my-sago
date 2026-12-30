import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Model, type Plugin } from "@opencode/plugin";
import type {
  SessionHooks,
  SessionIdle,
  SessionIdleBackground,
} from "@opencode/plugin/promise/session";
import { Session } from "@opencode/schema/session";
import { clientEvents } from "../../../src/client/events.js";
import { createClientBridge } from "../../../src/client/index.js";
import {
  BackgroundWaits,
  currentRetry,
  IdleHolds,
  isBusy,
  SessionRetries,
} from "../../../src/client/sessions.js";
import { raceAbort } from "../../../src/client/signal.js";
import { ClientSessionState } from "../../../src/client/state.js";
import {
  ContentKind,
  ErrorName,
  LegacyEventType,
  NativeAction,
  PermissionEffect,
  ReasoningEffort,
  RecordType,
  SessionRequestKind,
  SessionStatusKind,
} from "../../../src/enums.js";
import { NativeSessionHook } from "../../../src/hooks.js";
import { subagentsRpc, type Subagent, type SubagentWatchSnapshot } from "../../../src/subagents.js";
import { testModel } from "../scripted-provider.js";
import { EventLog, idleOf } from "./events.js";
import { backgroundRelease, type ClientModel } from "./model.js";

const text = (value: string) => [{ type: ContentKind.Text, text: value }];
const notice =
  "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\nCLIENT_NOTICE\n</system-reminder>";

const isIdle = <Name extends keyof SessionHooks>(
  name: Name,
  input: SessionHooks[Name],
): input is SessionHooks[Name] & SessionIdle =>
  name === NativeSessionHook.Idle && "background" in input;

/**
 * A session's active descendants as the bridge lists them for the `omsago.subagents` RPC: a
 * child counts while its turn runs, retries or waits on work it owns, and never once it is idle,
 * parked for OmO's notice, or outside the session's subtree.
 */
export async function verifySubagents(
  context: Plugin.Context,
  model: ClientModel,
): Promise<"passed"> {
  await using cleanup = new AsyncDisposableStack();
  /**
   * The latest idle the bridge saw of each session: the work OpenCode listed, and a replay of that
   * idle listing other work. The scripted model starts only background shells, while OpenCode
   * also lists Code Mode, subagent and media work.
   */
  const idles = new Map<
    string,
    {
      readonly background: SessionIdle["background"];
      readonly replay: (background: SessionIdle["background"]) => Promise<void>;
    }
  >();
  const observed: Plugin.Context = {
    ...context,
    session: {
      ...context.session,
      hook: (name, callback, options) =>
        context.session.hook(
          name,
          (input) => {
            if (isIdle(name, input))
              idles.set(input.sessionID, {
                background: input.background,
                async replay(background) {
                  await callback({ ...input, background });
                },
              });
            return callback(input);
          },
          options,
        ),
    },
  };
  const bridge = createClientBridge(
    observed,
    { emit: () => Promise.resolve() },
    { idleHold: { claimMs: 60_000, notifyMs: 60_000 } },
  );
  cleanup.defer(bridge.close);
  const awaitingChange = Promise.withResolvers<void>();
  const callerAborted = Promise.withResolvers<
    { readonly snapshot: SubagentWatchSnapshot } | { readonly error: unknown }
  >();
  let waits = 0;
  // Each resolves when the handler next holds a watch for a change.
  const heldWatches: PromiseWithResolvers<void>[] = [];
  const registration = await context.rpc.register(subagentsRpc, {
    list: async ({ sessionID }) => bridge.subagents(sessionID),
    async watch(input, { signal }) {
      const response = bridge.watchSubagents(input, signal);
      if (input.cursor !== undefined) {
        if (++waits === 2) awaitingChange.resolve();
        for (const held of heldWatches.splice(0)) held.resolve();
      }
      try {
        const snapshot = await response;
        if (signal.aborted) callerAborted.resolve({ snapshot });
        return snapshot;
      } catch (error) {
        if (signal.aborted) callerAborted.resolve({ error });
        throw error;
      }
    },
  });
  cleanup.defer(async () => {
    await bridge.stop();
    await registration.dispose();
  });
  const rpc = context.rpc(subagentsRpc);
  const watch = (sessionID: string, cursor?: string, signal = AbortSignal.timeout(20_000)) =>
    rpc.watch({ sessionID, cursor }, { signal });
  const log = new EventLog();
  await bridge.start(log.sink);
  const client = bridge.input.client;
  const location = { directory: context.location.directory };
  const release = join(context.location.directory, backgroundRelease);
  cleanup.defer(() => rm(release, { force: true }));

  const created = new Map<string, number>();
  const create = async (title: string, parentID?: string): Promise<string> => {
    const { id, time } = await context.session.create({
      title,
      location,
      ...(parentID === undefined ? {} : { parentID }),
      permissions: [{ action: NativeAction.Shell, resource: "*", effect: PermissionEffect.Allow }],
    });
    created.set(id, time.created);
    return id;
  };
  const start = async (id: string, prompt: string): Promise<void> => {
    const queued = await client.session.promptAsync({
      path: { id },
      body: { parts: text(prompt) },
    });
    assert.equal(queued.response.status, 204);
  };
  /** Resolves once the bridge's event loop has applied everything published before the call. */
  let barriers = 0;
  const caughtUp = async (id: string): Promise<void> => {
    const mark = log.mark();
    await context.session.update({
      sessionID: id,
      metadata: { "omsago.fixture.subagents": String(barriers++) },
    });
    await log.until(
      (event) => event.type === LegacyEventType.SessionUpdated && event.properties.info.id === id,
      "the bridge to catch up",
      mark,
    );
  };

  // A child that never started is not active.
  const quiet = await create("subagents quiet parent");
  await create("never started", quiet);
  assert.deepEqual(bridge.subagents(quiet), []);
  const empty = await watch(quiet);
  assert.deepEqual(empty.rows, []);

  // Running descendants at every depth, oldest first, and none of another parent's.
  const parent = await create("subagents parent");
  const other = await create("subagents other parent");
  const first = await create("first running child", parent);
  const second = await create("second running child", parent);
  const stranger = await create("other parent's child", other);
  const grandchild = await create("grandchild", second);
  const greatGrandchild = await create("great-grandchild", grandchild);
  await caughtUp(second);
  const before = await watch(second);
  assert.deepEqual(before.rows, []);
  const isUnchanged = (snapshot: SubagentWatchSnapshot): boolean =>
    snapshot.cursor === before.cursor && snapshot.rows.length === 0;
  const caller = new AbortController();
  cleanup.defer(() => {
    caller.abort();
  });
  const canceled = watch(second, before.cursor, caller.signal).then(
    (snapshot) => ({ snapshot }),
    (error: unknown) => ({ error }),
  );
  const changed = watch(second, before.cursor);
  await raceAbort(AbortSignal.timeout(20_000), awaitingChange.promise);
  const resumed = Promise.withResolvers<void>();
  const resolveModel = Promise.withResolvers<void>();
  let firstTurn = true;
  cleanup.defer(
    (
      await context.session.hook(NativeSessionHook.ModelResolve, async (event) => {
        if (event.sessionID !== first || event.kind !== SessionRequestKind.Primary) return;
        if (firstTurn) {
          event.model = {
            id: event.model.id,
            providerID: event.model.providerID,
            variant: Model.VariantID.make(ReasoningEffort.High),
          };
        } else {
          resumed.resolve();
          await resolveModel.promise;
        }
      })
    ).dispose,
  );
  cleanup.defer(() => {
    resolveModel.resolve();
  });
  const holds = new Map<string, { release(): void }>();
  for (const id of [first, second, stranger, grandchild, greatGrandchild]) {
    const hold = model.hold();
    cleanup.defer(() => {
      hold.release();
    });
    holds.set(id, hold);
    await start(id, id === first ? "CLIENT_HOLD CLIENT_VARIANT subagent" : "CLIENT_HOLD subagent");
    await hold.entered;
    if (id === stranger) {
      await caughtUp(stranger);
      caller.abort();
      const result = await canceled;
      assert.ok("error" in result, "unrelated turns must not answer a matching cursor");
      const aborted = await raceAbort(AbortSignal.timeout(20_000), callerAborted.promise);
      assert.ok(
        "snapshot" in aborted && isUnchanged(aborted.snapshot),
        "an abort resolves the handler with the unchanged snapshot, not an error",
      );
    } else if (id === grandchild) {
      const current = await changed;
      assert.notEqual(current.cursor, before.cursor);
      assert.deepEqual(
        current.rows.map((row) => row.id),
        [grandchild],
      );
    }
  }
  await caughtUp(greatGrandchild);
  const running = (
    id: string,
    title: string,
    currentModel: Subagent["model"] = testModel,
  ): Subagent => ({ id, title, status: "running", model: currentModel });
  const descendants = [
    running(first, "first running child", { ...testModel, variant: "high" }),
    running(second, "second running child"),
    running(grandchild, "grandchild"),
    running(greatGrandchild, "great-grandchild"),
  ].sort((a, b) => {
    const aTime = created.get(a.id);
    const bTime = created.get(b.id);
    assert.ok(aTime !== undefined && bTime !== undefined);
    return aTime - bTime || (a.id < b.id ? -1 : 1);
  });
  const direct = descendants.filter(({ id }) => id === first || id === second);
  assert.equal(
    model.variants.at(-1)?.variant,
    "high",
    "the provider received the resolved variant",
  );
  assert.equal((await context.session.get({ sessionID: first })).model?.variant, undefined);
  assert.deepEqual(bridge.subagents(parent), descendants);
  assert.deepEqual(await rpc.list({ sessionID: parent }), descendants);
  const listed = await watch(parent);
  assert.deepEqual(listed.rows, descendants);
  assert.deepEqual(bridge.subagents(other), [running(stranger, "other parent's child")]);
  assert.deepEqual(bridge.subagents(first), []);
  assert.deepEqual(
    bridge.subagents(second),
    descendants.filter(({ id }) => id === grandchild || id === greatGrandchild),
  );
  assert.deepEqual(bridge.subagents(grandchild), [running(greatGrandchild, "great-grandchild")]);
  assert.deepEqual(bridge.subagents("missing"), []);

  const seeding: Plugin.Context = {
    ...context,
    session: {
      ...context.session,
      async context(input, options) {
        if (input.sessionID === stranger) throw new Error("fixture child context unavailable");
        if (input.sessionID === grandchild)
          throw Object.assign(new Error("fixture child disappeared during seed"), {
            name: ErrorName.SessionNotFound,
          });
        return await context.session.context(input, options);
      },
    },
  };
  const seeded = createClientBridge(seeding, { emit: () => Promise.resolve() });
  try {
    // Before its seed lands a bridge answers like a list, and holds that answer's cursor for the seed.
    const unseeded = await seeded.watchSubagents(
      { sessionID: parent },
      AbortSignal.timeout(20_000),
    );
    assert.deepEqual(unseeded.rows, [], "a watch before the seed answers like a list");
    const firstSeededRead = seeded.watchSubagents(
      { sessionID: parent, cursor: unseeded.cursor },
      AbortSignal.timeout(20_000),
    );
    await seeded.start(new EventLog().sink);
    const seededEmpty = await seeded.watchSubagents(
      { sessionID: quiet, cursor: empty.cursor },
      AbortSignal.timeout(20_000),
    );
    assert.notEqual(
      seededEmpty.cursor,
      empty.cursor,
      "identical rows on a replacement get a new cursor",
    );
    assert.deepEqual(seededEmpty.rows, []);
    const landed = await firstSeededRead;
    assert.notEqual(landed.cursor, unseeded.cursor, "the seed changes the cursor it was held on");
    assert.deepEqual(landed.rows, direct);
    assert.deepEqual(
      seeded.subagents(parent),
      direct,
      "seed reads current resolved models without inferring ancestry through a missing session",
    );
    assert.deepEqual(seeded.subagents(other), [
      { id: stranger, title: "other parent's child", status: "running" },
    ]);
    assert.deepEqual(seeded.subagents(second), [], "seed skips a child deleted after listing");
  } finally {
    await seeded.close();
  }

  // A seed that never lands leaves a watch answering like a list, parks none past the bound, and
  // changes the cursor a watch holds once it does.
  const listing = Promise.withResolvers<void>();
  cleanup.defer(() => {
    listing.resolve();
  });
  const stalled = clientEvents(
    {
      ...context,
      session: {
        ...context.session,
        async list(input, options) {
          await listing.promise;
          return await context.session.list(input, options);
        },
      },
    },
    new SessionRetries(),
    new BackgroundWaits(),
    new IdleHolds(),
    new ClientSessionState(),
    { startMs: 500, watchMs: 150 },
  );
  cleanup.defer(() => stalled.stop());
  try {
    await stalled.start(new EventLog().sink, false);
    const guard = AbortSignal.timeout(20_000);
    const early = await stalled.watchSubagents({ sessionID: parent }, guard);
    assert.deepEqual(early.rows, [], "a stalled seed answers like a list");
    assert.deepEqual(
      await stalled.watchSubagents({ sessionID: parent, cursor: early.cursor }, guard),
      early,
      "a stalled seed answers the unchanged snapshot at the bound",
    );
    assert.equal(guard.aborted, false, "the bound ended the wait, not the caller");
    listing.resolve();
    let landed = early;
    while (landed.cursor === early.cursor) {
      landed = await stalled.watchSubagents({ sessionID: parent, cursor: landed.cursor }, guard);
      assert.equal(guard.aborted, false, "the seed lands once its listing is released");
    }
    assert.deepEqual(
      landed.rows.map(({ id }) => id),
      descendants.map(({ id }) => id),
    );
  } finally {
    await stalled.stop();
  }

  // No watcher is required when a title changes; retrying after a lost reply can reuse its cursor.
  await context.session.update({ sessionID: greatGrandchild, title: "renamed great-grandchild" });
  await caughtUp(greatGrandchild);
  const renamed = await watch(parent, listed.cursor);
  assert.deepEqual(
    renamed.rows,
    descendants.map((row) =>
      row.id === greatGrandchild ? running(greatGrandchild, "renamed great-grandchild") : row,
    ),
  );
  assert.deepEqual(await watch(parent, listed.cursor), renamed);
  await context.session.update({ sessionID: greatGrandchild, title: "great-grandchild" });
  await caughtUp(greatGrandchild);
  const restored = await watch(parent, renamed.cursor);
  assert.deepEqual(restored.rows, descendants);
  assert.notEqual(restored.cursor, listed.cursor);

  // Finishing intermediate sessions does not hide their still-running descendant.
  const interim = log.mark();
  for (const id of [first, second, stranger, grandchild]) {
    const hold = holds.get(id);
    assert.ok(hold);
    hold.release();
    await log.until(idleOf(id), "a released child's idle", interim);
  }
  const deepest = [running(greatGrandchild, "great-grandchild")];
  assert.deepEqual(bridge.subagents(parent), deepest);
  assert.deepEqual(bridge.subagents(second), deepest);
  assert.deepEqual(bridge.subagents(other), []);
  const finished = log.mark();
  const last = await watch(grandchild);
  assert.deepEqual(last.rows, deepest);
  const deepestHold = holds.get(greatGrandchild);
  assert.ok(deepestHold);
  deepestHold.release();
  await log.until(idleOf(greatGrandchild), "the deepest child's idle", finished);
  assert.deepEqual((await watch(grandchild, last.cursor)).rows, []);
  // OpenCode can wake the ancestors to deliver completion notices. The deepest child stays done.
  assert.equal(
    bridge.subagents(parent).some(({ id }) => id === greatGrandchild),
    false,
  );
  assert.deepEqual(bridge.subagents(other), []);

  // The same child starts another turn with no overlay. Its previous high step is not current.
  firstTurn = false;
  const continuation = log.mark();
  const continued = model.hold();
  cleanup.defer(() => {
    continued.release();
  });
  await start(first, "CLIENT_HOLD a new default subagent turn");
  await resumed.promise;
  await caughtUp(first);
  assert.deepEqual(
    bridge.subagents(parent).find(({ id }) => id === first),
    {
      id: first,
      title: "first running child",
      status: "running",
    },
  );
  resolveModel.resolve();
  await continued.entered;
  await caughtUp(first);
  assert.deepEqual(
    bridge.subagents(parent).find(({ id }) => id === first),
    running(first, "first running child"),
  );
  continued.release();
  await log.until(idleOf(first), "the default turn's idle", continuation);

  // A provider retry pending shows as retrying until the turn is interrupted.
  const retryParent = await create("subagents retry parent");
  const retrying = await create("retrying child", retryParent);
  model.stallRetries(retrying);
  const retrial = log.mark();
  await start(retrying, "CLIENT_STALLED_RETRY");
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === retrying &&
      event.properties.status.type === SessionStatusKind.Retry,
    "a stalled provider retry",
    retrial,
  );
  const records = await context.session.context({ sessionID: retrying });
  const assistant = records.findLast((record) => record.type === RecordType.Assistant);
  assert.ok(assistant?.retry);
  const { attempt, at, error } = assistant.retry;
  assert.deepEqual((await client.session.status()).data?.[retrying], {
    type: SessionStatusKind.Retry,
    attempt,
    message: error.message,
    next: at,
  });
  const expected = [
    {
      id: retrying,
      title: "retrying child",
      status: "retrying",
      model: testModel,
      retry: { attempt, next: at },
    },
  ];
  assert.deepEqual(bridge.subagents(retryParent), expected);
  const beforeInterrupt = await watch(retryParent);
  assert.deepEqual(beforeInterrupt.rows, expected);
  assert.equal((await context.session.interrupt({ sessionID: retrying })).interrupted, true);
  await log.until(idleOf(retrying), "the interrupted retry's idle", retrial);
  assert.deepEqual((await watch(retryParent, beforeInterrupt.cursor)).rows, []);
  assert.deepEqual((await client.session.status()).data?.[retrying], {
    type: SessionStatusKind.Idle,
  });
  assert.deepEqual(bridge.subagents(retryParent), []);

  // A retried attempt that streams nothing is over once its retry's time has passed. OpenCode 2.4.4
  // announces an attempt only when its provider streams, so that time is the only signal.
  const silentParent = await create("subagents silent parent");
  const silent = await create("silent child", silentParent);
  model.delayRetries(silent, 2_500);
  const attempted = model.blocked();
  const dispatched = log.mark();
  await start(silent, "CLIENT_SILENT_RESUME CLIENT_CANCEL");
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === silent &&
      event.properties.status.type === SessionStatusKind.Retry,
    "a provider retry that streams nothing",
    dispatched,
  );
  const scheduled = log.mark();
  const silentRecords = await context.session.context({ sessionID: silent });
  const silentAssistant = silentRecords.findLast((record) => record.type === RecordType.Assistant);
  assert.ok(silentAssistant?.retry);
  const silentRetry = silentAssistant.retry;
  assert.deepEqual((await client.session.status()).data?.[silent], {
    type: SessionStatusKind.Retry,
    attempt: silentRetry.attempt,
    message: silentRetry.error.message,
    next: silentRetry.at,
  });
  const retryingRows = [
    {
      id: silent,
      title: "silent child",
      status: "retrying",
      model: testModel,
      retry: { attempt: silentRetry.attempt, next: silentRetry.at },
    },
  ];
  assert.deepEqual(bridge.subagents(silentParent), retryingRows);
  const retrySnapshot = await watch(silentParent);
  assert.deepEqual(retrySnapshot.rows, retryingRows);
  // Nothing streams from here on, so only the retry's time passing can make the child busy again.
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === silent &&
      event.properties.status.type === SessionStatusKind.Busy,
    "the retry's time to pass",
    scheduled,
  );
  await raceAbort(AbortSignal.timeout(10_000), attempted);
  assert.deepEqual((await client.session.status()).data?.[silent], {
    type: SessionStatusKind.Busy,
  });
  const silentRows = [running(silent, "silent child")];
  assert.deepEqual(bridge.subagents(silentParent), silentRows);
  assert.deepEqual((await watch(silentParent, retrySnapshot.cursor)).rows, silentRows);
  // A resync reads the record that still names the passed retry, and must not bring it back.
  assert.equal(
    currentRetry(
      await context.session.get({ sessionID: silent }),
      await context.session.context({ sessionID: silent }),
    ),
    undefined,
  );
  assert.equal((await context.session.interrupt({ sessionID: silent })).interrupted, true);
  await log.until(idleOf(silent), "the silent retry's interrupted idle", dispatched);
  assert.deepEqual(bridge.subagents(silentParent), []);

  // A child idle while its background shell runs waits, until the shell's notice runs it again. So
  // does its parent: OpenCode holds the report of a child that waits, and lists the child as the
  // parent's running subagent until then. A row names the kinds of work its session owns, in a fixed
  // order, and never a descendant's.
  const waitingParent = await create("subagents waiting parent");
  const waiting = await create("waiting child", waitingParent);
  const waitingGrandchild = await create("waiting grandchild", waiting);
  const own = Session.ID.make(waiting);
  const descendant = Session.ID.make(waitingGrandchild);
  const shell = (sessionID: Session.ID): SessionIdleBackground => ({
    kind: "shell",
    sessionID,
    shellID: "fixture-shell",
    command: "fixture",
  });
  const video = (sessionID: Session.ID): SessionIdleBackground => ({
    kind: "video",
    sessionID,
    path: "fixture.mp4",
  });
  const image = (sessionID: Session.ID): SessionIdleBackground => ({
    kind: "image",
    sessionID,
    path: "fixture.png",
    model: "fixture",
  });
  const subagentWork = (
    sessionID: Session.ID,
    childSessionID: Session.ID,
  ): SessionIdleBackground => ({
    kind: "subagent",
    sessionID,
    childSessionID,
    agent: "fixture",
    description: "fixture subagent",
  });
  /**
   * Replays the session's latest idle, so a replay follows a turn that ended as usual: OpenCode
   * runs no idle hook after an interruption, a failure or a move.
   */
  const replayIdle = async (
    sessionID: string,
    background: SessionIdle["background"],
  ): Promise<void> => {
    const idle = idles.get(sessionID);
    assert.ok(idle, "the bridge saw the session's idle");
    await idle.replay(background);
  };
  /** Like `caughtUp`, once the bridge has also published what it applied by then. */
  const published = async (id: string): Promise<void> => {
    await caughtUp(id);
    await caughtUp(id);
  };
  const waitingRow = (
    id: string,
    title: string,
    work: NonNullable<Subagent["work"]>,
  ): Subagent => ({ id, title, status: "waiting", work, model: testModel });
  const child = (work: NonNullable<Subagent["work"]>) => waitingRow(waiting, "waiting child", work);
  const grandchildShell = waitingRow(waitingGrandchild, "waiting grandchild", ["shell"]);
  const turn = async (id: string, prompt: string): Promise<void> => {
    const reply = await client.session.prompt({ path: { id }, body: { parts: text(prompt) } });
    assert.ok(reply.data, JSON.stringify(reply.error));
    await caughtUp(id);
    assert.ok(!isBusy(await context.session.get({ sessionID: id })));
  };
  await rm(release, { force: true });
  await turn(waitingGrandchild, "CLIENT_BACKGROUND");
  assert.deepEqual(bridge.subagents(waitingParent), [grandchildShell]);
  await turn(waiting, "subagent turn");
  assert.deepEqual(
    idles.get(waiting)?.background.map((work) => [work.kind, work.sessionID]),
    [
      ["shell", waitingGrandchild],
      ["subagent", waiting],
    ],
  );
  assert.deepEqual(bridge.subagents(waitingParent), [child(["subagent"]), grandchildShell]);
  assert.deepEqual(bridge.subagents(waiting), [grandchildShell]);
  await turn(waiting, "CLIENT_BACKGROUND");
  const both = [child(["shell", "subagent"]), grandchildShell];
  assert.deepEqual(bridge.subagents(waitingParent), both);
  assert.deepEqual(await rpc.list({ sessionID: waitingParent }), both);
  const listedBoth = await watch(waitingParent);
  assert.deepEqual(listedBoth.rows, both);

  // A fresh bridge saw no idle, so it names no wait, even for the cursor of the bridge before it.
  const fresh = createClientBridge(context, { emit: () => Promise.resolve() });
  try {
    await fresh.start(new EventLog().sink);
    const reread = await fresh.watchSubagents(
      { sessionID: waitingParent, cursor: listedBoth.cursor },
      AbortSignal.timeout(20_000),
    );
    assert.deepEqual(reread.rows, [], "a fresh bridge names no wait");
    assert.deepEqual(fresh.subagents(waitingParent), []);
  } finally {
    await fresh.close();
  }

  // A change of kinds alone publishes the row again.
  await replayIdle(waiting, [video(own), shell(descendant)]);
  await caughtUp(waiting);
  const switched = await watch(waitingParent, listedBoth.cursor);
  assert.deepEqual(switched.rows, [child(["video"]), grandchildShell]);
  assert.deepEqual(bridge.subagents(waitingParent), switched.rows);
  // A subagent belongs to the parent that owns it, not to the child it runs in.
  await replayIdle(waiting, [
    video(own),
    shell(descendant),
    subagentWork(own, descendant),
    shell(own),
    video(own),
  ]);
  await caughtUp(waiting);
  const mixed = [child(["shell", "subagent", "video"]), grandchildShell];
  const listedMixed = await watch(waitingParent, switched.cursor);
  assert.deepEqual(listedMixed.rows, mixed);
  assert.deepEqual(await rpc.list({ sessionID: waitingParent }), mixed);
  await replayIdle(waiting, [
    subagentWork(own, descendant),
    shell(own),
    image(descendant),
    shell(own),
    video(own),
  ]);
  await replayIdle(waitingGrandchild, [subagentWork(own, descendant), shell(descendant)]);
  await published(waiting);
  assert.deepEqual(await watch(waitingParent), listedMixed, "the same kinds are not a change");
  await replayIdle(waiting, [shell(own), shell(descendant)]);
  await caughtUp(waiting);
  assert.deepEqual((await watch(waitingParent, listedMixed.cursor)).rows, [
    child(["shell"]),
    grandchildShell,
  ]);

  const released = log.mark();
  await Bun.write(release, "");
  await log.until(idleOf(waiting), "the child's idle after its shell's notice", released);
  await log.until(idleOf(waitingGrandchild), "the grandchild's idle after its notice", released);
  assert.deepEqual(bridge.subagents(waitingParent), []);

  // A newer OpenCode can list a kind of work this release cannot name: the child still waits on
  // it and stays busy, as a plain Waiting row that keeps no kind named before.
  await replayIdle(waiting, [video(own)]);
  await published(waiting);
  const named = await watch(waitingParent);
  assert.deepEqual(named.rows, [child(["video"])]);
  const unnamed = idles.get(waiting);
  assert.ok(unnamed, "the bridge saw the child's idle");
  const audio: unknown = { kind: "audio", sessionID: own, path: "fixture.wav" };
  const replaying: unknown = Reflect.apply(unnamed.replay, undefined, [[audio]]);
  await Promise.resolve(replaying);
  await caughtUp(waiting);
  const plainWait: Subagent = {
    id: waiting,
    title: "waiting child",
    status: "waiting",
    model: testModel,
  };
  assert.deepEqual((await watch(waitingParent, named.cursor)).rows, [plainWait]);
  assert.deepEqual(await rpc.list({ sessionID: waitingParent }), [plainWait]);
  assert.equal((await client.session.status()).data?.[waiting]?.type, SessionStatusKind.Busy);

  // Interrupting a later turn drops the wait.
  const held = model.hold();
  cleanup.defer(() => {
    held.release();
  });
  const interrupting = log.mark();
  await start(waiting, "CLIENT_HOLD a turn to interrupt");
  await held.entered;
  assert.equal((await context.session.interrupt({ sessionID: waiting })).interrupted, true);
  await log.until(idleOf(waiting), "the interrupted turn's idle", interrupting);
  await published(waiting);
  assert.deepEqual(bridge.subagents(waitingParent), []);
  assert.deepEqual((await watch(waitingParent)).rows, []);
  assert.equal((await client.session.status()).data?.[waiting]?.type, SessionStatusKind.Idle);
  await turn(waiting, "subagent turn");
  assert.deepEqual(bridge.subagents(waitingParent), []);

  // Moving out of the location drops the wait, which does not come back with the child.
  await replayIdle(waiting, [video(own)]);
  await published(waiting);
  const leaving = await watch(waitingParent);
  assert.deepEqual(leaving.rows, [child(["video"])]);
  const elsewhere = `${context.location.directory}-elsewhere`;
  await mkdir(elsewhere, { recursive: true });
  await context.session.move({ sessionID: waiting, directory: elsewhere });
  assert.deepEqual((await watch(waitingParent, leaving.cursor)).rows, []);
  const returning = log.mark();
  await context.session.move({ sessionID: waiting, directory: context.location.directory });
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionUpdated && event.properties.info.id === waiting,
    "the child's return to the location",
    returning,
  );
  await published(waiting);
  assert.deepEqual(bridge.subagents(waitingParent), []);
  assert.deepEqual((await watch(waitingParent)).rows, []);
  assert.equal((await client.session.status()).data?.[waiting]?.type, SessionStatusKind.Idle);
  await turn(waiting, "subagent turn");

  // A failed turn drops the wait it started from, and a deleted session takes its wait along.
  await replayIdle(waiting, [video(own)]);
  assert.deepEqual(bridge.subagents(waitingParent), [child(["video"])]);
  const failure = log.mark();
  await start(waiting, "CLIENT_FAILURE");
  await log.until(idleOf(waiting), "the failed turn's idle", failure);
  assert.deepEqual(bridge.subagents(waitingParent), []);
  await replayIdle(waitingGrandchild, [image(descendant)]);
  await published(waitingGrandchild);
  const imaging = await watch(waitingParent);
  assert.deepEqual(imaging.rows, [waitingRow(waitingGrandchild, "waiting grandchild", ["image"])]);
  await context.session.remove({ sessionID: descendant });
  assert.deepEqual((await watch(waitingParent, imaging.cursor)).rows, []);
  assert.deepEqual(bridge.subagents(waitingParent), []);

  // A child OmO holds at its idle has finished its work, though OpenCode still reports it busy.
  const parkedParent = await create("subagents parked parent");
  const parked = (
    await client.session.create({ body: { parentID: parkedParent, title: "parked child" } })
  ).data;
  assert.ok(parked);
  const holding = log.mark();
  await start(parked.id, "CLIENT_IDLE_HOLD");
  await log.until(idleOf(parked.id), "a held child's idle", holding);
  assert.ok(isBusy(await context.session.get({ sessionID: parked.id })), "the child is held");
  assert.deepEqual(bridge.subagents(parkedParent), []);
  const parkedRows = await watch(parkedParent);
  assert.deepEqual(parkedRows.rows, []);
  assert.equal((await client.session.abort({ path: { id: parked.id } })).data, false);
  const notified = await client.session.promptAsync({
    path: { id: parkedParent },
    body: { noReply: true, parts: text(notice) },
  });
  assert.equal(notified.response.status, 204);
  await log.until(idleOf(parkedParent), "the parent's turn on a notice", holding);
  assert.deepEqual(bridge.subagents(parkedParent), []);
  assert.deepEqual(
    await watch(parkedParent),
    parkedRows,
    "releasing a parked child is not new work",
  );
  // Stopping the bridge answers the watches it holds with their snapshot, where the host's RPC
  // reports a rejected handler to its caller as an internal failure.
  const heldWatch = Promise.withResolvers<void>();
  heldWatches.push(heldWatch);
  const overRpc = watch(parkedParent, parkedRows.cursor);
  const inProcess = bridge.watchSubagents(
    { sessionID: parkedParent, cursor: parkedRows.cursor },
    new AbortController().signal,
  );
  await raceAbort(AbortSignal.timeout(20_000), heldWatch.promise);
  await bridge.stop();
  assert.deepEqual(await inProcess, parkedRows);
  assert.deepEqual(await overRpc, parkedRows);
  return "passed";
}
