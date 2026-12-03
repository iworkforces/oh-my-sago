import assert from "node:assert/strict";
import type { SessionRetryScheduled } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { createClientBridge } from "../../../src/client/index.js";
import { isBusy } from "../../../src/client/sessions.js";
import {
  ContentKind,
  LegacyEventType,
  RecordType,
  SessionEventType,
  SessionStatusKind,
} from "../../../src/enums.js";
import { subagentsRpc } from "../../../src/subagents.js";
import { testModel } from "../scripted-provider.js";
import { EventLog, idleOf } from "./events.js";
import type { ClientModel } from "./model.js";
import { FlakyStream } from "./stability.js";

/** The native bus stays connected when the legacy bridge is cut out of the stream. */
async function nextRetry(
  context: Plugin.Context,
  iterator: AsyncIterator<SessionRetryScheduled>,
  sessionID: string,
) {
  for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
    const { data } = next.value;
    if (data.sessionID !== sessionID) continue;
    const records = await context.session.context({ sessionID });
    const assistant = records.findLast((record) => record.type === RecordType.Assistant);
    assert.ok(assistant?.retry);
    assert.deepEqual(assistant.retry, { attempt: data.attempt, at: data.at, error: data.error });
    return {
      type: SessionStatusKind.Retry,
      attempt: assistant.retry.attempt,
      next: assistant.retry.at,
      message: assistant.retry.error.message,
    };
  }
  return assert.fail(`Native retry observer closed before ${sessionID} scheduled a retry`);
}

