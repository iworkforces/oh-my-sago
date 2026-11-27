import assert from "node:assert/strict";
import { Message } from "@opencode/ai";
import type { SessionMessageInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { clientEvents } from "../../../src/client/events.js";
import type { createClientBridge } from "../../../src/client/index.js";
import { BackgroundWaits, IdleHolds, SessionRetries } from "../../../src/client/sessions.js";
import { raceAbort } from "../../../src/client/signal.js";
import { ClientSessionState } from "../../../src/client/state.js";
import { TodoLookupUnavailable } from "../../../src/client/todos.js";
import {
  AssistantContentKind,
  CompactionStatus,
  ContentKind,
  LegacyEventType,
  NativeTool,
  RecordType,
  TodoPriority,
  ToolRunStatus,
} from "../../../src/enums.js";
import { NativeSessionHook, NativeToolHook } from "../../../src/hooks.js";
import { EventLog, idleOf } from "./events.js";
import { todoStages } from "./model.js";
import { contractWarnings } from "./warnings.js";

type Bridge = ReturnType<typeof createClientBridge>;

const legacyTodos = (todos: (typeof todoStages)[keyof typeof todoStages]["todos"]) =>
  todos.map((todo) => ({ ...todo, priority: TodoPriority.Medium }));
const finalTodos = legacyTodos(todoStages.bothFinished.todos);

export function hasCompletedTodo(records: readonly SessionMessageInfo[]): boolean {
  return records.some(
    (record) =>
      record.type === RecordType.Assistant &&
      record.content.some(
        (part) =>
          part.type === AssistantContentKind.Tool &&
          part.name === NativeTool.TodoWrite &&
          part.state.status === ToolRunStatus.Completed,
      ),
  );
}

async function readTodos(bridge: Bridge, id: string): Promise<unknown> {
  const todos = await bridge.input.client.session.todo({ path: { id } });
  assert.equal(todos.response.status, 200, JSON.stringify(todos.error));
  return todos.data;
}

async function verifyCoalescedWrites(context: Plugin.Context, sessionID: string): Promise<void> {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = true;
  const events = clientEvents(
    {
      ...context,
      session: {
        ...context.session,
        async context(input, options) {
          const records = await context.session.context(input, options);
          if (hold && input.sessionID === sessionID && hasCompletedTodo(records)) {
            hold = false;
            entered.resolve();
            await release.promise;
          }
          return records;
        },
      },
    },
    new SessionRetries(),
    new BackgroundWaits(),
    new IdleHolds(),
    new ClientSessionState(),
  );
  const log = new EventLog();
  await events.start(log.sink);
  const options = { signal: AbortSignal.timeout(15_000) };
  const write = async (text: string) => {
    await context.session.prompt({ sessionID, text, resume: true }, options);
    await context.session.wait({ sessionID }, options);
  };
  const older = todoStages.firstActive;
  const newer = todoStages.bothFinished;
  try {
    await write(older.prompt);
    await raceAbort(options.signal, entered.promise);
    await write(newer.prompt);
    release.resolve();
    const updates = () =>
      log.since(0, sessionID).filter((event) => event.type === LegacyEventType.TodoUpdated);
    await log.until(
      (event) =>
        event.type === LegacyEventType.TodoUpdated &&
        event.properties.sessionID === sessionID &&
        event.properties.todos.every((todo) => todo.status === "completed"),
      "the newer todo update",
    );
    assert.deepEqual(
      updates().map((event) => event.properties.todos),
      [legacyTodos(newer.todos)],
    );
  } finally {
    release.resolve();
    await events.stop();
  }
}

export async function verifyTodos(context: Plugin.Context, bridge: Bridge): Promise<string> {
  const client = bridge.input.client;
  const log = new EventLog();
  await bridge.start(log.sink);
  const create = async () => {
    const response = await client.session.create({ body: { title: "client todos" } });
    assert.ok(response.data, JSON.stringify(response.error));
    return response.data.id;
  };
  const prompt = async (id: string, text: string) => {
    const mark = log.mark();
    const reply = await client.session.prompt({
      path: { id },
      body: { parts: [{ type: ContentKind.Text, text }] },
    });
    assert.ok(reply.data, JSON.stringify(reply.error));
    await log.until(idleOf(id), `idle after ${text}`, mark);
    return log.since(mark, id);
  };

  const id = await create();
  assert.deepEqual(await readTodos(bridge, id), []);
  const missing = await client.session.todo({ path: { id: "ses_missing" } });
  assert.equal(missing.response.status, 404, JSON.stringify(missing.error));
  await context.session.update({ sessionID: id, metadata: { "omsago.fixture.kept": true } });
  const stages = Object.values(todoStages);
  for (const [index, stage] of stages.entries()) {
    const written = await prompt(id, stage.prompt);
    const updates = written.filter((event) => event.type === LegacyEventType.TodoUpdated);
    const expected = legacyTodos(stage.todos);
    assert.deepEqual(
      updates.map((event) => event.properties),
      [{ sessionID: id, todos: expected }],
    );
    const types = written.map((event) => event.type);
    assert.ok(
      types.indexOf(LegacyEventType.TodoUpdated) < types.lastIndexOf(LegacyEventType.SessionIdle),
      JSON.stringify(types),
    );

    const records = await context.session.context({ sessionID: id });
    const writes = records.flatMap((record) =>
      record.type === RecordType.Assistant
        ? record.content.flatMap((part) =>
            part.type === AssistantContentKind.Tool && part.name === NativeTool.TodoWrite
              ? [part.state]
              : [],
          )
        : [],
    );
    const write = writes.at(-1);
    assert.equal(writes.length, index + 1, stage.prompt);
    assert.ok(write?.status === ToolRunStatus.Completed, JSON.stringify(write));
    assert.deepEqual(write.input, { todos: stage.todos }, stage.prompt);
    assert.deepEqual(write.metadata?.["todos"], stage.todos, stage.prompt);
    assert.deepEqual(await readTodos(bridge, id), expected, stage.prompt);
  }
  const metadata = (await context.session.get({ sessionID: id })).metadata;
  assert.deepEqual(metadata, { "omsago.fixture.kept": true });
  // A child starts without the parent's list.
  const child = await client.session.create({ body: { parentID: id, title: "client todo child" } });
  assert.ok(child.data, JSON.stringify(child.error));
  assert.deepEqual(await readTodos(bridge, child.data.id), []);

  const summarize = () =>
    client.session.summarize({
      path: { id },
      body: { providerID: "omsago-test", modelID: "scripted" },
    });
  const compaction = log.mark();
  const compacted = await summarize();
  assert.equal(compacted.data, true, JSON.stringify(compacted.error));
  await log.until(
    (event) => event.type === LegacyEventType.SessionCompacted && event.properties.sessionID === id,
    "session.compacted",
    compaction,
  );
  assert.deepEqual(await readTodos(bridge, id), finalTodos);
  const records = () => context.session.context({ sessionID: id });
  const first = (await records()).findLast((r) => r.type === RecordType.Compaction);
  assert.ok(first?.status === CompactionStatus.Completed);
  assert.ok((await prompt(id, "Continue.")).every((e) => e.type !== LegacyEventType.SessionError));
  const rejectedCompaction = await (async () => {
    await using cleanup = new AsyncDisposableStack();
    const registration = await context.session.hook(NativeSessionHook.Compaction, (event) => {
      if (event.sessionID === id) event.messages.push(Message.user("CLIENT_COMPACTION_FAILURE"));
    });
    cleanup.defer(registration.dispose);
    return await summarize();
  })();
  assert.equal(rejectedCompaction.response.status, 500);
  assert.match(JSON.stringify(rejectedCompaction.error), /did not match the required template/);
  const after = await records();
  const [effective, failed] = after.filter((r) => r.type === RecordType.Compaction);
  assert.ok(effective?.id === first.id && effective.status === CompactionStatus.Completed);
  assert.ok(failed?.status === CompactionStatus.Failed && failed.id !== first.id);
  assert.equal(hasCompletedTodo(after), false);
  assert.deepEqual(await readTodos(bridge, id), finalTodos);
  await prompt(id, todoStages.bothActive.prompt);
  assert.equal((await summarize()).data, true);
  const compactedAgain = await records();
  const latest = compactedAgain.findLast((r) => r.type === RecordType.Compaction);
  assert.ok(latest?.status === CompactionStatus.Completed && latest.id !== effective.id);
  assert.equal(hasCompletedTodo(compactedAgain), false);
  assert.deepEqual(await readTodos(bridge, id), legacyTodos(todoStages.bothActive.todos));

  const invalid = await create();
  const rejected = await prompt(invalid, "CLIENT_TODO_INVALID");
  assert.ok(rejected.every((event) => event.type !== LegacyEventType.TodoUpdated));
  assert.deepEqual(await readTodos(bridge, invalid), []);
  assert.equal(
    log.since(0).filter((event) => event.type === LegacyEventType.TodoUpdated).length,
    stages.length + 1,
  );

  const stale = await create();
  await prompt(stale, todoStages.bothFinished.prompt);
  await bridge.stop();
  // The native writer runs after the bridge's event observer has stopped.
  const missed = todoStages.bothActive;
  for (const sessionID of [stale, invalid]) {
    await context.session.prompt({ sessionID, text: missed.prompt, resume: true });
    await context.session.wait({ sessionID });
    assert.deepEqual(await readTodos(bridge, sessionID), legacyTodos(missed.todos), sessionID);
  }
  await context.session.prompt({ sessionID: stale, text: "CLIENT_TODO_INVALID", resume: true });
  await context.session.wait({ sessionID: stale });
  assert.deepEqual(await readTodos(bridge, stale), legacyTodos(missed.todos));

  await using clear = new AsyncDisposableStack();
  clear.defer(
    (
      await context.tool.hook(NativeToolHook.ExecuteBefore, (event) => {
        if (event.sessionID === stale && event.tool === NativeTool.TodoWrite)
          event.input = { todos: [] };
      })
    ).dispose,
  );
  await context.session.prompt({ sessionID: stale, text: missed.prompt, resume: true });
  await context.session.wait({ sessionID: stale });
  assert.deepEqual(await readTodos(bridge, stale), []);
  await verifyCoalescedWrites(context, await create());
  // The host's description lacks the passages of OmO's pinned one that the bridge corrects, which
  // every request offering todowrite shows and the bridge reports once.
  assert.deepEqual(contractWarnings, [
    [
      "omsago: OmO's todowrite description does not match what this build expects",
      {
        contract: "todowrite description",
        missing:
          "\n- `priority`: string, one of `high`, `medium`, `low`\n\n`priority` is a string field. Never send numeric priorities such as `0`, `1`, `2`, or labels such as `P0`, `P1`, `P2`.",
      },
    ],
  ]);
  return id;
}

export async function verifyRestoredTodos(bridge: Bridge, prompt: string): Promise<void> {
  const [id, expected] = z
    .tuple([z.string().min(1), z.enum(["active", "empty", "unknown"]).optional()])
    .parse(prompt.split(/\s+/));
  if (expected === "unknown") {
    await assert.rejects(bridge.input.client.session.todo({ path: { id } }), TodoLookupUnavailable);
    return;
  }
  const todos = expected === "active" ? legacyTodos(todoStages.bothActive.todos) : finalTodos;
  assert.deepEqual(await readTodos(bridge, id), expected === "empty" ? [] : todos);
}
