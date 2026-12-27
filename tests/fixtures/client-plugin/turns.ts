import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { OpenCodeEvent } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import type { Rpc } from "@opencode/schema/rpc";
import type { LegacyEvent } from "../../../src/client/events.js";
import { type ClientBridgeOptions, createClientBridge } from "../../../src/client/index.js";
import { finishedTasks, taskTitles } from "../../../src/client/notices.js";
import { stoppedSince } from "../../../src/client/omo-files.js";
import { promptBody } from "../../../src/client/requests.js";
import { IdleHolds, isBusy } from "../../../src/client/sessions.js";
import { raceAbort } from "../../../src/client/signal.js";
import { ClientSessionState, clientMetadata } from "../../../src/client/state.js";
import { forSession } from "../../../src/client/toast-session.js";
import { omoClient } from "../../../src/omo-client.js";
import { markerMetadata } from "../../../src/session/markers.js";
import {
  CompactionStatus,
  ContentKind,
  ErrorName,
  LegacyEventType,
  MessageRole,
  NativeAction,
  OmoAgentName,
  PartKind,
  PermissionEffect,
  ReasoningEffort,
  RecordType,
  SessionEventType,
  SessionOutcome,
  SessionStatusKind,
  ToolStateStatus,
} from "../../../src/enums.js";
import { EventLog, compactionOf, idleOf } from "./events.js";
import { backgroundRelease, type ClientModel } from "./model.js";
import { contractWarnings } from "./warnings.js";

/** Notes a stop in a session's continuation marker, as OmO's stop guard does before it cancels. */
export function stopContinuation(directory: string, sessionID: string): void {
  const markers = join(directory, ".omo", "run-continuation");
  const updatedAt = new Date().toISOString();
  mkdirSync(markers, { recursive: true });
  writeFileSync(
    join(markers, `${sessionID}.json`),
    JSON.stringify({ sessionID, updatedAt, sources: { stop: { state: "stopped", updatedAt } } }),
  );
}

/**
 * A prompt the bridge refuses resolves with its error through the ordinary SDK and rejects through
 * the client OmO is handed, carrying that response's status and body. An admission and a completed
 * prompt succeed through both. Each success stores one turn and no refusal stores any.
 */
export async function verifyDispatch(
  context: Plugin.Context,
  bridge: ReturnType<typeof createClientBridge>,
): Promise<void> {
  const location = { directory: context.location.directory };
  const ordinary = bridge.input.client;
  type Client = typeof ordinary;
  const omo = omoClient(ordinary);
  const { id } = await context.session.create({ location, title: "client dispatch" });
  const path = { id };
  const text = (value: string) => [{ type: ContentKind.Text, text: value }];
  const selection = async () => {
    const { agent, model, permissions } = await context.session.get({ sessionID: id });
    return { agent, model, permissions };
  };
  const original = await selection();
  const otherAgent = (await context.agent.list({ location })).data.find(
    (agent) => agent.id !== original.agent,
  )?.id;
  assert.ok(otherAgent !== undefined, "the fixture host offers a second agent");
  const malformed = { parts: text("dispatch malformed"), fallbackModel: "fixture" };
  const unknownModel = {
    agent: otherAgent,
    model: { providerID: "omsago-test", modelID: "missing" },
    tools: { read: false },
    parts: text("dispatch unknown model"),
  };
  const refusals = [
    {
      send: (client: Client) => client.session.promptAsync({ path, body: malformed }),
      status: 400,
      message: promptBody.safeParse(malformed).error?.message,
    },
    {
      send: (client: Client) => client.session.promptAsync({ path, body: unknownModel }),
      status: 404,
      message: "Unknown model omsago-test/missing",
    },
    {
      send: (client: Client) => client.session.prompt({ path, body: unknownModel }),
      status: 404,
      message: "Unknown model omsago-test/missing",
    },
  ];
  for (const { send, status, message } of refusals) {
    // The ordinary SDK answers a refusal with its error, which the rejection carries whole.
    const resolved = await send(ordinary);
    assert.equal(resolved.response.status, status, JSON.stringify(resolved.error));
    const rejected = await send(omo).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    assert.ok(rejected instanceof Error, "the OmO-facing client rejects a refused prompt");
    assert.equal(rejected.message, message);
    assert.deepEqual(rejected.cause, { body: resolved.error, status });
  }
  assert.deepEqual(await selection(), original, "a refusal leaves the session's selection");

  for (const [name, client] of [
    ["ordinary", ordinary],
    ["omo", omo],
  ] as const) {
    const admitted = await client.session.promptAsync({
      path,
      body: { parts: text(`dispatch admitted ${name}`) },
    });
    assert.equal(admitted.response.status, 204, JSON.stringify(admitted.error));
    assert.equal(admitted.error, undefined);
    await context.session.wait({ sessionID: id });
    const reply = await client.session.prompt({
      path,
      body: { parts: text(`dispatch completed ${name}`) },
    });
    assert.ok(reply.data, JSON.stringify(reply.error));
    const history = await ordinary.session.messages({ path });
    assert.deepEqual(
      reply.data,
      history.data?.findLast((message) => message.info.role === MessageRole.Assistant),
      `the ${name} reply differs from the last assistant message`,
    );
  }
  const accepted = [
    "dispatch admitted ordinary",
    "dispatch completed ordinary",
    "dispatch admitted omo",
    "dispatch completed omo",
  ];
  const stored = (await context.session.context({ sessionID: id })).flatMap((record) =>
    record.type === RecordType.User
      ? [accepted.find((marker) => record.text.includes(marker))]
      : [],
  );
  assert.deepEqual(stored, accepted, "each admitted or completed prompt is stored once");
}

type Scenario =
  | "turns"
  | "errors"
  | "cancellation"
  | "promptAbort"
  | "events"
  | "compaction"
  | "compactionCorrelation"
  | "compactionEvents"
  | "retry"
  | "variants"
  | "queuedOverrides"
  | "overridesAfterFailure"
  | "storedOverrides"
  | "rejectedSwitch"
  | "backgroundWait"
  | "idleHold"
  | "idleHoldContinue"
  | "idleHoldExpiry"
  | "idleHoldGoal"
  | "idleHoldUnmanaged"
  | "idleHoldYoung"
  | "idleHoldGoalless"
  | "parentNotice"
  | "repeatedNotice"
  | "noticeWake"
  | "siblingNotice"
  | "taskNotice"
  | "noticeMemory"
  | "noticeWait"
  | "noticePace"
  | "queuedTask"
  | "retiredLink"
  | "reloadedChild"
  | "reloadedWait"
  | "lapsedWait"
  | "reloadedNotice"
  | "agentResult"
  | "agentHandOff"
  | "retryNotice"
  | "contractDrift"
  | "poisonedHistory";

/**
 * Relays a subscription, slipping in a `session.compaction.ended` that no compaction of ours
 * started, just ahead of the session's first compaction event.
 */
async function* withForeignEnd<Event extends OpenCodeEvent>(
  events: AsyncIterable<Event>,
  types: ReadonlyArray<string> | undefined,
  sessionID: string,
  injected: () => void,
): AsyncGenerator<Event, void> {
  const selected = (event: OpenCodeEvent): event is Event =>
    types === undefined || types.includes(event.type);
  let pending = true;
  for await (const event of events) {
    const native: OpenCodeEvent = event;
    if (
      pending &&
      (native.type === SessionEventType.CompactionStarted ||
        native.type === SessionEventType.CompactionFailed) &&
      native.data.sessionID === sessionID
    ) {
      pending = false;
      const foreign = {
        id: native.id,
        created: native.created,
        durable: native.durable,
        type: SessionEventType.CompactionEnded,
        data: { sessionID: native.data.sessionID, reason: native.data.reason, text: "foreign" },
      } satisfies OpenCodeEvent;
      if (selected(foreign)) {
        injected();
        yield foreign;
      }
    }
    yield event;
  }
}

const compactionTypes: ReadonlySet<string> = new Set([
  LegacyEventType.SessionCompactionStarted,
  LegacyEventType.SessionCompactionFailed,
  LegacyEventType.SessionCompacted,
]);

export function settledOrder(events: readonly LegacyEvent[]): string[] {
  const types = events.map((event) =>
    event.type === LegacyEventType.SessionStatus
      ? `${event.type}:${event.properties.status.type}`
      : event.type,
  );
  const idle = types.lastIndexOf(LegacyEventType.SessionIdle);
  const status = types.lastIndexOf(`${LegacyEventType.SessionStatus}:${SessionStatusKind.Idle}`);
  assert.ok(status >= 0 && status < idle, JSON.stringify(types));
  const updates: string[] = [LegacyEventType.MessageUpdated, LegacyEventType.MessagePartUpdated];
  assert.ok(
    types.slice(idle + 1).every((type) => !updates.includes(type)),
    `message updates followed session.idle: ${JSON.stringify(types)}`,
  );
  return types;
}

type Opened = { readonly bridge: ReturnType<typeof createClientBridge>; readonly log: EventLog };

/**
 * A reload hands on more than the closed bridge's children. A session waiting on its own shell
 * stays busy to OmO, which would read its idle as the end of a task, until the host's next idle,
 * and the bridge reports that idle once. A wait the host's next idle ended while no bridge
 * listened is dropped. A notice OmO sends again once a turn answered it starts no second turn.
 * `main` is the fixture bridge's log, which keeps listening through the reload.
 */
async function verifyReloadedState(context: Plugin.Context, main: EventLog): Promise<void> {
  await using cleanup = new AsyncDisposableStack();
  const text = (value: string) => [{ type: ContentKind.Text, text: value }];
  const release = join(context.location.directory, backgroundRelease);
  // Each shell ends once this file exists, also when a probe fails before it writes it.
  cleanup.defer(async () => {
    await Bun.write(release, "");
  });
  const create = (options?: ClientBridgeOptions): Opened => {
    const bridge = createClientBridge(context, { emit: () => Promise.resolve() }, options);
    cleanup.defer(() => bridge.close());
    return { bridge, log: new EventLog() };
  };
  const open = async (options?: ClientBridgeOptions): Promise<Opened> => {
    const opened = create(options);
    await opened.bridge.start(opened.log.sink);
    return opened;
  };
  let barriers = 0;
  /** Settles once the bridge's event loop has applied everything published before the call. */
  const caughtUp = async (by: Opened, sessionID: string): Promise<void> => {
    const mark = by.log.mark();
    await context.session.update({
      sessionID,
      metadata: { "omsago.fixture.reload": String(barriers++) },
    });
    await by.log.until(
      (event) =>
        event.type === LegacyEventType.SessionUpdated && event.properties.info.id === sessionID,
      "the bridge to catch up",
      mark,
    );
  };
  const statusOf = async (by: Opened, sessionID: string) =>
    (await by.bridge.input.client.session.status()).data?.[sessionID]?.type;
  const idles = (by: Opened, sessionID: string) =>
    by.log.since(0, sessionID).filter((event) => event.type === LegacyEventType.SessionIdle).length;
  /** A new session whose execution ended, as far as the host goes, with its shell still running. */
  const waiting = async (by: Opened, title: string): Promise<string> => {
    await rm(release, { force: true });
    const { id } = await context.session.create({
      title,
      location: { directory: context.location.directory },
      permissions: [{ action: NativeAction.Shell, resource: "*", effect: PermissionEffect.Allow }],
    });
    const reply = await by.bridge.input.client.session.prompt({
      path: { id },
      body: { parts: text("CLIENT_BACKGROUND") },
    });
    assert.ok(reply.data, JSON.stringify(reply.error));
    // The bridge has the host's idle, which came with the shell listed, before the reload begins.
    await caughtUp(by, id);
    assert.ok(!isBusy(await context.session.get({ sessionID: id })), "the host's execution ended");
    assert.equal(await statusOf(by, id), SessionStatusKind.Busy);
    assert.equal(idles(by, id), 0);
    return id;
  };

  const leaving = await open();
  const reloadedWait = await waiting(leaving, "client reloaded wait");
  await leaving.bridge.close();
  const arriving = create({ successorMs: 0 });
  assert.equal(
    await statusOf(leaving, reloadedWait),
    SessionStatusKind.Busy,
    "the closed client's status request still sees the wait while its successor sets up",
  );
  await arriving.bridge.start(arriving.log.sink);
  assert.equal(
    await statusOf(arriving, reloadedWait),
    SessionStatusKind.Busy,
    "busy after the reload",
  );
  assert.equal(idles(arriving, reloadedWait), 0, "idle after the reload");
  const ended = arriving.log.mark();
  await Bun.write(release, "");
  await arriving.log.until(idleOf(reloadedWait), "the idle after the shell's notice", ended);
  assert.equal(idles(arriving, reloadedWait), 1);
  assert.equal(await statusOf(arriving, reloadedWait), SessionStatusKind.Idle);

  const lapsing = await open();
  const lapsed = await waiting(lapsing, "client lapsed wait");
  await lapsing.bridge.close();
  const lapse = main.mark();
  await Bun.write(release, "");
  await main.until(idleOf(lapsed), "the idle between the two bridges", lapse);
  const resuming = await open({ successorMs: 0 });
  assert.equal(
    await statusOf(resuming, lapsed),
    SessionStatusKind.Idle,
    "a wait the host's idle ended is not restored",
  );

  const notice =
    "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\nCLIENT_RELOADED_NOTICE\n</system-reminder>";
  const noticing = await open();
  const created = await noticing.bridge.input.client.session.create({
    body: { title: "client reloaded notice" },
  });
  assert.ok(created.data, JSON.stringify(created.error));
  const parentID = created.data.id;
  const sendNotice = async (by: Opened, noReply: boolean): Promise<void> => {
    const sent = await by.bridge.input.client.session.promptAsync({
      path: { id: parentID },
      body: { noReply, parts: text(notice) },
    });
    assert.equal(sent.response.status, 204);
  };
  const woken = noticing.log.mark();
  await sendNotice(noticing, true);
  await noticing.log.until(idleOf(parentID), "the parent's turn on the notice", woken);
  const admission = noticing.bridge.sessionState.noticeID(parentID, notice);
  assert.ok(admission !== undefined, "the notice was admitted");
  await noticing.bridge.close();
  const reopened = create({ successorMs: 0 });
  // The closed client can reach the successor as soon as its route registers, before start().
  await sendNotice(noticing, false);
  await reopened.bridge.start(reopened.log.sink);
  assert.equal(reopened.bridge.sessionState.noticeID(parentID, notice), admission);
  await sendNotice(reopened, false);
  // A prompt of its own ends after the turn the notice would have started.
  const own = await reopened.bridge.input.client.session.prompt({
    path: { id: parentID },
    body: { parts: text("CLIENT_OTHER") },
  });
  assert.ok(own.data, JSON.stringify(own.error));
  const records = await context.session.context({ sessionID: parentID });
  assert.equal(
    records.filter(
      (record) => record.type === RecordType.User && record.text.includes("CLIENT_RELOADED_NOTICE"),
    ).length,
    1,
  );
  assert.equal(
    records.filter((record) => record.type === RecordType.Assistant && record.content.length > 0)
      .length,
    2,
  );
}