export async function verifyRetryRecovery(
  context: Plugin.Context,
  model: ClientModel,
): Promise<"passed"> {
  await using cleanup = new AsyncDisposableStack();
  const stream = new FlakyStream(context);
  const toasts = { emit: () => Promise.resolve() };
  let listed: PromiseWithResolvers<void> | undefined;
  const bridge = createClientBridge(
    {
      ...context,
      event: { subscribe: stream.subscribe },
      session: {
        ...context.session,
        async list(input, options) {
          const page = await context.session.list(input, options);
          if (page.cursor.next === null || page.cursor.next === undefined) listed?.resolve();
          return page;
        },
      },
    },
    toasts,
  );
  cleanup.defer(bridge.close);
  const registration = await context.rpc.register(subagentsRpc, {
    list: async ({ sessionID }) => bridge.subagents(sessionID),
    watch: (input, { signal }) => bridge.watchSubagents(input, signal),
  });
  cleanup.defer(registration.dispose);
  const rpc = context.rpc(subagentsRpc);
  const log = new EventLog();
  const create = (title: string, parentID?: string) =>
    context.session.create({
      title,
      parentID,
      location: { directory: context.location.directory },
    });
  const parent = (await create("retry recovery parent")).id;
  const title = "retry recovery child";
  const child = (await create(title, parent)).id;
  const other = (await create("unrelated retry watch scope")).id;
  const root = (await create("seeded root retry")).id;
  model.stallRetries(root);
  // Give the bridge time to read each native retry while it is still pending.
  model.delayRetries(child, 2_500);
  await bridge.start(log.sink);
  const client = bridge.input.client;
  const prompt = async (id: string, text: string) => {
    const queued = await client.session.promptAsync({
      path: { id },
      body: { parts: [{ type: ContentKind.Text, text }] },
    });
    assert.equal(queued.response.status, 204);
  };
  const watch = (sessionID: string, cursor?: string) =>
    rpc.watch({ sessionID, cursor }, { signal: AbortSignal.timeout(10_000) });
  const statuses = (mark: number) =>
    log.since(mark, child).flatMap((event) => {
      if (event.type === LegacyEventType.SessionStatus) return [event.properties.status];
      assert.notEqual(event.type, LegacyEventType.SessionIdle, "retry recovery emitted an idle");
      return [];
    });
  const barrier = async (label: string) => {
    const mark = log.mark();
    await context.session.update({ sessionID: parent, title: label });
    await log.until(
      (event) =>
        event.type === LegacyEventType.SessionUpdated &&
        event.properties.info.id === parent &&
        event.properties.info.title === label,
      label,
      mark,
    );
  };
  const cut = () => {
    stream.down = true;
    stream.end();
    return stream.delivered.get(child);
  };
  const reconnect = async (delivered: number | undefined, label: string) => {
    assert.equal(stream.delivered.get(child), delivered, "the cut stream relayed gap events");
    listed = Promise.withResolvers<void>();
    stream.down = false;
    await stream.reopened();
    // Take the list first, so only the subsequent live event can announce this rename.
    await listed.promise;
    listed = undefined;
    await barrier(label);
  };
  const controller = new AbortController();
  const native = context.event.subscribe({
    types: [SessionEventType.RetryScheduled],
    signal: controller.signal,
  });
  const monitor = native[Symbol.asyncIterator]();
  cleanup.defer(async () => {
    controller.abort();
    await monitor.return?.();
  });
  const nativeRoot = nextRetry(context, monitor, root);
  await prompt(root, "CLIENT_STALLED_RETRY");
  const rootRetry = await nativeRoot;
  const otherSnapshot = await watch(other);
  const firstRequest = model.hold();
  await prompt(child, "CLIENT_RECONNECT_RETRY CLIENT_HOLD");
  await firstRequest.entered;
  await barrier("first provider call is still running");
  const running = await watch(parent);
  assert.deepEqual(running.rows, [{ id: child, title, status: "running", model: testModel }]);
  const busyAt = (await context.session.get({ sessionID: child })).time.busy;
  assert.ok(busyAt !== undefined);

  // Gap 1 misses the first retry schedule, not the execution start.
  const firstMark = log.mark();
  const firstGap = cut();
  const firstChanged = watch(parent, running.cursor);
  const nativeFirst = nextRetry(context, monitor, child);
  firstRequest.release();
  const first = await nativeFirst;
  await reconnect(firstGap, "first retry reconciled");
  const firstSnapshot = await firstChanged;
  const retryRow = ({ attempt, next }: typeof first) => ({
    id: child,
    title,
    status: "retrying",
    model: testModel,
    retry: { attempt, next },
  });
  assert.deepEqual(firstSnapshot.rows, [retryRow(first)]);
  assert.deepEqual(await rpc.list({ sessionID: parent }), firstSnapshot.rows);
  assert.deepEqual((await client.session.status()).data?.[child], first);
  assert.deepEqual(statuses(firstMark), [first]);

  const mark = log.mark();
  await reconnect(cut(), "unchanged retry reconciled");
  assert.deepEqual(await watch(parent), firstSnapshot);
  assert.deepEqual(statuses(mark), []);

  // A bridge started in the middle of these delays seeds both root and child silently.
  let failLiveContext = false;
  const seeded = createClientBridge(
    {
      ...context,
      session: {
        ...context.session,
        async context(input, options) {
          if (failLiveContext && input.sessionID === child) {
            failLiveContext = false;
            throw new Error("fixture live retry resumption context failure");
          }
          return await context.session.context(input, options);
        },
      },
    },
    toasts,
  );
  cleanup.defer(seeded.close);
  const seededLog = new EventLog();
  await seeded.start(seededLog.sink);
  assert.deepEqual(seededLog.since(0), []);
  const seededStatuses = (await seeded.input.client.session.status()).data;
  assert.deepEqual(seededStatuses?.[root], rootRetry);
  assert.deepEqual(seededStatuses?.[child], first);
  const seededSnapshot = await seeded.watchSubagents(
    { sessionID: parent, cursor: firstSnapshot.cursor },
    AbortSignal.timeout(10_000),
  );
  assert.notEqual(seededSnapshot.cursor, firstSnapshot.cursor);
  assert.deepEqual(seededSnapshot.rows, firstSnapshot.rows);

  // The first retry resumes and fails again during the gap. Only the retry details change.
  const secondMark = log.mark();
  const secondGap = cut();
  const secondChanged = watch(parent, firstSnapshot.cursor);
  const second = await nextRetry(context, monitor, child);
  await reconnect(secondGap, "detail-only retry reconciled");
  const secondSnapshot = await secondChanged;
  assert.notEqual(secondSnapshot.cursor, firstSnapshot.cursor);
  assert.ok(second.attempt > first.attempt && second.next > first.next);
  assert.deepEqual(secondSnapshot.rows, [retryRow(second)]);
  assert.deepEqual(await rpc.list({ sessionID: parent }), secondSnapshot.rows);
  assert.deepEqual((await client.session.status()).data?.[child], second);
  assert.deepEqual(statuses(secondMark), [second]);
  assert.deepEqual(await watch(other), otherSnapshot);
  await seededLog.until(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === child &&
      event.properties.status.type === SessionStatusKind.Retry &&
      event.properties.status.attempt === second.attempt,
    "the replacement bridge's second live retry",
  );

  // The opposite gap misses resumption. Keep the resumed provider open so the turn stays busy.
  const resumed = model.hold();
  const resumedMark = log.mark();
  const resumedGap = cut();
  const resumedChanged = watch(parent, secondSnapshot.cursor);
  const liveMark = seededLog.mark();
  failLiveContext = true;
  await resumed.entered;
  const resumedSession = await context.session.get({ sessionID: child });
  assert.ok(isBusy(resumedSession));
  assert.equal(resumedSession.time.busy, busyAt);
  const records = await context.session.context({ sessionID: child });
  const assistant = records.findLast((record) => record.type === RecordType.Assistant);
  assert.ok(assistant);
  assert.equal(assistant.retry, undefined);
  await reconnect(resumedGap, "resumed step reconciled");
  assert.deepEqual((await resumedChanged).rows, running.rows);
  assert.deepEqual(await rpc.list({ sessionID: parent }), running.rows);
  const busy = { type: SessionStatusKind.Busy };
  assert.deepEqual((await client.session.status()).data?.[child], busy);
  assert.deepEqual(statuses(resumedMark), [busy]);
  assert.deepEqual(await watch(other), otherSnapshot);
  await seededLog.until(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.sessionID === child &&
      event.properties.status.type === SessionStatusKind.Busy,
    "busy after the live resumption context failure",
    liveMark,
  );
  // The expiry announces that busy without reading, so only the message shows the recovery.
  await seededLog.until(
    (event) =>
      event.type === LegacyEventType.MessageUpdated && event.properties.info.id === assistant.id,
    "the resumed attempt's message after the live resumption context failure",
    liveMark,
  );
  assert.equal(failLiveContext, false);
  assert.deepEqual((await seeded.input.client.session.status()).data?.[child], busy);
  assert.deepEqual(seeded.subagents(parent), running.rows);
  await seeded.stop();
  assert.deepEqual((await seeded.input.client.session.status()).data?.[root], busy);
  assert.equal((await context.session.interrupt({ sessionID: child })).interrupted, true);
  await log.until(idleOf(child), "resumed child's interrupted idle", resumedMark);
  assert.deepEqual((await watch(parent)).rows, []);
  assert.equal((await context.session.interrupt({ sessionID: root })).interrupted, true);
  return "passed";
}
