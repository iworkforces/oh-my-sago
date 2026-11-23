import assert from "node:assert/strict";
import type {
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
  SessionMessageAssistantTool,
} from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { Model } from "@opencode/schema/model";
import { Provider } from "@opencode/schema/provider";
import { Session } from "@opencode/schema/session";
import { createClientBridge } from "../../../src/client/index.js";
import {
  AssistantContentKind,
  PartKind,
  PromptFileSourceKind,
  RecordType,
  SessionOutcome,
  ToolContentKind,
  ToolRunStatus,
} from "../../../src/enums.js";
import { requestContext } from "../../../src/session/model.js";
import { testModel } from "../scripted-provider.js";

export async function verifySelectiveHistory(
  native: Plugin.Context,
  session: SessionInfo,
): Promise<void> {
  const touched = new Set<string>();
  const assertReads = (operation: string, expected: readonly string[]) => {
    assert.deepEqual(touched, new Set(expected), operation);
    touched.clear();
  };
  const fileUser = (id: string, created: number) =>
    ({
      type: RecordType.User,
      id,
      time: { created },
      text: id,
      files: [
        {
          source: { type: PromptFileSourceKind.Inline },
          mime: "text/plain",
          get data() {
            touched.add(`${id}:file`);
            return "YQ==";
          },
        },
      ],
    }) satisfies SessionMessageInfo;
  const toolReply = (id: string, created: number): SessionMessageAssistant => ({
    type: RecordType.Assistant,
    id,
    time: { created },
    agent: "reply-agent",
    model: testModel,
    content: [
      {
        type: AssistantContentKind.Tool,
        id: "call",
        name: "fixture-tool",
        time: { created, ran: created + 1, completed: created + 2 },
        get state(): SessionMessageAssistantTool["state"] {
          touched.add(`${id}:tool`);
          return {
            status: ToolRunStatus.Completed,
            input: { argument: "tool input" },
            content: [
              { type: ToolContentKind.Text, text: "tool output" },
              { type: ToolContentKind.File, mime: "text/plain", uri: "file:///result.txt" },
            ],
          };
        },
      },
    ],
  });
  const model = { providerID: "switched-provider", id: "switched-model" };
  const user = fileUser("latest-user", 11);
  const oldReply = { ...toolReply("old", 2), error: { type: "api", message: "original error" } };
  const middle = toolReply("middle-reply", 12);
  const reply = toolReply("reply", 16);
  const extraUsers = [
    { type: RecordType.Synthetic, id: "synthetic", time: { created: 7 }, text: "synthetic" },
    { type: RecordType.System, id: "system", time: { created: 8 }, text: "system" },
    {
      type: RecordType.Skill,
      id: "skill",
      time: { created: 9 },
      text: "skill",
      skill: "id",
      name: "skill",
    },
  ] satisfies SessionMessageInfo[];
  const earlier: SessionMessageInfo[] = [
    fileUser("old-user", 1),
    oldReply,
    { type: RecordType.Idle, id: "old-idle", time: { created: 5 }, outcome: SessionOutcome.Failed },
    {
      type: RecordType.AgentSwitched,
      id: "agent-switch",
      time: { created: 6 },
      agent: "switched-agent",
    },
    { type: RecordType.ModelSwitched, id: "model-switch", time: { created: 6 }, model },
    ...extraUsers,
    {
      type: RecordType.Idle,
      id: "orphan-idle",
      time: { created: 10 },
      outcome: SessionOutcome.Failed,
    },
  ];
  const rows: SessionMessageInfo[] = [
    ...earlier,
    user,
    middle,
    {
      type: RecordType.Idle,
      id: "middle-idle",
      time: { created: 15 },
      outcome: SessionOutcome.Interrupted,
    },
    reply,
    {
      type: RecordType.Idle,
      id: "reply-idle",
      time: { created: 19 },
      outcome: SessionOutcome.Succeeded,
    },
  ];
  const sessionID = Session.ID.make(session.id);
  const path = { id: sessionID };
  const nativeSession = {
    ...session,
    agent: "initial-agent",
    outcome: SessionOutcome.Succeeded,
  } as const;
  let visible = rows;
  const context = {
    ...native,
    session: {
      ...native.session,
      get: () => Promise.resolve(nativeSession),
      context: () => Promise.resolve(visible),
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
    const single = await client.message({ path: { ...path, messageID }, throwOnError: true });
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

  const request = {
    sessionID,
    model: {
      id: Model.ID.make(testModel.id),
      providerID: Provider.ID.make(testModel.providerID),
    },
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
      agent: "switched-agent",
      model: { providerID: model.providerID, modelID: model.id },
    });
    assert.deepEqual(message, find(latest.id).info);
  }
  visible = [oldReply];
  const { message: fallback } = await requestContext(context, request);
  assertReads("request context without a user", []);
  assert.deepEqual(fallback, {
    id: `${sessionID}:request`,
    sessionID,
    role: "user",
    time: { created: session.time.created },
    agent: nativeSession.agent,
    model: { providerID: testModel.providerID, modelID: testModel.id },
  });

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
}
