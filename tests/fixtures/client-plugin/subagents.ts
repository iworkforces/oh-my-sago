import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Model, type Plugin } from "@opencode/plugin";
import { createClientBridge } from "../../../src/client/index.js";
import { isBusy } from "../../../src/client/sessions.js";
import {
  ContentKind,
  ErrorName,
  LegacyEventType,
  NativeAction,
  PermissionEffect,
  SessionStatusKind,
} from "../../../src/enums.js";
import type { Subagent } from "../../../src/subagents.js";
import { testModel } from "../scripted-provider.js";
import { EventLog, idleOf } from "./events.js";
import { backgroundRelease, type ClientModel } from "./model.js";

const text = (value: string) => [{ type: ContentKind.Text, text: value }];
const notice =
  "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\nCLIENT_NOTICE\n</system-reminder>";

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
  const bridge = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { idleHold: { claimMs: 60_000, notifyMs: 60_000 } },
  );
  cleanup.defer(bridge.close);
  const log = new EventLog();
  await bridge.start(log.sink);
  const client = bridge.input.client;
  const location = { directory: context.location.directory };
  const release = join(context.location.directory, backgroundRelease);
  cleanup.defer(() => rm(release, { force: true }));

  const create = async (title: string, parentID?: string): Promise<string> => {
    const { id } = await context.session.create({
      title,
      location,
      ...(parentID === undefined ? {} : { parentID }),
      permissions: [{ action: NativeAction.Shell, resource: "*", effect: PermissionEffect.Allow }],
    });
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

  // Running descendants at every depth, oldest first, and none of another parent's.
  const parent = await create("subagents parent");
  const other = await create("subagents other parent");
  const first = await create("first running child", parent);
  const second = await create("second running child", parent);
  const stranger = await create("other parent's child", other);
  const grandchild = await create("grandchild", second);
  const greatGrandchild = await create("great-grandchild", grandchild);
  const resumed = Promise.withResolvers<void>();
  const resolveModel = Promise.withResolvers<void>();
  let firstTurn = true;
  cleanup.defer(
    (
      await context.session.hook("experimental.model.resolve", async (event) => {
        if (event.sessionID !== first || event.kind !== "primary") return;
        if (firstTurn) {
          event.model = {
            id: event.model.id,
            providerID: event.model.providerID,
            variant: Model.VariantID.make("high"),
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
  ];
  assert.equal(
    model.variants.at(-1)?.variant,
    "high",
    "the provider received the resolved variant",
  );
  assert.equal((await context.session.get({ sessionID: first })).model?.variant, undefined);
  assert.deepEqual(bridge.subagents(parent), descendants);
  assert.deepEqual(bridge.subagents(other), [running(stranger, "other parent's child")]);
  assert.deepEqual(bridge.subagents(first), []);
  assert.deepEqual(bridge.subagents(second), descendants.slice(2));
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
    await seeded.start(new EventLog().sink);
    assert.deepEqual(
      seeded.subagents(parent),
      descendants.slice(0, 2),
      "seed reads current resolved models without inferring ancestry through a missing session",
    );
    assert.deepEqual(seeded.subagents(other), [
      { id: stranger, title: "other parent's child", status: "running" },
    ]);
    assert.deepEqual(seeded.subagents(second), [], "seed skips a child deleted after listing");
  } finally {
    await seeded.close();
  }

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
  const deepestHold = holds.get(greatGrandchild);
  assert.ok(deepestHold);
  deepestHold.release();
  await log.until(idleOf(greatGrandchild), "the deepest child's idle", finished);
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
  assert.deepEqual(bridge.subagents(retryParent), [
    { id: retrying, title: "retrying child", status: "retrying", model: testModel },
  ]);
  assert.equal((await context.session.interrupt({ sessionID: retrying })).interrupted, true);
  await log.until(idleOf(retrying), "the interrupted retry's idle", retrial);
  assert.deepEqual(bridge.subagents(retryParent), []);

  // A child idle while its background shell runs waits, until the shell's notice runs it again.
  const waitingParent = await create("subagents waiting parent");
  const waiting = await create("waiting child", waitingParent);
  await rm(release, { force: true });
  const waited = log.mark();
  const reply = await client.session.prompt({
    path: { id: waiting },
    body: { parts: text("CLIENT_BACKGROUND") },
  });
  assert.ok(reply.data, JSON.stringify(reply.error));
  await caughtUp(waiting);
  assert.ok(!isBusy(await context.session.get({ sessionID: waiting })));
  assert.deepEqual(bridge.subagents(waitingParent), [
    { id: waiting, title: "waiting child", status: "waiting", model: testModel },
  ]);
  await Bun.write(release, "");
  await log.until(idleOf(waiting), "the idle after the background shell's notice", waited);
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
  assert.equal((await client.session.abort({ path: { id: parked.id } })).data, false);
  const notified = await client.session.promptAsync({
    path: { id: parkedParent },
    body: { noReply: true, parts: text(notice) },
  });
  assert.equal(notified.response.status, 204);
  await log.until(idleOf(parkedParent), "the parent's turn on a notice", holding);
  assert.deepEqual(bridge.subagents(parkedParent), []);
  return "passed";
}