/**
 * OmO archives a fast task, so a launch its registry no longer holds is normal. A registry OmO no
 * longer keeps where this build reads it is drift, said once however many launches follow.
 */
function verifyRegistryLayout(
  bridge: ReturnType<typeof createClientBridge>,
  parentID: string,
): void {
  const registryKey = "__omoBackgroundTaskRegistry";
  const launch = (taskID: string) => {
    bridge.observer.toolMetadata(parentID, {
      backgroundTaskId: taskID,
      agent: OmoAgentName.Explore,
      category: "quick",
      description: "registry layout task",
      prompt: "CLIENT_IDLE_HOLD",
    });
  };
  const known = contractWarnings.length;
  Reflect.set(globalThis, registryKey, { activeTasks: new Map() });
  try {
    launch("bg_0000f001");
  } finally {
    Reflect.deleteProperty(globalThis, registryKey);
  }
  assert.equal(contractWarnings.length, known, "an archived task is not drift");
  launch("bg_0000f002");
  launch("bg_0000f003");
  assert.deepEqual(contractWarnings.slice(known), [
    [
      "omsago: OmO's background task registry layout does not match what this build expects",
      { contract: "background task registry layout", anchor: registryKey },
    ],
  ]);
}

export async function verifyTurns(
  context: Plugin.Context,
  bridge: ReturnType<typeof createClientBridge>,
  model: ClientModel,
): Promise<Readonly<Record<Scenario, "passed">>> {
  const client = bridge.input.client;
  const probes = new Map<string, unknown>();
  const rejectErrorsOf = new Set<string>();
  const log = new EventLog(async (event) => {
    if (
      event.type === LegacyEventType.SessionError &&
      rejectErrorsOf.has(event.properties.sessionID ?? "")
    )
      throw new Error("fixture event handler failure");
    if (
      event.type === LegacyEventType.SessionStatus &&
      event.properties.status.type === SessionStatusKind.Retry
    )
      probes.set(
        event.properties.sessionID,
        (await client.session.status()).data?.[event.properties.sessionID],
      );
  });
  await bridge.start(log.sink);
  const create = async () => {
    const response = await client.session.create({ body: { title: "client turn" } });
    assert.ok(response.data, JSON.stringify(response.error));
    return response.data;
  };
  const success = await create();
  const prompt = {
    parts: [{ type: ContentKind.Text, text: "CLIENT_READ" }],
    system: "fixture-system",
    maxOutputTokens: 99,
  };
  const toolLoop = log.mark();
  const reply = await client.session.prompt({ path: { id: success.id }, body: prompt });
  assert.ok(reply.data, JSON.stringify(reply.error));
  await log.until(idleOf(success.id), "idle after a tool loop", toolLoop);
  assert.ok(
    reply.data.parts.some(
      (part) => part.type === PartKind.Text && part.text === "client boundary reply",
    ),
    JSON.stringify(reply.data),
  );
  const history = await client.session.messages({ path: { id: success.id } });
  assert.ok(history.data, JSON.stringify(history.error));
  const [admittedUser, ...afterAdmission] = history.data;
  assert.equal(admittedUser?.info.role, MessageRole.User);
  const lastAssistant = afterAdmission.findLast(
    (message) => message.info.role === MessageRole.Assistant,
  );
  assert.deepEqual(
    reply.data,
    lastAssistant,
    "sync reply differs from the last assistant after admission",
  );
  const toolStep = afterAdmission.find((message) =>
    message.parts.some((part) => part.type === PartKind.Tool),
  );
  assert.ok(toolStep);
  const read = toolStep.parts.find((part) => part.type === PartKind.Tool);
  assert.equal(read?.type, PartKind.Tool);
  assert.equal(read.tool, "read");
  assert.equal(read.state.status, ToolStateStatus.Completed, JSON.stringify(read));
  assert.equal(read.state.input["filePath"], "client.txt");
  assert.ok(read.state.output.includes("client fixture content"));
  const [toolTail, toolByID] = await Promise.all([
    client.session.messages({ path: { id: success.id }, query: { limit: 2 } }),
    client.session.message({ path: { id: success.id, messageID: toolStep.info.id } }),
  ]);
  assert.deepEqual(
    toolTail.data,
    [toolStep, lastAssistant],
    "tool-loop tail differs from full history",
  );
  assert.deepEqual(toolByID.data, toolStep, "tool-step lookup differs from full history");

  const compaction = log.mark();
  const compacted = await client.session.summarize({
    path: { id: success.id },
    body: { providerID: "omsago-test", modelID: "scripted" },
  });
  assert.equal(compacted.data, true, JSON.stringify(compacted.error));
  await log.until(
    (event) =>
      event.type === LegacyEventType.SessionCompacted && event.properties.sessionID === success.id,
    "session.compacted",
    compaction,
  );
  await log.until(idleOf(success.id), "idle after compaction", compaction);
  const lifecycle: string[] = [
    LegacyEventType.SessionStatus,
    LegacyEventType.SessionCompacted,
    LegacyEventType.SessionIdle,
  ];
  assert.deepEqual(
    settledOrder(log.since(compaction, success.id)).filter((type) =>
      lifecycle.some((prefix) => type.startsWith(prefix)),
    ),
    [
      `${LegacyEventType.SessionStatus}:${SessionStatusKind.Busy}`,
      LegacyEventType.SessionCompacted,
      `${LegacyEventType.SessionStatus}:${SessionStatusKind.Idle}`,
      LegacyEventType.SessionIdle,
    ],
  );
  assert.deepEqual(
    log
      .since(compaction, success.id)
      .map((event) => event.type)
      .filter((type) => compactionTypes.has(type)),
    [LegacyEventType.SessionCompactionStarted, LegacyEventType.SessionCompacted],
  );
  const compactedHistory = await context.session.context({ sessionID: success.id });
  assert.ok(
    compactedHistory.some(
      (record) =>
        record.type === RecordType.Compaction &&
        record.status === CompactionStatus.Completed &&
        record.summary.includes("fixture summary"),
    ),
  );
  const invalid = await create();
  const invalidPrompt = {
    ...prompt,
    parts: [{ type: ContentKind.Text, text: "CLIENT_READ CLIENT_COMPACTION_FAILURE" }],
  };
  assert.ok((await client.session.prompt({ path: { id: invalid.id }, body: invalidPrompt })).data);
  const declined = log.mark();
  const rejected = await client.session.summarize({
    path: { id: invalid.id },
    body: { providerID: "omsago-test", modelID: "scripted" },
  });
  assert.equal(rejected.response.status, 500);
  assert.match(JSON.stringify(rejected.error), /summary did not match the required template/);
  await log.until(
    compactionOf(LegacyEventType.SessionCompactionFailed, invalid.id),
    "session.compaction.failed",
    declined,
  );
  assert.deepEqual(
    log.since(declined, invalid.id).filter((event) => compactionTypes.has(event.type)),
    [
      { type: LegacyEventType.SessionCompactionStarted, properties: { sessionID: invalid.id } },
      { type: LegacyEventType.SessionCompactionFailed, properties: { sessionID: invalid.id } },
    ],
  );

  const raced = await create();
  assert.ok((await client.session.prompt({ path: { id: raced.id }, body: invalidPrompt })).data);
  let foreignEnds = 0;
  const racing = createClientBridge(
    {
      ...context,
      event: {
        subscribe: (options) =>
          withForeignEnd(context.event.subscribe(options), options?.types, raced.id, () => {
            foreignEnds++;
          }),
      },
    },
    { emit: () => Promise.resolve() },
  );
  try {
    const correlated = await racing.input.client.session.summarize({
      path: { id: raced.id },
      body: { providerID: "omsago-test", modelID: "scripted" },
    });
    assert.equal(correlated.response.status, 500, JSON.stringify(correlated.data));
    assert.match(JSON.stringify(correlated.error), /summary did not match the required template/);
    assert.equal(foreignEnds, 1);
  } finally {
    await racing.close();
  }

  const failed = await create();
  rejectErrorsOf.add(failed.id);
  const failure = log.mark();
  const failedReply = await client.session.prompt({
    path: { id: failed.id },
    body: { parts: [{ type: ContentKind.Text, text: "CLIENT_FAILURE" }] },
  });
  await log.until(idleOf(failed.id), "idle after a failed turn", failure);
  const errors = await client.session.messages({ path: { id: failed.id } });
  assert.ok(errors.data, JSON.stringify(errors.error));
  const [failedUser, ...afterFailedAdmission] = errors.data;
  assert.equal(failedUser?.info.role, MessageRole.User);
  const failedAssistant = afterFailedAdmission.findLast(
    (message) => message.info.role === MessageRole.Assistant,
  );
  assert.ok(failedAssistant?.info.role === MessageRole.Assistant);
  const failureMessage = failedAssistant.info.error?.data["message"];
  assert.ok(
    typeof failureMessage === "string" && failureMessage.includes("scripted model failure"),
  );
  assert.deepEqual(
    failedReply.data,
    failedAssistant,
    "failed sync reply differs from full history",
  );
  const failedOrder = settledOrder(log.since(failure, failed.id));
  assert.ok(
    failedOrder.indexOf(LegacyEventType.SessionError) <
      failedOrder.lastIndexOf(LegacyEventType.SessionIdle),
  );

  const cancelled = await create();
  const interruption = log.mark();
  const started = model.blocked();
  const queued = await client.session.promptAsync({
    path: { id: cancelled.id },
    body: { parts: [{ type: ContentKind.Text, text: "CLIENT_CANCEL" }] },
  });
  assert.equal(queued.response.status, 204);
  await started;
  assert.equal((await client.session.abort({ path: { id: cancelled.id } })).data, true);
  await context.session.wait({ sessionID: cancelled.id });
  assert.equal(
    (await context.session.get({ sessionID: cancelled.id })).outcome,
    SessionOutcome.Interrupted,
  );
  const interrupted = await client.session.messages({ path: { id: cancelled.id } });
  const interruptedReply = interrupted.data?.findLast(
    (message) => message.info.role === MessageRole.Assistant,
  );
  assert.ok(
    interruptedReply?.info.role === MessageRole.Assistant,
    JSON.stringify(interrupted.error),
  );
  assert.equal(interruptedReply.info.error?.name, ErrorName.Aborted);
  const [interruptedTail, interruptedByID] = await Promise.all([
    client.session.messages({ path: { id: cancelled.id }, query: { limit: 1 } }),
    client.session.message({ path: { id: cancelled.id, messageID: interruptedReply.info.id } }),
  ]);
  assert.deepEqual(
    interruptedTail.data,
    [interruptedReply],
    "interrupted tail differs from full history",
  );
  assert.deepEqual(
    interruptedByID.data,
    interruptedReply,
    "interrupted lookup differs from full history",
  );
  await log.until(idleOf(cancelled.id), "idle after an interrupted turn", interruption);
  const interruptedOrder = settledOrder(log.since(interruption, cancelled.id));
  assert.ok(interruptedOrder.includes(LegacyEventType.SessionError));

  // OmO's model fallback aborts a failing turn and sends its user message again under its own ID.
  const interruptedUser = interrupted.data?.find(({ info }) => info.role === MessageRole.User);
  assert.ok(interruptedUser);
  const rerun = log.mark();
  const running = model.blocked();
  const resent = await client.session.promptAsync({
    path: { id: cancelled.id },
    body: {
      messageID: interruptedUser.info.id,
      parts: [{ type: ContentKind.Text, text: "CLIENT_CANCEL" }],
    },
  });
  assert.equal(resent.response.status, 204);
  await raceAbort(AbortSignal.timeout(10_000), running);
  assert.equal((await client.session.abort({ path: { id: cancelled.id } })).data, true);
  await log.until(idleOf(cancelled.id), "idle after a message ran again", rerun);
  const abandoned = await create();
  const caller = new AbortController();
  const blocked = model.blocked();
  const waiting = client.session.prompt({
    path: { id: abandoned.id },
    body: { parts: [{ type: ContentKind.Text, text: "CLIENT_CANCEL" }] },
    signal: caller.signal,
  });
  await blocked;
  const reason = new Error("fixture caller gave up");
  caller.abort(reason);
  await assert.rejects(waiting, (error) => error === reason);
  assert.deepEqual((await client.session.status()).data?.[abandoned.id], {
    type: SessionStatusKind.Busy,
  });
  const stopping = log.mark();
  assert.equal((await client.session.abort({ path: { id: abandoned.id } })).data, true);
  await log.until(idleOf(abandoned.id), "idle after interrupting an abandoned prompt", stopping);
  assert.equal(
    (await context.session.get({ sessionID: abandoned.id })).outcome,
    SessionOutcome.Interrupted,
  );

  const retried = await create();
  const retry = log.mark();
  const retryReply = await client.session.prompt({
    path: { id: retried.id },
    body: { parts: [{ type: ContentKind.Text, text: "CLIENT_RETRY" }] },
  });
  assert.ok(retryReply.data, JSON.stringify(retryReply.error));
  await log.until(idleOf(retried.id), "idle after a retried turn", retry);
  const retryEvents = log.since(retry, retried.id);
  const scheduled = retryEvents.find(
    (event) =>
      event.type === LegacyEventType.SessionStatus &&
      event.properties.status.type === SessionStatusKind.Retry,
  );
  assert.ok(scheduled?.type === LegacyEventType.SessionStatus, JSON.stringify(retryEvents));
  const status = scheduled.properties.status;
  assert.ok(status.type === SessionStatusKind.Retry);
  assert.match(status.message, /scripted capacity failure/);
  assert.ok(status.attempt >= 1 && status.next > 0, JSON.stringify(status));
  assert.deepEqual(probes.get(retried.id), status);
  const resumed = settledOrder(retryEvents).slice(retryEvents.indexOf(scheduled) + 1);
  assert.equal(resumed[0], `${LegacyEventType.SessionStatus}:${SessionStatusKind.Busy}`);
  assert.deepEqual((await client.session.status()).data?.[retried.id], {
    type: SessionStatusKind.Idle,
  });

  const variants = await create();
  type PromptBody = NonNullable<Parameters<typeof client.session.prompt>[0]["body"]>;
  const ask = async (body: PromptBody & { readonly variant?: string }) => {
    const mark = log.mark();
    const asked = await client.session.prompt({ path: { id: variants.id }, body });
    assert.ok(asked.data, JSON.stringify(asked.error));
    await log.until(idleOf(variants.id), "idle after a variant prompt", mark);
  };
  const xhigh = {
    variant: ReasoningEffort.ExtraHigh,
    system: "variant-system",
    parts: [{ type: ContentKind.Text, text: "CLIENT_VARIANT prompt" }],
  };
  await ask(xhigh);
  assert.equal((await context.session.get({ sessionID: variants.id })).model?.variant, undefined);
  await ask({ parts: [{ type: ContentKind.Text, text: "CLIENT_VARIANT CLIENT_THINK" }] });
  const native = log.mark();
  await context.session.prompt({
    sessionID: variants.id,
    text: "CLIENT_VARIANT native",
    resume: true,
  });
  await log.until(idleOf(variants.id), "idle after a native prompt", native);
  // OmO resumes a task from the variant on the latest legacy message.
  const variantHistory = await client.session.messages({ path: { id: variants.id } });
  assert.ok(variantHistory.data, JSON.stringify(variantHistory.error));
  for (const role of [MessageRole.User, MessageRole.Assistant]) {
    assert.deepEqual(
      variantHistory.data
        .filter(({ info }) => info.role === role)
        .map(({ info }) => ("variant" in info ? info.variant : undefined)),
      [ReasoningEffort.ExtraHigh, ReasoningEffort.High, undefined],
      role,
    );
  }
  const unknown = {
    variant: "unknown",
    parts: [{ type: ContentKind.Text, text: "CLIENT_VARIANT unknown" }],
  };
  await ask(unknown);
  assert.deepEqual(
    model.variants.map(({ variant, system }) => ({ variant, system })),
    [
      { variant: "xhigh", system: true },
      { variant: "high", system: false },
      { variant: undefined, system: false },
      { variant: undefined, system: false },
    ],
  );
  assert.equal(
    log.since(0, success.id).filter((event) => event.type === LegacyEventType.SessionCompacted)
      .length,
    1,
  );

  /** Each `CLIENT_OVERRIDE <name>` request since `from`, by the name its latest prompt carries. */
  const overridden = (from: number) =>
    model.overrides.slice(from).map(({ prompt: latest, variant, systems }) => ({
      prompt: /CLIENT_OVERRIDE (\w+)/.exec(latest)?.[1],
      variant,
      systems,
    }));
  const text = (value: string) => [{ type: ContentKind.Text, text: value }];

  // A prompt queued before a steered one keeps its own overrides once the steered turn ran.
  const steering = await create();
  const steeringRequests = model.overrides.length;
  const hold = model.hold();
  const steered = log.mark();
  const first = await client.session.promptAsync({
    path: { id: steering.id },
    body: { system: "override-first", parts: text("CLIENT_OVERRIDE first CLIENT_HOLD") },
  });
  assert.equal(first.response.status, 204);
  await hold.entered;
  const admit = (value: string, delivery: "queue" | "steer", stored: Record<string, string>) =>
    context.session.prompt({
      sessionID: steering.id,
      text: value,
      delivery,
      resume: true,
      metadata: { [clientMetadata]: stored },
    });
  await admit("CLIENT_OVERRIDE queued", "queue", { system: "override-queued" });
  await admit("CLIENT_OVERRIDE steered", "steer", {
    system: "override-steered",
    variant: ReasoningEffort.High,
  });
  hold.release();
  await log.until(idleOf(steering.id), "idle after steered and queued prompts", steered);
  assert.deepEqual(overridden(steeringRequests), [
    { prompt: "first", variant: undefined, systems: ["override-first"] },
    { prompt: "steered", variant: "high", systems: ["override-steered"] },
    { prompt: "queued", variant: undefined, systems: ["override-queued"] },
  ]);

  // A failed or interrupted turn leaves nothing behind for the prompt that follows it.
  const recovering = await create();
  const recoveringRequests = model.overrides.length;
  const turn = async (body: PromptBody & { readonly variant?: string }, label: string) => {
    const mark = log.mark();
    await client.session.prompt({ path: { id: recovering.id }, body });
    await log.until(idleOf(recovering.id), label, mark);
  };
  await turn(
    {
      variant: ReasoningEffort.High,
      system: "override-failed",
      parts: text("CLIENT_OVERRIDE failed CLIENT_FAIL_ONCE"),
    },
    "idle after a failed override turn",
  );
  await turn(
    { system: "override-recovered", parts: text("CLIENT_OVERRIDE recovered") },
    "idle after the turn that followed a failure",
  );
  const held: PromptBody & { readonly variant?: string } = {
    variant: ReasoningEffort.High,
    system: "override-interrupted",
    parts: text("CLIENT_OVERRIDE interrupted CLIENT_HOLD"),
  };
  const interrupting = model.hold();
  const aborting = log.mark();
  const pending = await client.session.promptAsync({ path: { id: recovering.id }, body: held });
  assert.equal(pending.response.status, 204);
  await interrupting.entered;
  assert.equal((await client.session.abort({ path: { id: recovering.id } })).data, true);
  await log.until(idleOf(recovering.id), "idle after an interrupted override turn", aborting);
  await turn({ parts: text("CLIENT_OVERRIDE resumed") }, "idle after an interrupted turn");
  assert.deepEqual(overridden(recoveringRequests), [
    { prompt: "failed", variant: "high", systems: ["override-failed"] },
    { prompt: "recovered", variant: undefined, systems: ["override-recovered"] },
    { prompt: "interrupted", variant: "high", systems: ["override-interrupted"] },
    { prompt: "resumed", variant: undefined, systems: [] },
  ]);

  // A prompt's `system` and `tools` come back on its user message, apart from the neighboring
  // prompt's and from the session's permissions as they stand now. A bridge opened afterwards reads
  // the messages the first announced, and the prompt that follows carries none of them.
  const storing = await create();
  const storingRequests = model.overrides.length;
  type Messages = NonNullable<Awaited<ReturnType<typeof client.session.messages>>["data"]>;
  // The host adds a user message of its own when a prompt changes the session's permissions.
  const usersOf = (messages: Messages) =>
    messages.flatMap(({ info, parts }) =>
      info.role === MessageRole.User &&
      parts.some((part) => part.type === PartKind.Text && part.text.includes("CLIENT_OVERRIDE"))
        ? [info]
        : [],
    );
  const announced = (events: EventLog, id: string) =>
    events
      .since(0, storing.id)
      .flatMap((event) =>
        event.type === LegacyEventType.MessageUpdated && event.properties.info.id === id
          ? [event.properties.info]
          : [],
      )
      .at(-1);
  const askStoring = async (bridged: typeof bridge, events: EventLog, body: PromptBody) => {
    const mark = events.mark();
    const asked = await bridged.input.client.session.prompt({ path: { id: storing.id }, body });
    assert.ok(asked.data, JSON.stringify(asked.error));
    await events.until(idleOf(storing.id), "idle after a stored prompt", mark);
    const messages = await bridged.input.client.session.messages({ path: { id: storing.id } });
    assert.ok(messages.data, JSON.stringify(messages.error));
    return usersOf(messages.data);
  };
  const writing = createClientBridge(context, { emit: () => Promise.resolve() });
  const writingLog = new EventLog();
  await writing.start(writingLog.sink);
  let stored: ReturnType<typeof usersOf>;
  try {
    await askStoring(writing, writingLog, {
      system: "override-review",
      tools: { write: false, bash: true },
      parts: text("CLIENT_OVERRIDE review"),
    });
    stored = await askStoring(writing, writingLog, {
      tools: { write: true },
      parts: text("CLIENT_OVERRIDE implement"),
    });
    const [review, implement] = stored;
    assert.equal(stored.length, 2);
    assert.deepEqual(
      [review?.system, review?.tools, implement?.tools],
      ["override-review", { write: false, bash: true }, { write: true }],
    );
    assert.ok(implement !== undefined && !("system" in implement), "an omitted system is absent");
    // The permission the second prompt wrote allows what the first turn disabled.
    const edits = (await context.session.get({ sessionID: storing.id })).permissions?.filter(
      ({ action, resource }) => action === NativeAction.Edit && resource === "*",
    );
    assert.deepEqual(
      edits?.map(({ effect }) => effect),
      [PermissionEffect.Allow],
    );
    for (const message of stored) assert.deepEqual(announced(writingLog, message.id), message);
  } finally {
    await writing.close();
  }
  const reading = createClientBridge(context, { emit: () => Promise.resolve() });
  const readingLog = new EventLog();
  await reading.start(readingLog.sink);
  try {
    const reread = await reading.input.client.session.messages({ path: { id: storing.id } });
    assert.ok(reread.data, JSON.stringify(reread.error));
    assert.deepEqual(usersOf(reread.data), stored);
    const later = await askStoring(reading, readingLog, { parts: text("CLIENT_OVERRIDE next") });
    const next = later[2];
    assert.ok(
      next !== undefined && !("system" in next) && !("tools" in next),
      "nothing carries over",
    );
    assert.deepEqual(later.slice(0, 2), stored);
    assert.deepEqual(announced(readingLog, next.id), next);
  } finally {
    await reading.close();
  }
  assert.deepEqual(overridden(storingRequests), [
    { prompt: "review", variant: undefined, systems: ["override-review"] },
    { prompt: "implement", variant: undefined, systems: [] },
    { prompt: "next", variant: undefined, systems: [] },
  ]);

  // A rejected agent or model leaves the session's selection, permissions and records unchanged.
  const guarded = await create();
  const snapshot = async () => {
    const [info, recorded] = await Promise.all([
      context.session.get({ sessionID: guarded.id }),
      context.session.context({ sessionID: guarded.id }),
    ]);
    return {
      agent: info.agent,
      model: info.model,
      permissions: info.permissions,
      records: recorded.length,
    };
  };
  const original = await snapshot();
  const location = { directory: context.location.directory };
  const otherAgent = (await context.agent.list({ location })).data.find(
    (agent) => agent.id !== original.agent,
  )?.id;
  assert.ok(otherAgent !== undefined, "the fixture host offers a second agent");
  const missingModel = { providerID: "omsago-test", modelID: "missing" };
  const rejectedBodies: PromptBody[] = [
    { agent: "fixture-missing-agent", tools: { read: false }, parts: text("CLIENT_READ") },
    { agent: otherAgent, model: missingModel, tools: { read: false }, parts: text("CLIENT_READ") },
  ];
  for (const body of rejectedBodies) {
    const refused = await client.session.prompt({ path: { id: guarded.id }, body });
    assert.equal(refused.response.status, 404, JSON.stringify(refused.error));
  }
  const unsummarized = await client.session.summarize({
    path: { id: guarded.id },
    body: missingModel,
  });
  assert.equal(unsummarized.response.status, 404, JSON.stringify(unsummarized.error));
  await assert.rejects(
    context.session.prompt({ sessionID: guarded.id, text: "CLIENT_UNKNOWN_MODEL", resume: true }),
    /Unknown model omsago-test\/missing/,
  );
  assert.deepEqual(await snapshot(), original);

  const { id: owner } = await context.session.create({
    title: "client background wait",
    location: { directory: context.location.directory },
    permissions: [{ action: NativeAction.Shell, resource: "*", effect: PermissionEffect.Allow }],
  });
  const backgrounded = log.mark();
  const firstExecution = await client.session.prompt({
    path: { id: owner },
    body: { parts: [{ type: ContentKind.Text, text: "CLIENT_BACKGROUND" }] },
  });
  assert.ok(firstExecution.data, JSON.stringify(firstExecution.error));
  // The execution ended with its shell still waiting, so the shell's notice will wake the session.
  assert.equal((await client.session.status()).data?.[owner]?.type, SessionStatusKind.Busy);
  // A child running a task OmO reported goes idle under the waiting parent, so its turn is held for
  // OmO's notice. Once OmO aborts the child, the parent reports idle until the notice reaches it,
  // and OpenCode's report of the child wakes it right behind the notice, for one step on both.
  /** OmO's last notice to a parent, which lists each task it ran. */
  const finalNotice = (description: string, id: string) =>
    `<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\n- \`${id}\`: ${description} [COMPLETED]\n</system-reminder>`;
  const replyOf = (sessionID: string) => (event: LegacyEvent) =>
    event.type === LegacyEventType.MessagePartUpdated &&
    event.properties.part.sessionID === sessionID &&
    event.properties.part.type === PartKind.Text &&
    event.properties.part.text === "client boundary reply";
  const ownerTask = await client.session.create({
    body: { parentID: owner, title: "[quick] waited task (@explore subagent)" },
  });
  assert.ok(ownerTask.data, JSON.stringify(ownerTask.error));
  const ownerTaskID = ownerTask.data.id;
  bridge.observer.toolMetadata(owner, { sessionId: ownerTaskID, backgroundTaskId: "bg_waited" });
  const waitedTurn = log.mark();
  await client.session.promptAsync({
    path: { id: ownerTaskID },
    body: { parts: text("CLIENT_IDLE_HOLD") },
  });
  await log.until(idleOf(ownerTaskID), "a task's held idle under a waiting parent", waitedTurn);
  assert.ok(isBusy(await context.session.get({ sessionID: ownerTaskID })), "the turn is held");
  const ownerStatus = async () => (await client.session.status()).data?.[owner]?.type;
  assert.equal(await ownerStatus(), SessionStatusKind.Busy);
  assert.equal((await client.session.abort({ path: { id: ownerTaskID } })).data, false);
  assert.equal(await ownerStatus(), SessionStatusKind.Idle);
  const ownerNoticed = log.mark();
  const ownerNotice = await client.session.promptAsync({
    path: { id: owner },
    body: { parts: text(finalNotice("waited task", "bg_waited")) },
  });
  assert.equal(ownerNotice.response.status, 204);
  assert.equal(await ownerStatus(), SessionStatusKind.Busy);
  await context.session.wait({ sessionID: ownerTaskID });
  await log.until(replyOf(owner), "the waiting parent's turn on a notice and report", ownerNoticed);
  const ownerRecords = await context.session.context({ sessionID: owner });
  const ownerNoticeAt = ownerRecords.findIndex(
    (record) => record.type === RecordType.User && record.text.includes("bg_waited"),
  );
  assert.ok(ownerNoticeAt >= 0, JSON.stringify(ownerRecords));
  assert.deepEqual(
    ownerRecords.flatMap((record, index) =>
      record.type === RecordType.Synthetic && record.metadata?.["childID"] === ownerTaskID
        ? [index]
        : [],
    ),
    [ownerNoticeAt + 1],
    JSON.stringify(ownerRecords),
  );
  await Bun.write(`${context.location.directory}/${backgroundRelease}`, "");
  await log.until(idleOf(owner), "idle after the background shell's notice", backgrounded);
  const replies = (await client.session.messages({ path: { id: owner } })).data
    ?.flatMap((message) => message.parts)
    .filter((part) => part.type === PartKind.Text && part.text === "client boundary reply");
  assert.equal(replies?.length, 3, JSON.stringify(replies));
  assert.equal(
    log.since(backgrounded, owner).filter((event) => event.type === LegacyEventType.SessionIdle)
      .length,
    1,
  );
  assert.equal((await client.session.status()).data?.[owner]?.type, SessionStatusKind.Idle);

  // A child's idle under an idle parent reaches OmO while its turn waits, so OmO's notice to the
  // parent lands ahead of OpenCode's report, which then wakes the parent.
  const family = async (title: string) => {
    const parent = await create();
    const child = await client.session.create({ body: { parentID: parent.id, title } });
    assert.ok(child.data, JSON.stringify(child.error));
    return { parent: parent.id, child: child.data.id };
  };
  const notice =
    "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\nCLIENT_NOTICE\n</system-reminder>";
  const resultReady =
    "<system-reminder>\n[BACKGROUND TASK RESULT READY]\n**ID:** `bg_other`\n**Description:** other task\n\n**1 task still in progress.**\n</system-reminder>";
  /** Acts as OmO on a held idle: completes the task by aborting the child, then notifies. */
  const notify = async (
    { parent, child }: { parent: string; child: string },
    beforeNotice?: () => Promise<void>,
  ) => {
    assert.ok(isBusy(await context.session.get({ sessionID: child })), "the child's turn is held");
    assert.equal((await client.session.status()).data?.[child]?.type, SessionStatusKind.Idle);
    assert.equal((await client.session.abort({ path: { id: child } })).data, false);
    await beforeNotice?.();
    const notified = await client.session.promptAsync({
      path: { id: parent },
      body: { noReply: true, parts: text(notice) },
    });
    assert.equal(notified.response.status, 204);
  };
  const reports = async ({ parent, child }: { parent: string; child: string }) =>
    (await context.session.context({ sessionID: parent })).flatMap((record, index) =>
      record.type === RecordType.Synthetic &&
      record.metadata?.["source"] === "subagent" &&
      record.metadata["childID"] === child
        ? [index]
        : [],
    );
  const childStatuses = (mark: number, child: string) =>
    log
      .since(mark, child)
      .flatMap((event) =>
        event.type === LegacyEventType.SessionStatus
          ? [event.properties.status.type]
          : event.type === LegacyEventType.SessionIdle
            ? [event.type]
            : [],
      );
  const heldChild = await family("client held child");
  const holding = log.mark();
  const childTurn = await client.session.promptAsync({
    path: { id: heldChild.child },
    body: { parts: text("CLIENT_IDLE_HOLD") },
  });
  assert.equal(childTurn.response.status, 204);
  await log.until(idleOf(heldChild.child), "a held child's idle", holding);
  // Another prompt reaching the parent leaves the claimed child held for OmO's notice.
  await notify(heldChild, async () => {
    await client.session.promptAsync({
      path: { id: heldChild.parent },
      body: { noReply: true, parts: text("CLIENT_MONITOR") },
    });
    assert.ok(isBusy(await context.session.get({ sessionID: heldChild.child })), "still held");
  });
  await log.until(idleOf(heldChild.parent), "the parent's turn on a notice and report", holding);
  const parentRecords = await context.session.context({ sessionID: heldChild.parent });
  const noticeAt = parentRecords.findIndex(
    (record) => record.type === RecordType.User && record.text.includes("CLIENT_NOTICE"),
  );
  const heldReports = await reports(heldChild);
  assert.equal(heldReports.length, 1, JSON.stringify(parentRecords));
  assert.ok(noticeAt >= 0 && noticeAt < (heldReports[0] ?? -1), JSON.stringify(parentRecords));
  assert.equal(
    (await context.session.get({ sessionID: heldChild.child })).outcome,
    SessionOutcome.Succeeded,
  );
  assert.deepEqual(childStatuses(holding, heldChild.child), [
    SessionStatusKind.Busy,
    SessionStatusKind.Idle,
    LegacyEventType.SessionIdle,
  ]);

  // A prompt to a held child runs on in the same turn, which then goes idle once more.
  const continued = await family("client continued child");
  const continuing = log.mark();
  await client.session.promptAsync({
    path: { id: continued.child },
    body: { parts: text("CLIENT_IDLE_HOLD first") },
  });
  await log.until(idleOf(continued.child), "a held child's first idle", continuing);
  const runningOn = log.mark();
  await client.session.promptAsync({
    path: { id: continued.child },
    body: { parts: text("CLIENT_IDLE_HOLD second") },
  });
  await log.until(idleOf(continued.child), "a held child's idle after running on", runningOn);
  await notify(continued);
  await log.until(idleOf(continued.parent), "the parent's turn after a child ran on", runningOn);
  assert.equal((await reports(continued)).length, 1);
  assert.deepEqual(childStatuses(continuing, continued.child), [
    SessionStatusKind.Busy,
    SessionStatusKind.Idle,
    LegacyEventType.SessionIdle,
    SessionStatusKind.Busy,
    SessionStatusKind.Idle,
    LegacyEventType.SessionIdle,
  ]);

  // A goal runs a child's turn on from its own idle hook, which the bridge cannot see, so a child
  // with an active goal is not held: OmO sees it idle once, after the goal's last round.
  const goaled = await family("client goal child");
  const pursuing = log.mark();
  await context.session.command({
    sessionID: goaled.child,
    name: "goal",
    text: "CLIENT_GOAL reply twice",
  });
  await log.until(idleOf(goaled.child), "a goal child's idle", pursuing);
  const goalReplies = (await client.session.messages({ path: { id: goaled.child } })).data
    ?.flatMap((message) => message.parts)
    .filter((part) => part.type === PartKind.Text && part.text === "client boundary reply");
  assert.equal(goalReplies?.length, 2, JSON.stringify(goalReplies));
  assert.deepEqual(childStatuses(pursuing, goaled.child), [
    SessionStatusKind.Busy,
    SessionStatusKind.Idle,
    LegacyEventType.SessionIdle,
  ]);
  const goalNotice = log.mark();
  assert.equal((await client.session.abort({ path: { id: goaled.child } })).data, false);
  await client.session.promptAsync({ path: { id: goaled.parent }, body: { parts: text(notice) } });
  await log.until(idleOf(goaled.parent), "the parent's turn after a goal child", goalNotice);
  assert.equal((await reports(goaled)).length, 1);

  // Without OpenCode's goal plugin no goal runs a child's turn on, so the child is held as usual.
  const goalless = createClientBridge(
    {
      ...context,
      rpc: Object.assign(
        <D extends Rpc.PortableDefinition>(definition: D) =>
          context.rpc(
            definition.id === "opencode.goal"
              ? { ...definition, id: "omsago.fixture.goal" }
              : definition,
          ),
        { register: context.rpc.register },
      ),
    },
    { emit: () => Promise.resolve() },
    { idleHold: { claimMs: 60_000, notifyMs: 60_000 } },
  );
  const goallessLog = new EventLog();
  await goalless.start(goallessLog.sink);
  try {
    const goallessClient = goalless.input.client;
    const goallessParent = await goallessClient.session.create({
      body: { title: "client goalless parent" },
    });
    assert.ok(goallessParent.data, JSON.stringify(goallessParent.error));
    const goallessChild = await goallessClient.session.create({
      body: { parentID: goallessParent.data.id, title: "client goalless child" },
    });
    assert.ok(goallessChild.data, JSON.stringify(goallessChild.error));
    const lone = { parent: goallessParent.data.id, child: goallessChild.data.id };
    const unpursued = goallessLog.mark();
    await goallessClient.session.promptAsync({
      path: { id: lone.child },
      body: { parts: text("CLIENT_IDLE_HOLD") },
    });
    await goallessLog.until(idleOf(lone.child), "a held idle without goals", unpursued);
    assert.ok(isBusy(await context.session.get({ sessionID: lone.child })), "the turn is held");
    assert.equal((await goallessClient.session.abort({ path: { id: lone.child } })).data, false);
    await goallessClient.session.promptAsync({
      path: { id: lone.parent },
      body: { noReply: true, parts: text(notice) },
    });
    await goallessLog.until(idleOf(lone.parent), "the parent's turn without goals", unpursued);
    assert.equal((await reports(lone)).length, 1);
  } finally {
    await goalless.close();
  }

  // Without OmO's notices nothing would place one, so a child's idle is not held.
  const unnotified = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { idleHold: { claimMs: 60_000, notifyMs: 60_000 } },
  );
  const unnotifiedLog = new EventLog();
  await unnotified.start(unnotifiedLog.sink, { notices: false });
  try {
    const unnotifiedClient = unnotified.input.client;
    const quietParent = await unnotifiedClient.session.create({
      body: { title: "client unnotified parent" },
    });
    assert.ok(quietParent.data, JSON.stringify(quietParent.error));
    const quietChild = await unnotifiedClient.session.create({
      body: { parentID: quietParent.data.id, title: "client unnotified child" },
    });
    assert.ok(quietChild.data, JSON.stringify(quietChild.error));
    const quiet = unnotifiedLog.mark();
    await unnotifiedClient.session.promptAsync({
      path: { id: quietChild.data.id },
      body: { parts: text("CLIENT_IDLE_HOLD") },
    });
    await unnotifiedLog.until(idleOf(quietChild.data.id), "an idle without OmO's notices", quiet);
    assert.ok(
      !isBusy(await context.session.get({ sessionID: quietChild.data.id })),
      "a child held without OmO's notices",
    );
    await unnotifiedLog.until(
      idleOf(quietParent.data.id),
      "the parent's turn on its report",
      quiet,
    );
  } finally {
    await unnotified.close();
  }

  // A child OmO did not create ends its turn as usual, and OpenCode's report wakes the parent.
  const stranger = await create();
  const { id: strayChild } = await context.session.create({
    title: "client unmanaged child",
    parentID: stranger.id,
    location: { directory: context.location.directory },
  });
  const straying = log.mark();
  await client.session.promptAsync({
    path: { id: strayChild },
    body: { parts: text("CLIENT_UNMANAGED") },
  });
  await log.until(idleOf(strayChild), "an unmanaged child's idle", straying);
  assert.ok(!isBusy(await context.session.get({ sessionID: strayChild })), "the turn was not held");
  await log.until(idleOf(stranger.id), "the parent's turn on OpenCode's report", straying);
  assert.equal((await reports({ parent: stranger.id, child: strayChild })).length, 1);

  // A busy root parent of a child OmO aborts reports idle until OmO's notice reaches it, so OmO
  // sends it at once instead of waiting for the turn to end. Not when the parent's own work aborts.
  const busy = await family("[quick] noticed task (@explore subagent)");
  const parentTurn = model.hold();
  const noticing = log.mark();
  await client.session.promptAsync({
    path: { id: busy.parent },
    body: { parts: text("CLIENT_HOLD busy parent") },
  });
  await parentTurn.entered;
  await client.session.promptAsync({
    path: { id: busy.child },
    body: { parts: text("CLIENT_NOTICED") },
  });
  await log.until(idleOf(busy.child), "a child's idle under a busy parent", noticing);
  assert.ok(!isBusy(await context.session.get({ sessionID: busy.child })), "the turn was not held");
  const parentStatus = async () => (await client.session.status()).data?.[busy.parent]?.type;
  assert.equal(await parentStatus(), SessionStatusKind.Busy);
  const ownAbort = await forSession(busy.parent, () =>
    client.session.abort({ path: { id: busy.child } }),
  );
  assert.equal(ownAbort.data, false);
  assert.equal(await parentStatus(), SessionStatusKind.Busy);
  assert.equal((await client.session.abort({ path: { id: busy.child } })).data, false);
  assert.equal(await parentStatus(), SessionStatusKind.Idle);
  // Another prompt, or OmO's notice of another task, leaves it idle for the child's own notice.
  for (const interim of ["CLIENT_MONITOR", resultReady]) {
    const admitted = await client.session.promptAsync({
      path: { id: busy.parent },
      body: { noReply: true, parts: text(interim) },
    });
    assert.equal(admitted.response.status, 204);
    assert.equal(await parentStatus(), SessionStatusKind.Idle);
  }
  const noticed = await client.session.promptAsync({
    path: { id: busy.parent },
    body: { noReply: true, parts: text(notice) },
  });
  assert.equal(noticed.response.status, 204);
  assert.equal(await parentStatus(), SessionStatusKind.Busy);
  parentTurn.release();
  await log.until(idleOf(busy.parent), "the busy parent's turn with the notice", noticing);
  const busyRecords = await context.session.context({ sessionID: busy.parent });
  assert.ok(
    busyRecords.some(
      (record) => record.type === RecordType.User && record.text.includes("CLIENT_NOTICE"),
    ),
    JSON.stringify(busyRecords),
  );
  assert.equal((await reports(busy)).length, 1);

  // A child running a task OmO reported is held under a busy root parent too, so OmO's notice
  // reaches the running turn at the same step as OpenCode's report, right ahead of it.
  const tasked = await family("[quick] steered task (@explore subagent)");
  bridge.observer.toolMetadata(tasked.parent, {
    sessionId: tasked.child,
    backgroundTaskId: "bg_steered",
  });
  const taskTurn = model.hold();
  const tasking = log.mark();
  await client.session.promptAsync({
    path: { id: tasked.parent },
    body: { parts: text("CLIENT_HOLD steered parent") },
  });
  await taskTurn.entered;
  await client.session.promptAsync({
    path: { id: tasked.child },
    body: { parts: text("CLIENT_STEERED") },
  });
  await log.until(idleOf(tasked.child), "a task's held idle under a busy parent", tasking);
  assert.ok(isBusy(await context.session.get({ sessionID: tasked.child })), "the turn is held");
  assert.equal((await client.session.abort({ path: { id: tasked.child } })).data, false);
  assert.equal((await client.session.status()).data?.[tasked.parent]?.type, SessionStatusKind.Idle);
  const taskNotice = await client.session.promptAsync({
    path: { id: tasked.parent },
    body: { parts: text(finalNotice("steered task", "bg_steered")) },
  });
  assert.equal(taskNotice.response.status, 204);
  // The child's execution settles only once OpenCode delivered its report to the parent.
  await context.session.wait({ sessionID: tasked.child });
  taskTurn.release();
  await log.until(idleOf(tasked.parent), "the busy parent's turn on a notice and report", tasking);
  const taskRecords = await context.session.context({ sessionID: tasked.parent });
  const taskAt = taskRecords.findIndex(
    (record) => record.type === RecordType.User && record.text.includes("bg_steered"),
  );
  assert.ok(taskAt >= 0, JSON.stringify(taskRecords));
  assert.deepEqual(await reports(tasked), [taskAt + 1], JSON.stringify(taskRecords));

  // OmO can continue that child in a synchronous `task`, which ends within the parent's turn and
  // owes no notice, so its idle is not held although the child ran a background task before.
  const continuedTurn = model.hold();
  const syncing = log.mark();
  await client.session.promptAsync({
    path: { id: tasked.parent },
    body: { parts: text("CLIENT_HOLD syncing parent") },
  });
  await continuedTurn.entered;
  bridge.observer.toolMetadata(tasked.parent, {
    sync: true,
    sessionId: tasked.child,
    taskId: tasked.child,
  });
  // A read of the earlier task's output names the child again, but starts no background task.
  bridge.observer.toolMetadata(tasked.parent, {
    backgroundTaskId: "bg_steered",
    agent: "explore",
    description: "steered task",
    sessionId: tasked.child,
    taskId: tasked.child,
  });
  await client.session.promptAsync({
    path: { id: tasked.child },
    body: { parts: text("CLIENT_CONTINUED") },
  });
  await log.until(idleOf(tasked.child), "a continued task's idle under a busy parent", syncing);
  assert.ok(
    !isBusy(await context.session.get({ sessionID: tasked.child })),
    "the turn was not held",
  );
  await context.session.wait({ sessionID: tasked.child });
  continuedTurn.release();
  await log.until(idleOf(tasked.parent), "the parent's turn after a continued task", syncing);

  // OmO records a notice it wants answered without a reply while the parent was active moments
  // ago, and the parent wakes for it at once. Sent again once answered, it is not recorded twice.
  const repeated = await create();
  const sendNotices = async (noReply: boolean, ...notices: string[]) => {
    const sent = await client.session.promptAsync({
      path: { id: repeated.id },
      body: { noReply, parts: text(notices.join("\n\n")) },
    });
    assert.equal(sent.response.status, 204);
  };
  const recorded = async (marker: string) =>
    (await context.session.context({ sessionID: repeated.id })).filter(
      (record) => record.type === RecordType.User && record.text.includes(marker),
    ).length;
  const progress = (description: string, id = "bg_client") =>
    `<system-reminder>\n[BACKGROUND TASK RESULT READY]\n**ID:** \`${id}\`\n**Description:** ${description}\n\n**1 task still in progress.**\n</system-reminder>`;
  const failedTask = (description: string) =>
    `<system-reminder>\n[BACKGROUND TASK ERROR]\n**ID:** \`bg_client\`\n**Description:** ${description}\n\n**0 tasks still in progress.**\n</system-reminder>`;
  const waking = log.mark();
  await sendNotices(true, notice);
  await log.until(idleOf(repeated.id), "the parent's turn on a notice without a reply", waking);
  await sendNotices(false, notice);
  assert.equal(await recorded("CLIENT_NOTICE"), 1);

  // A notice OmO does not want answered waits in the inbox until OmO sends it again to wake the
  // parent, also after other prompts without a reply, and is recorded once.
  await sendNotices(true, progress("CLIENT_WAITING"));
  assert.equal(await recorded("CLIENT_WAITING"), 0);
  await client.session.promptAsync({
    path: { id: repeated.id },
    body: { noReply: true, parts: text("CLIENT_MONITOR") },
  });
  const waited = log.mark();
  await sendNotices(false, progress("CLIENT_WAITING"));
  await log.until(idleOf(repeated.id), "the parent's turn on a waiting notice", waited);
  assert.equal(await recorded("CLIENT_WAITING"), 1);
  assert.equal(await recorded("CLIENT_NOTICE"), 1);

  // While a step runs on, a waiting notice stays the one OmO repeats, also after a prompt with a
  // reply reached the parent.
  const stalled = model.hold();
  const stalling = log.mark();
  await client.session.promptAsync({
    path: { id: repeated.id },
    body: { parts: text("CLIENT_HOLD stalled step") },
  });
  await stalled.entered;
  await sendNotices(true, progress("CLIENT_STALLED"));
  await client.session.promptAsync({
    path: { id: repeated.id },
    body: { parts: text("CLIENT_OTHER") },
  });
  await sendNotices(false, progress("CLIENT_STALLED"));
  stalled.release();
  await log.until(idleOf(repeated.id), "the parent's turn after a stalled step", stalling);
  assert.equal(await recorded("CLIENT_STALLED"), 1);

  // Merged with a newer notice, an answered one is left out and the newer one recorded.
  const merging = log.mark();
  await sendNotices(false, notice, failedTask("CLIENT_NEWER"));
  await log.until(idleOf(repeated.id), "the parent's turn on merged notices", merging);
  assert.equal(await recorded("CLIENT_NOTICE"), 1);
  assert.equal(await recorded("CLIENT_NEWER"), 1);

  // A notice whose turn ended without an answer is recorded again when OmO sends it again.
  for (const attempt of [1, 2]) {
    const failing = log.mark();
    await sendNotices(false, failedTask("CLIENT_FAIL_ONCE"));
    await log.until(idleOf(repeated.id), "the parent's failed turn on a notice", failing);
    assert.equal(await recorded("CLIENT_FAIL_ONCE"), attempt);
  }

  // OmO's notice of a sibling's task, even one with the same description, leaves a claimed child
  // held until its own notice, which names the task OmO's tool reported the child runs. A tool call
  // of a closed instance reports the task to the open bridge, which adopted the child.
  const sibling = await family("[quick] sibling task (@explore subagent)");
  const retired = createClientBridge(context, { emit: () => Promise.resolve() });
  await retired.close();
  retired.observer.toolMetadata(sibling.parent, {
    sessionId: sibling.child,
    backgroundTaskId: "bg_sibling",
  });
  const siblingTurn = log.mark();
  await client.session.promptAsync({
    path: { id: sibling.child },
    body: { parts: text("CLIENT_IDLE_HOLD") },
  });
  await log.until(idleOf(sibling.child), "a sibling child's held idle", siblingTurn);
  assert.equal((await client.session.abort({ path: { id: sibling.child } })).data, false);
  await client.session.promptAsync({
    path: { id: sibling.parent },
    body: { noReply: true, parts: text(progress("sibling task")) },
  });
  assert.ok(isBusy(await context.session.get({ sessionID: sibling.child })), "held past a sibling");
  await client.session.promptAsync({
    path: { id: sibling.parent },
    body: { noReply: true, parts: text(progress("sibling task", "bg_sibling")) },
  });
  await log.until(idleOf(sibling.parent), "the parent's turn on its child's notice", siblingTurn);
  assert.equal((await reports(sibling)).length, 1);

  // A child the closed instance adopted before a reload goes to the bridge that starts next in its
  // directory. The closed instance's tool call links the child's task there, and the child's held
  // idle then reports to its parent through that bridge.
  const reloading = createClientBridge(context, { emit: () => Promise.resolve() });
  const reloadingParent = await reloading.input.client.session.create({
    body: { title: "client reloaded parent" },
  });
  assert.ok(reloadingParent.data, JSON.stringify(reloadingParent.error));
  const reloadingChild = await reloading.input.client.session.create({
    body: {
      parentID: reloadingParent.data.id,
      title: "[quick] reloaded task (@explore subagent)",
    },
  });
  assert.ok(reloadingChild.data, JSON.stringify(reloadingChild.error));
  const reloaded = { parent: reloadingParent.data.id, child: reloadingChild.data.id };
  await reloading.close();
  const taking = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { successorMs: 0, idleHold: { claimMs: 60_000, notifyMs: 60_000 } },
  );
  try {
    const takingLog = new EventLog();
    await taking.start(takingLog.sink);
    reloading.observer.toolMetadata(reloaded.parent, {
      sessionId: reloaded.child,
      backgroundTaskId: "bg_reloaded",
    });
    const reloadTurn = takingLog.mark();
    await taking.input.client.session.promptAsync({
      path: { id: reloaded.child },
      body: { parts: text("CLIENT_IDLE_HOLD") },
    });
    await takingLog.until(idleOf(reloaded.child), "a reloaded child's held idle", reloadTurn);
    assert.ok(
      isBusy(await context.session.get({ sessionID: reloaded.child })),
      "held after reload",
    );
    assert.equal(
      (await taking.input.client.session.abort({ path: { id: reloaded.child } })).data,
      false,
    );
    await taking.input.client.session.promptAsync({
      path: { id: reloaded.parent },
      body: { noReply: true, parts: text(progress("reloaded task", "bg_reloaded")) },
    });
    await takingLog.until(
      idleOf(reloaded.parent),
      "the parent's turn on a reloaded child's notice",
      reloadTurn,
    );
    assert.equal((await reports(reloaded)).length, 1);
  } finally {
    await taking.close();
  }

  verifyRegistryLayout(bridge, (await create()).id);

  // A task OmO launched without starting it runs in the child OmO later titles and prompts for it.
  const launcher = await create();
  bridge.observer.toolMetadata(launcher.id, {
    backgroundTaskId: "bg_launched",
    agent: OmoAgentName.Explore,
    category: "quick",
    description: "launched task",
    prompt: "CLIENT_IDLE_HOLD",
  });
  const launchedChild = await client.session.create({
    body: { parentID: launcher.id, title: "[quick] launched task (@explore subagent)" },
  });
  assert.ok(launchedChild.data, JSON.stringify(launchedChild.error));
  const launched = { parent: launcher.id, child: launchedChild.data.id };
  const launchedTurn = log.mark();
  await client.session.promptAsync({
    path: { id: launched.child },
    body: { parts: text("CLIENT_IDLE_HOLD") },
  });
  await log.until(idleOf(launched.child), "a launched child's held idle", launchedTurn);
  assert.equal((await client.session.abort({ path: { id: launched.child } })).data, false);
  await client.session.promptAsync({
    path: { id: launched.parent },
    body: { noReply: true, parts: text(progress("launched task")) },
  });
  assert.ok(isBusy(await context.session.get({ sessionID: launched.child })), "held past a twin");
  await client.session.promptAsync({
    path: { id: launched.parent },
    body: { noReply: true, parts: text(progress("launched task", "bg_launched")) },
  });
  await log.until(idleOf(launched.parent), "the parent's turn on its notice", launchedTurn);
  assert.equal((await reports(launched)).length, 1);

  // A task OmO cancelled without a notice, through `background_cancel` or as the continuation of
  // its session stops by command, skill or prompt, leaves no launch to a later child with its title
  // and prompt, nor does a child that runs a task within its parent's tool call take one. Such a
  // child goes by its description.
  const forgets: ((parentID: string, childID: string, taskID: string) => Promise<void> | void)[] = [
    (parentID, _childID, taskID) => {
      bridge.observer.toolResult(
        parentID,
        "background_cancel",
        `Pending task cancelled successfully\n\nTask ID: ${taskID}\nDescription: forgotten task\nStatus: pending`,
      );
    },
    (parentID, _childID, taskID) => {
      bridge.observer.toolResult(
        parentID,
        "background_cancel",
        `Cancelled 1 background task(s):\n\n| Task ID | Description | Status | Session ID |\n|---------|-------------|--------|------------|\n| \`${taskID}\` | forgotten task | pending | (not started) |\n`,
      );
    },
    (parentID) => {
      const since = Date.now();
      stopContinuation(context.location.directory, parentID);
      bridge.observer.command(parentID, "stop-continuation", since);
    },
    (parentID) => {
      const since = Date.now();
      stopContinuation(context.location.directory, parentID);
      bridge.observer.toolCall(parentID, "skill", { name: "/stop-continuation" }, since);
    },
    async (parentID) => {
      const halting = log.mark();
      await context.session.prompt({ sessionID: parentID, text: "/stop-continuation" });
      await log.until(idleOf(parentID), "a parent's turn that stops continuation", halting);
    },
    async (parentID) => {
      await assert.rejects(
        context.session.prompt({
          sessionID: parentID,
          text: "/stop-continuation CLIENT_STOP_FAILS",
        }),
        /fixture stop hook failure/,
      );
    },
    (parentID, childID) => {
      bridge.observer.toolMetadata(parentID, { sync: true, sessionId: childID, taskId: childID });
    },
  ];
  await Promise.all(
    forgets.map(async (forget, index) => {
      const taskID = `bg_forgotten_${index}`;
      const parent = await create();
      bridge.observer.toolMetadata(parent.id, {
        backgroundTaskId: taskID,
        agent: OmoAgentName.Explore,
        category: "quick",
        description: "forgotten task",
        prompt: "CLIENT_IDLE_HOLD",
      });
      const created = await client.session.create({
        body: { parentID: parent.id, title: "[quick] forgotten task (@explore subagent)" },
      });
      assert.ok(created.data, JSON.stringify(created.error));
      const forgotten = { parent: parent.id, child: created.data.id };
      await forget(forgotten.parent, forgotten.child, taskID);
      const twinTurn = log.mark();
      await client.session.promptAsync({
        path: { id: forgotten.child },
        body: { parts: text("CLIENT_IDLE_HOLD") },
      });
      await log.until(idleOf(forgotten.child), "a held idle without a launch", twinTurn);
      assert.equal((await client.session.abort({ path: { id: forgotten.child } })).data, false);
      await client.session.promptAsync({
        path: { id: forgotten.parent },
        body: { noReply: true, parts: text(progress("forgotten task", `bg_twin_${index}`)) },
      });
      await log.until(idleOf(forgotten.parent), "the parent's turn on a twin's notice", twinTurn);
      assert.equal((await reports(forgotten)).length, 1, taskID);
    }),
  );

  // A stop OmO's guard did not note, as when OmO's config disables the guard, or one it noted for
  // an earlier stop, leaves the launch to the child OmO starts for it.
  const keeps: ((parentID: string) => void)[] = [
    (parentID) => {
      bridge.observer.command(parentID, "stop-continuation", Date.now());
    },
    (parentID) => {
      stopContinuation(context.location.directory, parentID);
      bridge.observer.command(parentID, "stop-continuation", Date.now() + 1);
    },
  ];
  await Promise.all(
    keeps.map(async (keep, index) => {
      const taskID = `bg_kept_${index}`;
      const parent = await create();
      bridge.observer.toolMetadata(parent.id, {
        backgroundTaskId: taskID,
        agent: OmoAgentName.Explore,
        category: "quick",
        description: "kept task",
        prompt: "CLIENT_IDLE_HOLD",
      });
      const created = await client.session.create({
        body: { parentID: parent.id, title: "[quick] kept task (@explore subagent)" },
      });
      assert.ok(created.data, JSON.stringify(created.error));
      const kept = { parent: parent.id, child: created.data.id };
      keep(kept.parent);
      const keptTurn = log.mark();
      await client.session.promptAsync({
        path: { id: kept.child },
        body: { parts: text("CLIENT_IDLE_HOLD") },
      });
      await log.until(idleOf(kept.child), "a held idle with its launch", keptTurn);
      assert.equal((await client.session.abort({ path: { id: kept.child } })).data, false);
      await client.session.promptAsync({
        path: { id: kept.parent },
        body: { noReply: true, parts: text(progress("kept task", `bg_twin_kept_${index}`)) },
      });
      assert.ok(isBusy(await context.session.get({ sessionID: kept.child })), taskID);
      await client.session.promptAsync({
        path: { id: kept.parent },
        body: { noReply: true, parts: text(progress("kept task", taskID)) },
      });
      await log.until(idleOf(kept.parent), "the parent's turn on its child's notice", keptTurn);
      assert.equal((await reports(kept)).length, 1, taskID);
    }),
  );

  // Without OmO's claim or notice, a held turn ends at its bound.
  const bounded = new IdleHolds({ claimMs: 1, notifyMs: 1, minTaskMs: 0 });
  bounded.adopt("unclaimed", "parent", undefined);
  await bounded.park("unclaimed");
  assert.equal(bounded.parked("unclaimed"), false);
  bounded.adopt("claimed", "parent", undefined);
  const claimed = bounded.park("claimed");
  assert.equal(bounded.claim("claimed"), true);
  await claimed;
  assert.equal(bounded.parked("claimed"), false);
  const unadopted = bounded.park("unadopted");
  assert.equal(bounded.parked("unadopted"), false);
  await unadopted;

  // OmO reads a young child's idle only once the child is `minTaskMs` old; the claim bound follows.
  const young = new IdleHolds({ claimMs: 20, notifyMs: 1, minTaskMs: 50 });
  const adopted = Date.now();
  young.adopt("young", "parent", undefined);
  await young.park("young");
  assert.ok(Date.now() - adopted >= 50, "the young child's hold lasted until OmO reads its idle");

  // OmO's notice releases the claimed children whose task it names, and a child OmO did not title
  // with any notice.
  const siblings = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0 });
  const titles = {
    first: "first task (@explore subagent)",
    second: "[quick] second task (@explore subagent)",
    untitled: "client child",
  };
  const parkedSiblings = Object.entries(titles).map(([id, title]) => {
    siblings.adopt(id, "parent", title);
    const parking = siblings.park(id);
    assert.equal(siblings.claim(id), true);
    return parking;
  });
  assert.equal(siblings.reports("parent", "CLIENT_MONITOR"), false);
  assert.equal(siblings.reports("parent", progress("first task")), true);
  siblings.prompted("parent", progress("first task"));
  assert.deepEqual(
    Object.keys(titles).filter((id) => siblings.parked(id)),
    ["second"],
  );
  siblings.prompted(
    "parent",
    "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\n**Completed:**\n- `bg_first`: first task\n- `bg_second`: second task\n</system-reminder>",
  );
  assert.equal(siblings.parked("second"), false);
  await Promise.all(parkedSiblings);

  // A child runs the tasks OmO reported, including a retry OmO's notice names, and a notice of
  // another task leaves it held whatever its description. A child of unknown tasks goes by its
  // description, or with any notice if OmO titled it without one, but never with others' tasks.
  const twins = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0 });
  const twinTitle = "[quick] twin task (@explore subagent)";
  const twinTitles = {
    one: twinTitle,
    two: twinTitle,
    retried: twinTitle,
    blank: "[quick]  (@explore subagent)",
    queued: twinTitle,
  };
  for (const [id, title] of Object.entries(twinTitles)) twins.adopt(id, "parent", title);
  twins.link("one", "bg_one");
  twins.link("two", "bg_two");
  twins.prompted(
    "parent",
    "<system-reminder>\n[BACKGROUND TASK RETRY SESSION READY]\n**ID:** `bg_three`\n**Description:** twin task\n**Retry attempt:** 2\n**Retry session:** `retried`\n</system-reminder>",
  );
  const parkedTwins = Object.keys(twinTitles).map((id) => {
    const parking = twins.park(id);
    assert.equal(twins.claim(id), true);
    return parking;
  });
  const heldTwins = () => Object.keys(twinTitles).filter((id) => twins.parked(id));
  twins.prompted("parent", progress("twin task", "bg_one"));
  assert.deepEqual(heldTwins(), ["two", "retried", "blank", "queued"]);
  twins.prompted("parent", progress("twin task", "bg_three"));
  assert.deepEqual(heldTwins(), ["two", "blank", "queued"]);
  twins.prompted(
    "parent",
    "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\n**Completed:**\n- `bg_two`: twin task\n</system-reminder>",
  );
  assert.deepEqual(heldTwins(), ["blank", "queued"]);
  twins.prompted("parent", progress("twin task", "bg_four"));
  assert.deepEqual(heldTwins(), []);
  await Promise.all(parkedTwins);

  // OmO fails a task that waited as long as its config lets it as it next checks its queue, which
  // it does while one of its tasks runs, so a launch that old goes to no child once such a task ran,
  // also when OmO's notice of it was lost.
  const lapsing = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { idleHold: { claimMs: 60_000, notifyMs: 60_000, pollMs: 0 } },
  );
  const lapsingLog = new EventLog();
  await lapsing.start(lapsingLog.sink, { notices: true, taskTtlMs: 0 });
  try {
    const lapsingClient = lapsing.input.client;
    const lapsedParent = await lapsingClient.session.create({
      body: { title: "client lapsed parent" },
    });
    assert.ok(lapsedParent.data, JSON.stringify(lapsedParent.error));
    lapsing.observer.toolMetadata(lapsedParent.data.id, {
      backgroundTaskId: "bg_lapsed",
      agent: OmoAgentName.Explore,
      category: "quick",
      description: "lapsed task",
      prompt: "CLIENT_IDLE_HOLD",
    });
    const runnerParent = await lapsingClient.session.create({
      body: { title: "client runner parent" },
    });
    assert.ok(runnerParent.data, JSON.stringify(runnerParent.error));
    const runnerChild = await lapsingClient.session.create({
      body: { parentID: runnerParent.data.id, title: "[quick] runner task (@explore subagent)" },
    });
    assert.ok(runnerChild.data, JSON.stringify(runnerChild.error));
    const runner = { parent: runnerParent.data.id, child: runnerChild.data.id };
    lapsing.observer.toolMetadata(runner.parent, {
      sessionId: runner.child,
      backgroundTaskId: "bg_lapsing_runner",
    });
    const runnerTurn = lapsingLog.mark();
    await lapsingClient.session.promptAsync({
      path: { id: runner.child },
      body: { parts: text("CLIENT_IDLE_HOLD") },
    });
    await lapsingLog.until(idleOf(runner.child), "a held idle of OmO's running task", runnerTurn);
    const lapsedChild = await lapsingClient.session.create({
      body: { parentID: lapsedParent.data.id, title: "[quick] lapsed task (@explore subagent)" },
    });
    assert.ok(lapsedChild.data, JSON.stringify(lapsedChild.error));
    const lapsed = { parent: lapsedParent.data.id, child: lapsedChild.data.id };
    const lapsedTurn = lapsingLog.mark();
    await lapsingClient.session.promptAsync({
      path: { id: lapsed.child },
      body: { parts: text("CLIENT_IDLE_HOLD") },
    });
    await lapsingLog.until(idleOf(lapsed.child), "a held idle past its launch", lapsedTurn);
    assert.equal((await lapsingClient.session.abort({ path: { id: lapsed.child } })).data, false);
    await lapsingClient.session.promptAsync({
      path: { id: lapsed.parent },
      body: { noReply: true, parts: text(progress("lapsed task", "bg_twin_lapsed")) },
    });
    await lapsingLog.until(
      idleOf(lapsed.parent),
      "the parent's turn on a twin's notice",
      lapsedTurn,
    );
    assert.equal((await reports(lapsed)).length, 1);
    assert.equal((await lapsingClient.session.abort({ path: { id: runner.child } })).data, false);
    await lapsingClient.session.promptAsync({
      path: { id: runner.parent },
      body: { noReply: true, parts: text(progress("runner task", "bg_lapsing_runner")) },
    });
    await lapsingLog.until(idleOf(runner.parent), "the runner's parent's turn", runnerTurn);
  } finally {
    await lapsing.close();
  }

  // OmO starts a parent's tasks that share an agent, category and model in launch order, each with
  // its prompt, so a child takes the oldest launch titled as it whose prompt it started with, which
  // OmO may add to, as for a planning agent. A finished task's launch goes to no child, and OmO's
  // last notice keeps the launches it does not name, which OmO may have made since it built it.
  const launches = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0 });
  const launchTitle = "[quick] queued task (@explore subagent)";
  const queuedTitles = taskTitles(OmoAgentName.Explore, "queued task", "quick");
  const initiated = (taskText: string) => `${taskText}\n<!-- OMO_INTERNAL_INITIATOR -->`;
  launches.launched("parent", "bg_alpha", queuedTitles, "Find alpha.  ");
  launches.launched("parent", "bg_beta", queuedTitles, "Find beta.");
  launches.launched("parent", "bg_done", queuedTitles, "Find beta.");
  launches.launched(
    "parent",
    "bg_generated",
    taskTitles(OmoAgentName.Explore, "Look into it", undefined),
    "Look into it.",
  );
  launches.prompted(
    "parent",
    "<system-reminder>\n[BACKGROUND TASK CANCELLED]\n**ID:** `bg_done`\n**Description:** queued task\n\n**3 tasks still in progress.**\n</system-reminder>",
  );
  launches.prompted(
    "parent",
    "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n[ALL BACKGROUND TASKS COMPLETE]\n\n**Completed:**\n- `bg_old`: queued task\n</system-reminder>",
  );
  const firstPrompts = {
    beta: [launchTitle, "Find beta."],
    alpha: [launchTitle, "Find alpha.  \n\nAdditional requirements for this planning request:"],
    lateBeta: [launchTitle, "Find beta."],
    generated: ["explore background task (@explore subagent)", "Look into it."],
  } as const;
  const launchedIDs = Object.keys(firstPrompts);
  const parkedLaunches = Object.entries(firstPrompts).map(([id, [title, taskText]]) => {
    launches.adopt(id, "parent", title);
    launches.prompted(id, initiated(taskText));
    const parking = launches.park(id);
    assert.equal(launches.claim(id), true);
    return parking;
  });
  const heldLaunches = () => launchedIDs.filter((id) => launches.parked(id));
  const releases: [string, string, string[]][] = [
    ["queued task", "bg_alpha", ["beta", "lateBeta", "generated"]],
    ["queued task", "bg_beta", ["lateBeta", "generated"]],
    ["explore background task", "bg_generated", ["lateBeta"]],
    ["queued task", "bg_unknown", []],
  ];
  for (const [description, id, remaining] of releases) {
    launches.prompted("parent", progress(description, id));
    assert.deepEqual(heldLaunches(), remaining, id);
  }
  await Promise.all(parkedLaunches);

  // A retry session that OmO started before the next launch alike in title and prompt takes it,
  // and each child after the session the launch before its own; OmO's notice that names the retry
  // session gives all of those back, in order.
  const clones = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0 });
  for (const id of ["bg_c1", "bg_c2"]) clones.launched("parent", id, queuedTitles, "Clone it.");
  const cloneIDs = ["cloneRetry", "cloneOne", "cloneTwo"];
  for (const id of cloneIDs) {
    clones.adopt(id, "parent", launchTitle);
    clones.prompted(id, initiated("Clone it."));
  }
  clones.prompted(
    "parent",
    "<system-reminder>\n[BACKGROUND TASK RETRY SESSION READY]\n**ID:** `bg_failed`\n**Description:** queued task\n**Retry attempt:** 2\n**Retry session:** `cloneRetry`\n</system-reminder>",
  );
  const parkedClones = cloneIDs.map((id) => {
    const parking = clones.park(id);
    assert.equal(clones.claim(id), true);
    return parking;
  });
  const cloneReleases: [string, string[]][] = [
    ["bg_c1", ["cloneRetry", "cloneTwo"]],
    ["bg_failed", ["cloneTwo"]],
    ["bg_c2", []],
  ];
  for (const [id, remaining] of cloneReleases) {
    clones.prompted("parent", progress("queued task", id));
    assert.deepEqual(
      cloneIDs.filter((clone) => clones.parked(clone)),
      remaining,
      id,
    );
  }
  await Promise.all(parkedClones);

  // A launch a child gave back waits again from then, so one given back late still goes to a child.
  const regiven = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0, pollMs: 0 });
  regiven.expireLaunchesAfter(200);
  regiven.adopt("regivenRunner", "elsewhere", undefined);
  regiven.link("regivenRunner", "bg_runner");
  regiven.running("regivenRunner", true);
  for (const id of ["bg_r1", "bg_r2"]) regiven.launched("parent", id, queuedTitles, "Clone it.");
  for (const id of ["regivenRetry", "regivenOne"]) {
    regiven.adopt(id, "parent", launchTitle);
    regiven.prompted(id, initiated("Clone it."));
  }
  await new Promise((resolve) => {
    setTimeout(resolve, 300);
  });
  regiven.prompted(
    "parent",
    "<system-reminder>\n[BACKGROUND TASK RETRY SESSION READY]\n**ID:** `bg_failed`\n**Description:** queued task\n**Retry attempt:** 2\n**Retry session:** `regivenRetry`\n</system-reminder>",
  );
  const regivenOne = regiven.park("regivenOne");
  assert.equal(regiven.claim("regivenOne"), true);
  regiven.prompted("parent", progress("queued task", "bg_other"));
  assert.ok(regiven.parked("regivenOne"), "a launch given back late went to no child");
  regiven.prompted("parent", progress("queued task", "bg_r1"));
  assert.equal(regiven.parked("regivenOne"), false);
  await regivenOne;

  // OmO fails a task that waited past its limit only as it checks its queue, every 3 seconds while
  // one of its background tasks runs, so a launch that old goes to no child once a child running a
  // task OmO reported ran long enough after the launch's wait, in its first execution and until OmO
  // completed the task.
  const keepsLaunch = async (
    launchMs: number,
    pollMs: number,
    run: (holds: IdleHolds) => void,
  ): Promise<boolean> => {
    const holds = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0, pollMs });
    holds.expireLaunchesAfter(launchMs);
    holds.launched("parent", "bg_waiting", queuedTitles, "Wait long.");
    run(holds);
    holds.adopt("waiter", "parent", launchTitle);
    holds.prompted("waiter", initiated("Wait long."));
    const waiter = holds.park("waiter");
    assert.equal(holds.claim("waiter"), true);
    holds.prompted("parent", progress("queued task", "bg_other"));
    const kept = holds.parked("waiter");
    holds.stop();
    await waiter;
    return kept;
  };
  const runTask =
    (reported: boolean, ends: boolean) =>
    (holds: IdleHolds): void => {
      holds.adopt("runner", "elsewhere", undefined);
      if (reported) holds.link("runner", "bg_runner");
      else holds.synchronous("runner");
      holds.running("runner", true);
      if (ends) holds.running("runner", false);
    };
  const runnerParks: Promise<void>[] = [];
  const reportedRunner = (holds: IdleHolds): number => {
    holds.adopt("runner", "elsewhere", undefined);
    holds.link("runner", "bg_runner");
    const now = Date.now();
    holds.running("runner", true, now - 10_000);
    return now;
  };
  const ranAgain = (holds: IdleHolds): void => {
    const now = reportedRunner(holds);
    holds.running("runner", false, now - 5_000);
    holds.running("runner", true, now - 4_000);
  };
  const ranPastClaim = (holds: IdleHolds): void => {
    const now = reportedRunner(holds);
    runnerParks.push(holds.park("runner"));
    assert.equal(holds.claim("runner"), true);
    holds.running("runner", false, now + 60_000);
  };
  const launchChecks: [string, number, number, (holds: IdleHolds) => void, boolean][] = [
    ["no task of OmO's ran", 0, 0, () => undefined, true],
    ["only a synchronous task ran", 0, 0, runTask(false, true), true],
    ["OmO's task ran too briefly", 0, 60_000, runTask(true, true), true],
    ["OmO checked within the launch's wait", 60_000, 0, runTask(true, true), true],
    ["OmO's task runs", 0, 0, runTask(true, false), false],
    ["OmO's task ran", 0, 0, runTask(true, true), false],
    ["the child of OmO's task ran again", 0, 0, ranAgain, true],
    ["the child of OmO's task ran on past its claim", 0, 5_000, ranPastClaim, true],
  ];
  for (const [label, launchMs, pollMs, run, kept] of launchChecks)
    assert.equal(await keepsLaunch(launchMs, pollMs, run), kept, label);
  await Promise.all(runnerParks);

  // OmO may report a launch it stopped waiting for as its session starts, which still takes it.
  const tardy = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0 });
  tardy.adopt("early", "parent", launchTitle);
  tardy.prompted("early", initiated("Start early."));
  tardy.launched("parent", "bg_tardy", queuedTitles, "Start early.");
  const early = tardy.park("early");
  assert.equal(tardy.claim("early"), true);
  tardy.prompted("parent", progress("queued task", "bg_other"));
  assert.ok(tardy.parked("early"), "a child went by its description despite its launch");
  tardy.prompted("parent", progress("queued task", "bg_tardy"));
  assert.equal(tardy.parked("early"), false);
  await early;

  // OmO stops the tasks below a session through each task's session, so a stop drops the launches
  // of a child running a task OmO reported with the session's, and leaves those of other children.
  const tree = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0 });
  tree.adopt("task", "root", launchTitle);
  tree.link("task", "bg_task");
  tree.adopt("sync", "root", launchTitle);
  tree.synchronous("sync");
  const branches = ["root", "task", "sync"];
  for (const branch of branches)
    tree.launched(branch, `bg_${branch}_queued`, queuedTitles, "Stop it.");
  tree.stopped("root");
  const leaves = branches.map((branch) => {
    tree.adopt(`${branch}Leaf`, branch, launchTitle);
    tree.prompted(`${branch}Leaf`, initiated("Stop it."));
    const parking = tree.park(`${branch}Leaf`);
    assert.equal(tree.claim(`${branch}Leaf`), true);
    return parking;
  });
  for (const branch of branches) tree.prompted(branch, progress("queued task", "bg_other"));
  assert.deepEqual(
    branches.filter((branch) => tree.parked(`${branch}Leaf`)),
    ["sync"],
  );
  tree.prompted("sync", progress("queued task", "bg_sync_queued"));
  await Promise.all(leaves);

  // A busy parent reports idle until OmO's notices name every child OmO claimed under it.
  const owedParent = await context.session.get({ sessionID: (await create()).id });
  const owedStatus = (holds: IdleHolds) =>
    holds.status(owedParent, { type: SessionStatusKind.Busy }).type;
  const owing = new IdleHolds({ claimMs: 60_000, notifyMs: 60_000, minTaskMs: 0 });
  owing.adopt("first", owedParent.id, "first task (@explore subagent)");
  owing.adopt("second", owedParent.id, "second task (@explore subagent)");
  owing.notice(owedParent.id, "first");
  owing.notice(owedParent.id, "second");
  for (const interim of [progress("second task", "bg_second"), "CLIENT_MONITOR"]) {
    owing.prompted(owedParent.id, interim);
    assert.equal(owedStatus(owing), SessionStatusKind.Idle);
  }
  owing.prompted(owedParent.id, progress("first task", "bg_first"));
  assert.equal(owedStatus(owing), SessionStatusKind.Busy);

  // OmO sends a parent its notices in turn, each held back by the one before, so a notice restarts
  // the bound of a child OmO claimed and the parent's wait that it leaves.
  const pacing = new IdleHolds({ claimMs: 200, notifyMs: 400, minTaskMs: 0 });
  pacing.adopt("clock", "elsewhere", undefined);
  pacing.adopt("paced", owedParent.id, "paced task (@explore subagent)");
  const clock = pacing.park("clock");
  const paced = pacing.park("paced");
  assert.equal(pacing.claim("paced"), true);
  pacing.notice(owedParent.id, "paced");
  await clock;
  pacing.prompted(owedParent.id, progress("other task", "bg_other"));
  const later = new IdleHolds({ claimMs: 300, notifyMs: 1, minTaskMs: 0 });
  later.adopt("clock", "elsewhere", undefined);
  await later.park("clock");
  assert.ok(pacing.parked("paced"), "OmO's notice of another task restarted the child's bound");
  assert.equal(owedStatus(pacing), SessionStatusKind.Idle);
  await paced;

  // OmO sends a notice again within minutes, so the bridge forgets older ones.
  const remembering = new ClientSessionState();
  const forgetting = new ClientSessionState(0);
  for (const memory of [remembering, forgetting]) memory.noticed("parent", [notice], "admission");
  assert.equal(remembering.noticeID("parent", notice), "admission");
  assert.equal(forgetting.noticeID("parent", notice), undefined);

  // A call_omo_agent result names the task's session once OmO started it, which links the two, so
  // each of two children alike in title waits for the notice naming its own task.
  const agentTitle = "twin agent task (@explore subagent)";
  const agentResult = (taskID: string, sessionID: string) =>
    `Background agent task launched successfully.\n\nTask ID: ${taskID}\nSession ID: ${sessionID}\nDescription: twin agent task\nAgent: explore (subagent)\nStatus: running\n\nDo NOT call background_output now.`;
  type Owner = { readonly bridge: ReturnType<typeof createClientBridge>; readonly log: EventLog };
  const children = async (by: Owner, parentID: string, titled: string[]) =>
    await Promise.all(
      titled.map(async (title) => {
        const created = await by.bridge.input.client.session.create({ body: { parentID, title } });
        assert.ok(created.data, JSON.stringify(created.error));
        return created.data.id;
      }),
    );
  /** Holds each child's idle and claims it, as OmO does as it completes the child's task. */
  const claimAll = async (by: Owner, childIDs: readonly string[]) => {
    const holdingAll = by.log.mark();
    await Promise.all(
      childIDs.map(async (childID) => {
        await by.bridge.input.client.session.promptAsync({
          path: { id: childID },
          body: { parts: text("CLIENT_IDLE_HOLD") },
        });
        await by.log.until(idleOf(childID), "a child's held idle", holdingAll);
        assert.equal(
          (await by.bridge.input.client.session.abort({ path: { id: childID } })).data,
          false,
        );
      }),
    );
  };
  const sendNotice = async (by: Owner, parentID: string, noticeText: string) => {
    const sent = await by.bridge.input.client.session.promptAsync({
      path: { id: parentID },
      body: { noReply: true, parts: text(noticeText) },
    });
    assert.equal(sent.response.status, 204);
  };
  /** Sends OmO's notice, and waits for the parent's turn on the report of the child it released. */
  const releaseBy = async (by: Owner, parentID: string, noticeText: string) => {
    const released = by.log.mark();
    await sendNotice(by, parentID, noticeText);
    await by.log.until(idleOf(parentID), "the parent's turn on a released child", released);
  };
  const stillHeld = async (parentID: string, childID: string) => {
    assert.ok(isBusy(await context.session.get({ sessionID: childID })), `${childID} is held`);
    assert.deepEqual(await reports({ parent: parentID, child: childID }), []);
  };
  const reportCounts = async (parentID: string, childIDs: readonly string[]) =>
    await Promise.all(
      childIDs.map(async (child) => (await reports({ parent: parentID, child })).length),
    );
  const main: Owner = { bridge, log };
  const twinParent = await create();
  const agentTwins = await children(main, twinParent.id, [agentTitle, agentTitle]);
  const [twinOne = "", twinTwo = ""] = agentTwins;
  bridge.observer.toolResult(twinParent.id, "call_omo_agent", agentResult("bg_0000a001", twinOne));
  bridge.observer.toolResult(twinParent.id, "call_omo_agent", agentResult("bg_0000a002", twinTwo));
  await claimAll(main, agentTwins);
  await releaseBy(main, twinParent.id, progress("twin agent task", "bg_0000a001"));
  await stillHeld(twinParent.id, twinTwo);
  await releaseBy(main, twinParent.id, progress("twin agent task", "bg_0000a002"));
  assert.deepEqual(await reportCounts(twinParent.id, agentTwins), [1, 1]);

  // A result a closed instance's tool call reports reaches the bridge that starts next in its
  // directory before that bridge takes the child over, and links the child once it does. A link
  // the closed instance made itself goes with the child.
  const handing = createClientBridge(context, { emit: () => Promise.resolve() });
  const handingParent = await handing.input.client.session.create({
    body: { title: "client handed agent parent" },
  });
  assert.ok(handingParent.data, JSON.stringify(handingParent.error));
  const handedParent = handingParent.data.id;
  const handed = await children({ bridge: handing, log }, handedParent, [agentTitle, agentTitle]);
  const [linkedBefore = "", linkedAfter = ""] = handed;
  handing.observer.toolResult(
    handedParent,
    "call_omo_agent",
    agentResult("bg_0000b001", linkedBefore),
  );
  await handing.close();
  const takingOver = createClientBridge(
    context,
    { emit: () => Promise.resolve() },
    { successorMs: 0, idleHold: { claimMs: 60_000, notifyMs: 60_000 } },
  );
  try {
    handing.observer.toolResult(
      handedParent,
      "call_omo_agent",
      agentResult("bg_0000b002", linkedAfter),
    );
    const successor: Owner = { bridge: takingOver, log: new EventLog() };
    await takingOver.start(successor.log.sink);
    await claimAll(successor, handed);
    // A third task alike in title releases neither child.
    await sendNotice(successor, handedParent, progress("twin agent task", "bg_0000b003"));
    await releaseBy(successor, handedParent, progress("twin agent task", "bg_0000b001"));
    await stillHeld(handedParent, linkedAfter);
    await releaseBy(successor, handedParent, progress("twin agent task", "bg_0000b002"));
    assert.deepEqual(await reportCounts(handedParent, handed), [1, 1]);
  } finally {
    await takingOver.close();
  }

  // OmO names a task it requeued by its description and the failure's source, which only that
  // notice adds: another notice whose description reads the same concerns another task.
  const retryParent = await create();
  const retryChildren = await children(main, retryParent.id, [
    "[quick] retried task (@explore subagent)",
    "[quick] steady task (@explore subagent)",
  ]);
  const [requeued = "", steady = ""] = retryChildren;
  await claimAll(main, retryChildren);
  await sendNotice(
    main,
    retryParent.id,
    progress("retried task via session.error", "bg_unretried"),
  );
  await releaseBy(main, retryParent.id, progress("steady task", "bg_steady"));
  await stillHeld(retryParent.id, requeued);
  await releaseBy(
    main,
    retryParent.id,
    `<system-reminder>\n[BACKGROUND TASK RETRYING]\n**ID:** \`bg_retried\`\n**Description:** retried task via session.error\n- Failed session: \`${requeued}\`\n- Error: fixture overload\n\nThe task was re-queued on a fallback model after a retryable failure.\n</system-reminder>`,
  );
  assert.deepEqual(await reportCounts(retryParent.id, retryChildren), [1, 1]);
  assert.ok(
    !isBusy(await context.session.get({ sessionID: steady })),
    "the steady child's turn ended",
  );

  // OmO's contract drifts: a notice header this build does not know, a registry task OmO shapes
  // otherwise, and a continuation marker that does not parse. Each warns once, and changes nothing
  // else: the notice still releases the child of the task it names, retried and finished tasks
  // stay unremarked, and the marker notes no stop.
  const superseded = (taskID: string) =>
    `<system-reminder>\n[BACKGROUND TASK SUPERSEDED]\n**ID:** \`${taskID}\`\n**Description:** drifted task\n</system-reminder>`;
  assert.deepEqual(finishedTasks(superseded("bg_0000c001")), ["bg_0000c001"]);
  const driftParent = await create();
  const [drifted = ""] = await children(main, driftParent.id, [
    "[quick] drifted task (@explore subagent)",
  ]);
  bridge.observer.toolResult(driftParent.id, "call_omo_agent", agentResult("bg_0000c001", drifted));
  await claimAll(main, [drifted]);
  await sendNotice(main, driftParent.id, superseded("bg_0000c002"));
  await stillHeld(driftParent.id, drifted);
  await releaseBy(main, driftParent.id, superseded("bg_0000c001"));
  assert.deepEqual(await reportCounts(driftParent.id, [drifted]), [1]);
  const registryKey = "__omoBackgroundTaskRegistry";
  assert.equal(Reflect.get(globalThis, registryKey), undefined);
  const queuedAt = new Date();
  const registered = (fields: Readonly<Record<string, unknown>>) => () => ({
    parentSessionId: driftParent.id,
    queuedAt,
    status: "pending",
    attempts: [{ attemptNumber: 1 }],
    ...fields,
  });
  const activeTasks = new Map([
    [
      "bg_0000d001",
      registered({
        id: "bg_0000d001",
        status: "running",
        sessionId: drifted,
        attempts: [{ attemptNumber: 1 }, { attemptNumber: 2 }],
      }),
    ],
    ["bg_0000d002", registered({ id: "bg_0000d002", status: "completed" })],
    ["bg_0000d003", registered({ id: "bg_0000d003", queuedAt: queuedAt.toISOString() })],
    ["bg_0000d004", registered({ id: "bg_0000d004", attempts: [] })],
  ]);
  Reflect.set(globalThis, registryKey, { activeTasks });
  try {
    for (const taskID of activeTasks.keys())
      bridge.observer.toolResult(driftParent.id, "call_omo_agent", agentResult(taskID, "pending"));
  } finally {
    Reflect.deleteProperty(globalThis, registryKey);
  }
  const markers = join(context.location.directory, ".omo", "run-continuation");
  mkdirSync(markers, { recursive: true });
  const unmarked = [driftParent.id, (await create()).id];
  for (const sessionID of unmarked) {
    writeFileSync(
      join(markers, `${sessionID}.json`),
      JSON.stringify({ sessionID, sources: { stop: "stopped" } }),
    );
    bridge.observer.command(sessionID, "stop-continuation", 0);
    assert.equal(stoppedSince(context.location.directory, sessionID, 0), false);
  }
  // OmO's background_output names a task it has yet to start without a session or a prompt, and a
  // failed call_omo_agent launch has no launch sentence; neither is drift. Task metadata missing a
  // task's fields and a launch sentence naming a malformed task are, and change nothing else.
  const known = contractWarnings.length;
  bridge.observer.toolMetadata(driftParent.id, {
    backgroundTaskId: "bg_0000e001",
    agent: "explore",
    category: undefined,
    description: "pending task",
  });
  bridge.observer.toolResult(
    driftParent.id,
    "call_omo_agent",
    "Failed to launch background agent task: fixture failure",
  );
  assert.equal(contractWarnings.length, known);
  for (const sessionID of [driftParent.id, (await create()).id]) {
    bridge.observer.toolMetadata(sessionID, { backgroundTaskId: "bg_0000e002", agent: "explore" });
    bridge.observer.toolResult(sessionID, "call_omo_agent", agentResult("bg_drift", drifted));
  }
  assert.deepEqual(await reportCounts(driftParent.id, [drifted]), [1]);
  // A rejected request still answers 400 with the strict schema's message; the agent tuning probe's
  // rejection reported first.
  const refusedBody = { parts: [], fallbackModel: "fixture" };
  const refused = await client.session.promptAsync({
    path: { id: driftParent.id },
    body: refusedBody,
  });
  assert.equal(refused.response.status, 400);
  assert.deepEqual(refused.error, {
    name: ErrorName.BadRequest,
    data: { message: promptBody.safeParse(refusedBody).error?.message },
  });
  assert.deepEqual(
    contractWarnings.map(([message, details]) => [message, details]),
    [
      [
        "omsago: OmO's legacy request does not match what this build expects",
        {
          contract: "legacy request",
          operation: "POST /session/{id}/prompt_async",
          issues: [{ path: [], code: "unrecognized_keys" }],
        },
      ],
      [
        "omsago: OmO's background task registry layout does not match what this build expects",
        { contract: "background task registry layout", anchor: registryKey },
      ],
      [
        "omsago: OmO's background task notice header does not match what this build expects",
        { contract: "background task notice header", header: "[BACKGROUND TASK SUPERSEDED]" },
      ],
      [
        "omsago: OmO's background task registry does not match what this build expects",
        {
          contract: "background task registry",
          taskID: "bg_0000d003",
          fields: ["queuedAt"],
        },
      ],
      [
        "omsago: OmO's continuation marker does not match what this build expects",
        {
          contract: "continuation marker",
          path: join(markers, `${driftParent.id}.json`),
        },
      ],
      [
        "omsago: OmO's task metadata does not match what this build expects",
        { contract: "task metadata", anchor: "backgroundTaskId" },
      ],
      [
        "omsago: OmO's call_omo_agent result does not match what this build expects",
        {
          contract: "call_omo_agent result",
          anchor: "Background agent task launched successfully.",
        },
      ],
    ],
  );

  // A stored prompt whose markers are not a string list reads as having none. Its session still
  // reads and takes turns, and its title, generate and compaction requests run, warning once.
  const ignoredMetadata = "omsago: Ignoring stored metadata of an unexpected shape";
  const poisoned = await context.session.create({
    location: { directory: context.location.directory },
  });
  const drift: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (args[0] === ignoredMetadata) drift.push(args);
    else warn(...args);
  };
  try {
    const titled = log.mark();
    await context.session.prompt({
      sessionID: poisoned.id,
      text: "CLIENT_POISONED",
      resume: true,
      metadata: { [markerMetadata]: "oops" },
    });
    await context.session.wait({ sessionID: poisoned.id });
    await log.until(
      (event) =>
        event.type === LegacyEventType.SessionUpdated &&
        event.properties.info.id === poisoned.id &&
        event.properties.info.title === "omsago test",
      "the poisoned session's title",
      titled,
    );
    const userTexts = async () => {
      const page = await client.session.messages({ path: { id: poisoned.id } });
      assert.equal(page.response.status, 200, JSON.stringify(page.error));
      return page.data?.flatMap(({ info, parts }) =>
        info.role === MessageRole.User
          ? parts.flatMap((part) => (part.type === PartKind.Text ? [part.text] : []))
          : [],
      );
    };
    assert.deepEqual(await userTexts(), ["CLIENT_POISONED chat hook"]);
    const generated = await context.session.generate({
      sessionID: poisoned.id,
      prompt: "CLIENT_POISONED generate",
    });
    assert.equal(generated.text, "client boundary reply");
    await context.session.compact({ sessionID: poisoned.id });
    await context.session.wait({ sessionID: poisoned.id });
    await context.session.prompt({
      sessionID: poisoned.id,
      text: "CLIENT_POISONED again",
      resume: true,
    });
    await context.session.wait({ sessionID: poisoned.id });
    assert.equal((await userTexts())?.at(-1), "CLIENT_POISONED again chat hook");
    const records = await context.session.context({ sessionID: poisoned.id });
    assert.ok(
      records.some(
        (record) =>
          record.type === RecordType.Compaction && record.status === CompactionStatus.Completed,
      ),
      JSON.stringify(records),
    );
    const outcomes = records.flatMap((record) =>
      record.type === RecordType.Idle ? [record.outcome] : [],
    );
    assert.ok(
      outcomes.length > 0 && outcomes.every((outcome) => outcome === SessionOutcome.Succeeded),
    );
    // Stored overrides that no longer parse leave the turn and its requests without overrides.
    const overriding = new ClientSessionState();
    const stale = [
      {
        type: RecordType.User,
        id: "stale",
        time: { created: 1 },
        text: "stale",
        metadata: { [clientMetadata]: { variant: 1 } },
      },
    ] as const;
    const message = {
      id: "stale",
      sessionID: poisoned.id,
      role: MessageRole.User,
      time: { created: 1 },
    } as const;
    assert.equal(
      await overriding.variant(poisoned.id, async () => ({ records: stale, message })),
      undefined,
    );
    assert.deepEqual(overriding.take(poisoned.id), { overrides: undefined, message });
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(drift, [
    [ignoredMetadata, { sessionID: poisoned.id, key: markerMetadata }],
    [ignoredMetadata, { sessionID: poisoned.id, key: clientMetadata }],
  ]);
  await verifyReloadedState(context, log);
  return {
    turns: "passed",
    errors: "passed",
    cancellation: "passed",
    promptAbort: "passed",
    events: "passed",
    compaction: "passed",
    compactionCorrelation: "passed",
    compactionEvents: "passed",
    retry: "passed",
    variants: "passed",
    queuedOverrides: "passed",
    overridesAfterFailure: "passed",
    storedOverrides: "passed",
    rejectedSwitch: "passed",
    backgroundWait: "passed",
    idleHold: "passed",
    idleHoldContinue: "passed",
    idleHoldExpiry: "passed",
    idleHoldGoal: "passed",
    idleHoldUnmanaged: "passed",
    idleHoldYoung: "passed",
    idleHoldGoalless: "passed",
    parentNotice: "passed",
    repeatedNotice: "passed",
    noticeWake: "passed",
    siblingNotice: "passed",
    taskNotice: "passed",
    noticeMemory: "passed",
    noticeWait: "passed",
    noticePace: "passed",
    queuedTask: "passed",
    retiredLink: "passed",
    reloadedChild: "passed",
    reloadedWait: "passed",
    lapsedWait: "passed",
    reloadedNotice: "passed",
    agentResult: "passed",
    agentHandOff: "passed",
    retryNotice: "passed",
    contractDrift: "passed",
    poisonedHistory: "passed",
  } as const;
}
