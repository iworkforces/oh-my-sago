import assert from "node:assert/strict";
import { Plugin } from "@opencode/plugin";
import { createClientBridge } from "../../../src/client/index.js";
import { raceAbort } from "../../../src/client/signal.js";
import { TodoLookupUnavailable } from "../../../src/client/todos.js";
import {
  CompactionStatus,
  LegacyEventType,
  NativeTool,
  RecordType,
  TodoPriority,
  TodoStatus,
} from "../../../src/enums.js";
import { NativeSessionHook } from "../../../src/hooks.js";
import { qualification } from "../../../src/qualification.js";
import { toastHandlers, toastRpc } from "../../../src/toast.js";
import { compactionOf, EventLog } from "../client-plugin/events.js";
import { hasCompletedTodo } from "../client-plugin/todos.js";
import { answer, scriptedProvider } from "../scripted-provider.js";

const todos = [{ content: "retain the precomputed todo", status: TodoStatus.InProgress }];
const laterTodos = [
  { content: "write another todo after precompute", status: TodoStatus.Completed },
];
const summary = "## Objective\n- precomputed summary receipt";
const marker = "fixture-compaction-request";

export default Plugin.define({
  id: "fixture-todo-precompute",
  async setup(context) {
    await using cleanup = new AsyncDisposableStack();
    let target: string | undefined;
    let summaryCalls = 0;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const provider = scriptedProvider(async (request) => {
      if (request.prompt.some((part) => part.role === "system" && part.content.includes(marker))) {
        assert.equal(
          ++summaryCalls,
          1,
          "a synchronous summary must not replace the background one",
        );
        entered.resolve();
        await raceAbort(request.abortSignal ?? AbortSignal.timeout(15_000), release.promise);
        return answer(summary);
      }
      const last = request.prompt.findLast((part) => part.role === "user" || part.role === "tool");
      const text =
        last?.role === "user" ? last.content.find((part) => part.type === "text")?.text : undefined;
      if (text === "fixture todo" || text === "fixture later todo") {
        return {
          ...answer(""),
          content: [
            {
              type: "tool-call",
              toolCallId:
                text === "fixture todo" ? "fixture-precomputed-todo" : "fixture-later-todo",
              toolName: NativeTool.TodoWrite,
              input: JSON.stringify({ todos: text === "fixture todo" ? todos : laterTodos }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
        };
      }
      const response = answer("fixture reply");
      if (text === "fixture anchor") {
        return {
          ...response,
          usage: {
            ...response.usage,
            inputTokens: { total: 145_000, noCache: 145_000, cacheRead: 0, cacheWrite: 0 },
          },
        };
      }
      return response;
    });
    const disposeProvider = await provider.setup(context);
    if (disposeProvider !== undefined) cleanup.defer(disposeProvider);
    const toast = await context.rpc.register(
      toastRpc,
      toastHandlers(() => ({
        ...qualification(context.app.version),
        unrouted: [],
        phase: "started",
      })),
    );
    cleanup.defer(toast.dispose);
    const bridge = createClientBridge(context, toast.events);
    cleanup.defer(bridge.close);
    cleanup.defer(
      (
        await context.session.hook(NativeSessionHook.Compaction, async (event) => {
          if (event.sessionID !== target) return;
          const records = await context.session.context({ sessionID: event.sessionID });
          assert.equal(
            records.some(
              (record) =>
                record.type === RecordType.Compaction && record.status === CompactionStatus.Running,
            ),
            false,
          );
          event.system.push({ type: "text", text: marker });
        })
      ).dispose,
    );
    const verify = async (
      sessionID: string,
      expected: readonly { content: string; status: TodoStatus }[] = todos,
    ) => {
      const result = await bridge.input.client.session.todo({ path: { id: sessionID } });
      assert.deepEqual(
        result.data,
        expected.map((todo) => ({ ...todo, priority: TodoPriority.Medium })),
      );
    };
    cleanup.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: "fixture-precomputed-todo",
            async execute(event) {
              const existing = event.prompt.text.trim();
              const late = existing === "with later write";
              if (existing !== "" && !late) {
                await verify(existing);
                return;
              }
              const id = event.sessionID;
              target = id;
              const log = new EventLog();
              await bridge.start(log.sink);
              const compactions: readonly string[] = [
                LegacyEventType.SessionCompactionStarted,
                LegacyEventType.SessionCompactionEnded,
                LegacyEventType.SessionCompacted,
              ];
              const options = { signal: AbortSignal.timeout(15_000) };
              const prompt = async (text: string) => {
                await context.session.prompt({ sessionID: id, text, resume: true }, options);
                await context.session.wait({ sessionID: id }, options);
              };
              try {
                await prompt("fixture todo");
                await verify(id);
                await prompt("fixture anchor");
                await raceAbort(options.signal, entered.promise);
                await log.until(
                  compactionOf(LegacyEventType.SessionCompactionEnded, id),
                  "the end of the background request while its summary is still written",
                );
                const before = await context.session.context({ sessionID: id }, options);
                const anchor = before.findLast((record) => record.type === RecordType.Assistant);
                assert.ok(anchor?.tokens?.input === 145_000, JSON.stringify(anchor));
                assert.equal(hasCompletedTodo(before), true);
                if (late) {
                  await prompt("fixture later todo");
                  await verify(id, laterTodos);
                }
                release.resolve();
                await context.session.compact({ sessionID: id }, options);
                await context.session.wait({ sessionID: id }, options);
                const after = await context.session.context({ sessionID: id }, options);
                const compacted = after.findLast((record) => record.type === RecordType.Compaction);
                assert.ok(
                  compacted?.status === CompactionStatus.Completed,
                  JSON.stringify(compacted),
                );
                assert.equal(compacted.summary, summary);
                assert.equal(compacted.reason, "manual");
                assert.equal(compacted.metadata?.["keepID"], anchor.id);
                assert.equal(hasCompletedTodo(after), false);
                assert.equal(summaryCalls, 1);
                if (late) {
                  await assert.rejects(
                    bridge.input.client.session.todo({ path: { id } }),
                    TodoLookupUnavailable,
                  );
                  await prompt("fixture later todo");
                  await verify(id, laterTodos);
                } else
                  await assert.doesNotReject(
                    verify(id),
                    `consumed one background summary: anchor=${anchor.id} boundary=${compacted.id}; no visible TodoWrite`,
                  );
                await log.until(
                  compactionOf(LegacyEventType.SessionCompacted, id),
                  "the compaction itself",
                );
                assert.deepEqual(
                  log
                    .since(0, id)
                    .map(({ type }) => type)
                    .filter((type) => compactions.includes(type)),
                  [
                    LegacyEventType.SessionCompactionEnded,
                    LegacyEventType.SessionCompactionStarted,
                    LegacyEventType.SessionCompacted,
                  ],
                );
                await context.session.update({
                  sessionID: id,
                  metadata: { "omsago.fixture": { todoSession: id } },
                });
              } finally {
                release.resolve();
              }
            },
          });
        })
      ).dispose,
    );
    const owned = cleanup.move();
    return () => owned.disposeAsync();
  },
});
