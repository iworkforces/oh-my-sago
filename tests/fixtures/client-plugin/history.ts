import assert from "node:assert/strict";
import type { SessionInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import type { UserMessage } from "@opencode-ai/sdk";
import { Agent } from "@opencode/schema/agent";
import { Model } from "@opencode/schema/model";
import { Provider } from "@opencode/schema/provider";
import { Session } from "@opencode/schema/session";
import { createClientBridge } from "../../../src/client/index.js";
import { clientMetadata } from "../../../src/client/state.js";
import { MessageRole, PartKind, SessionOutcome } from "../../../src/enums.js";
import { requestContext, resolveSwitch } from "../../../src/session/model.js";
import { testModel } from "../scripted-provider.js";
import { historyRecords, type StoredTurn, storedTurns } from "./history-records.js";

export async function verifySelectiveHistory(
  native: Plugin.Context,
  session: SessionInfo,
): Promise<void> {
  const { assertReads, user, oldReply, middle, reply, extraUsers, earlier, rows, appended } =
    historyRecords();
  const sessionID = Session.ID.make(session.id);
  const path = { id: sessionID };
  const nativeSession = {
    ...session,
    agent: "initial-agent",
    outcome: SessionOutcome.Succeeded,
  } as const;
  let visible = rows;
  let contextReads = 0;
  const context = {
    ...native,
    session: {
      ...native.session,
      get: (input, options) =>
        input.sessionID === sessionID
          ? Promise.resolve(nativeSession)
          : native.session.get(input, options),
      context: () => {
        contextReads++;
        return Promise.resolve(visible);
      },
      prompt({ id, text }) {
        assert.equal(id, user.id);
        const { time, type } = user;
        return Promise.resolve({ id, sessionID, type, time, payload: { text }, delivery: "queue" });
      },
      wait() {
        visible = rows;
        return Promise.resolve();
      },
    },
  } satisfies Plugin.Context;
  const allReads = [
    "old-user:file",
    "latest-user:file",
    ...[oldReply, middle, reply].map(({ id }) => `${id}:tool`),
  ];
  const identity = { sessionID, messageID: reply.id };
  const resultFile = { type: "file", mime: "text/plain", url: "file:///result.txt" };
  const replyParts = [
    {
      ...identity,
      id: "reply:tool:call",
      type: "tool",
      callID: "call",
      tool: "fixture-tool",
      state: {
        status: "completed",
        input: { argument: "tool input" },
        output: "tool output",
        title: "fixture-tool",
        metadata: {},
        time: { start: 17, end: 18 },
        attachments: [{ ...identity, ...resultFile, id: "call:file:1" }],
      },
    },
  ];

  await using cleanup = new AsyncDisposableStack();
  const bridge = createClientBridge(context, { emit: () => assert.fail("unexpected toast") });
  cleanup.defer(bridge.close);
  const client = bridge.input.client.session;
  const full = await client.messages({ path, throwOnError: true });
  assertReads("unrestricted history", allReads);
  assert.equal(full.response.headers.get("x-next-cursor"), null);
  assert.equal(
    full.data.map(({ info }) => info.id).join(),
    "old-user,old,synthetic,system,skill,orphan-idle,latest-user,middle-reply,reply",
  );
  const find = (id: string) => {
    const message = full.data.find(({ info }) => info.id === id);
    assert.ok(message, id);
    return message;
  };
  const assistant = (id: string) => {
    const { info } = find(id);
    assert.equal(info.role, "assistant");
    return info;
  };
  const orphan = assistant("orphan-idle");
  assert.deepEqual(find("orphan-idle").parts, []);
  assert.deepEqual([orphan.parentID, assistant(middle.id).parentID], ["skill", user.id]);
  assert.deepEqual(
    [assistant(oldReply.id).error, orphan.error, assistant(middle.id).error],
    [
      { name: "APIError", data: { message: "original error", isRetryable: false } },
      { name: "UnknownError", data: { message: "Session failed" } },
      { name: "MessageAbortedError", data: { message: "Session interrupted" } },
    ],
  );
  assert.deepEqual(find(reply.id).parts, replyParts);
  assert.deepEqual(find(user.id).parts[1], {
    id: "latest-user:file:0",
    sessionID,
    messageID: user.id,
    type: "file",
    mime: "text/plain",
    url: "data:text/plain;base64,YQ==",
  });

  for (const [messageID, reads] of [
    [user.id, ["latest-user:file"]],
    [reply.id, [`${reply.id}:tool`]],
    ["orphan-idle", []],
  ] as const) {
    const query = { directory: native.location.directory, limit: 0, before: "not a cursor" };
    const single = await client.message({
      path: { ...path, messageID },
      query,
      throwOnError: true,
    });
    assertReads(`message lookup: ${messageID}`, reads);
    assert.deepEqual(single.data, find(messageID));
  }
  for (const [limit, reads] of [
    [4, ["latest-user:file", `${middle.id}:tool`, `${reply.id}:tool`]],
    [0, []],
    [99, allReads],
  ] as const) {
    const tail = await client.messages({ path, query: { limit }, throwOnError: true });
    assertReads(`history limit: ${limit}`, reads);
    assert.deepEqual(tail.data, full.data.slice(Math.max(0, full.data.length - limit)));
    if (limit === 0 || limit >= full.data.length)
      assert.equal(tail.response.headers.get("x-next-cursor"), null);
  }
  const missing = await client.message({ path: { ...path, messageID: "model-switch" } });
  assertReads("discarded message lookup", []);
  assert.equal(missing.response.status, 404);
  assert.deepEqual(missing.error, {
    name: "NotFoundError",
    data: { message: "Message model-switch was not found" },
  });
  for (const limit of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await client.messages({ path, query: { limit } })).response.status, 400);
    assertReads(`invalid limit: ${limit}`, []);
  }

  // Use the same variable-shaped query as OmO: the legacy SDK declaration omits before.
  const latestPage = await client.messages({ path, query: { limit: 3 }, throwOnError: true });
  assertReads("latest history page", ["latest-user:file", "middle-reply:tool", "reply:tool"]);
  assert.deepEqual(latestPage.data, full.data.slice(6));
  const before = latestPage.response.headers.get("x-next-cursor");
  assert.ok(before !== null && before !== "", "latest history page did not return x-next-cursor");

  // Append a projected record after the cursor was issued. Older pages must not shift.
  visible = [...rows, appended];
  const query = { limit: 3, before };
  const readsBeforePage = contextReads;
  const middlePage = await client.messages({ path, query, throwOnError: true });
  assert.equal(contextReads, readsBeforePage + 1);
  assertReads("middle history page after append", []);
  assert.deepEqual(middlePage.data, full.data.slice(3, 6));
  const older = middlePage.response.headers.get("x-next-cursor");
  assert.ok(older !== null && older !== "", "middle history page did not return x-next-cursor");

  const oldestQuery = { limit: 3, before: older };
  const oldest = await client.messages({ path, query: oldestQuery, throwOnError: true });
  assertReads("oldest history page", ["old-user:file", "old:tool"]);
  assert.deepEqual(oldest.data, full.data.slice(0, 3));
  assert.equal(oldest.response.headers.get("x-next-cursor"), null);

  const zeroQuery = { limit: 0, before };
  const readsBeforeZero = contextReads;
  const zero = await client.messages({ path, query: zeroQuery, throwOnError: true });
  assertReads("zero limit with a cursor", []);
  assert.deepEqual(zero.data, []);
  assert.equal(zero.response.headers.get("x-next-cursor"), null);
  assert.equal(contextReads, readsBeforeZero);

  const malformed = { limit: 3, before: "not a cursor" };
  assert.equal((await client.messages({ path, query: malformed })).response.status, 400);
  const withoutLimit = { directory: native.location.directory, before };
  assert.equal((await client.messages({ path, query: withoutLimit })).response.status, 400);
  assertReads("invalid cursor queries", []);

  visible = [appended];
  const readsBeforeStale = contextReads;
  const staleZero = await client.messages({ path, query: zeroQuery, throwOnError: true });
  assert.deepEqual(staleZero.data, []);
  const malformedZero = { limit: 0, before: "not a cursor" };
  assert.equal((await client.messages({ path, query: malformedZero })).response.status, 400);
  assert.equal(
    (await client.messages({ path: { id: Session.ID.create() }, query: zeroQuery })).response
      .status,
    404,
  );
  assert.equal(contextReads, readsBeforeStale);
  assert.equal((await client.messages({ path, query })).response.status, 400);
  assertReads("cursor no longer in native context", []);

  const request = {
    sessionID,
    agent: Agent.ID.make("request-agent"),
    model: {
      id: Model.ID.make(testModel.id),
      providerID: Provider.ID.make(testModel.providerID),
    },
  };
  // The message names the request's agent and model, which the history may not record.
  const requested = {
    agent: request.agent,
    model: { providerID: testModel.providerID, modelID: testModel.id },
  };
  for (const latest of [...extraUsers, user]) {
    visible = latest === user ? rows : rows.slice(0, rows.indexOf(latest) + 1);
    const { message } = await requestContext(context, request);
    assertReads(`request context: ${latest.id}`, []);
    assert.deepEqual(message, {
      id: latest.id,
      sessionID,
      role: "user",
      time: latest.time,
      ...requested,
    });
    assert.deepEqual(message, { ...find(latest.id).info, ...requested });
  }
  visible = [oldReply];
  const { message: fallback } = await requestContext(context, request);
  assertReads("request context without a user", []);
  assert.deepEqual(fallback, {
    id: `${sessionID}:request`,
    sessionID,
    role: "user",
    time: { created: session.time.created },
    ...requested,
  });

  // A model the enabled list omits, as a model-resolve hook can redirect a turn to one, runs on the
  // names and variant the request carries. An unlisted provider and an explicit switch stay unknown.
  const redirected = {
    ...request,
    model: {
      ...request.model,
      id: Model.ID.make("missing"),
      variant: Model.VariantID.make("high"),
    },
  };
  const unlisted = await requestContext(context, redirected);
  assert.deepEqual(
    [unlisted.model.providerID, unlisted.model.id, unlisted.provider.info.id],
    [testModel.providerID, "missing", testModel.providerID],
  );
  assert.deepEqual(unlisted.message.model, {
    providerID: testModel.providerID,
    modelID: "missing",
  });
  assert.equal(Reflect.get(unlisted.message, "variant"), "high");
  assert.equal(unlisted.model.capabilities.reasoning, true);
  await assert.rejects(
    requestContext(context, {
      ...redirected,
      model: { ...redirected.model, providerID: Provider.ID.make("not-a-provider") },
    }),
    { status: 404, message: "Unknown model not-a-provider/missing" },
  );
  await assert.rejects(
    resolveSwitch(context, sessionID, {
      model: { providerID: testModel.providerID, id: "missing" },
    }),
    { status: 404, message: `Unknown model ${testModel.providerID}/missing` },
  );
  assertReads("request context for an unlisted model", []);

  // The newly admitted user and its replies are visible only after the native wait.
  visible = earlier;
  const sync = await client.prompt({
    path,
    body: { messageID: user.id, parts: [{ type: PartKind.Text, text: user.text }] },
    throwOnError: true,
  });
  assertReads("synchronous reply", [`${reply.id}:tool`]);
  assert.deepEqual([sync.data.info.id, sync.data.info.parentID], [reply.id, user.id]);
  assert.deepEqual(sync.data.parts, replyParts);

  // Each stored prompt shows the `system` and `tools` it carried, exactly, and nothing of its
  // neighbors', its provider options or a value that does not parse, on every read path. Reading
  // never changes the records, and the damaged value is reported once.
  const turns = storedTurns();
  const stored = turns.flatMap((turn) => [turn.user, turn.reply]);
  const untouched = structuredClone(stored);
  const shownBy = ({ user: { id, time }, shown, variant }: StoredTurn) => {
    const named = variant ?? nativeSession.model?.variant;
    return {
      id,
      sessionID,
      time,
      role: MessageRole.User,
      agent: nativeSession.agent,
      model: {
        providerID: nativeSession.model?.providerID ?? "",
        modelID: nativeSession.model?.id ?? "",
      },
      ...(named === undefined ? {} : { variant: named }),
      ...shown,
    };
  };
  const ignored = "omsago: Ignoring stored metadata of an unexpected shape";
  const warned: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (args[0] === ignored) warned.push(args);
    else warn(...args);
  };
  try {
    visible = stored;
    const all = await client.messages({ path, throwOnError: true });
    assert.deepEqual(
      all.data.flatMap(({ info }) => (info.role === MessageRole.User ? [info] : [])),
      turns.map(shownBy),
    );
    assert.ok(
      all.data.every(
        ({ info }) => info.role === MessageRole.User || !("system" in info || "tools" in info),
      ),
      "only user messages carry overrides",
    );
    const walked: typeof all.data = [];
    for (let cursor: string | null | undefined; cursor !== null;) {
      const pageQuery = { limit: 3, before: cursor ?? undefined };
      const page = await client.messages({ path, query: pageQuery, throwOnError: true });
      walked.unshift(...page.data);
      cursor = page.response.headers.get("x-next-cursor");
    }
    assert.deepEqual(walked, all.data);
    for (const turn of turns) {
      const one = await client.message({
        path: { ...path, messageID: turn.user.id },
        throwOnError: true,
      });
      assert.deepEqual(
        one.data,
        all.data.find(({ info }) => info.id === turn.user.id),
      );
    }
    const latest: UserMessage[] = [];
    for (const [index, turn] of turns.entries()) {
      visible = stored.slice(0, 2 * index + 1);
      const { message } = await requestContext(context, request);
      // The request's own variant and model win, so a stored variant never reaches this message.
      assert.deepEqual(message, {
        id: turn.user.id,
        sessionID,
        role: MessageRole.User,
        time: turn.user.time,
        ...requested,
        ...turn.shown,
      });
      latest.push(message);
    }
    // Messages the reads returned share nothing with the stored records.
    for (const { tools } of latest)
      if (tools !== undefined) tools["write"] = tools["write"] !== true;
    assert.deepEqual(stored, untouched);
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(warned, [[ignored, { sessionID: session.id, key: clientMetadata }]]);
}
