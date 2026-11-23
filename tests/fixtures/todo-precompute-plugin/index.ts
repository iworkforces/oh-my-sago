import assert from "node:assert/strict";
import { Plugin } from "@opencode/plugin";
import { createClientBridge } from "../../../src/client/index.js";
import { raceAbort } from "../../../src/client/signal.js";
import { CompactionStatus, NativeTool, RecordType } from "../../../src/enums.js";
import { toastRpc } from "../../../src/toast.js";
import { hasCompletedTodo } from "../client-plugin/todos.js";
import { answer, scriptedProvider } from "../scripted-provider.js";

const todos = [{ content: "retain the precomputed todo", status: "in_progress" }];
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
      if (
        last?.role === "user" &&
        last.content.some((part) => part.type === "text" && part.text === "fixture todo")
      ) {
        return {
          ...answer(""),
          content: [
            {
              type: "tool-call",
              toolCallId: "fixture-precomputed-todo",
              toolName: NativeTool.TodoWrite,
              input: JSON.stringify({ todos }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
        };
      }
      const response = answer("fixture reply");
      if (
        last?.role === "user" &&
        last.content.some((part) => part.type === "text" && part.text === "fixture anchor")
      ) {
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
    const toast = await context.rpc.register(toastRpc, {});
    cleanup.defer(toast.dispose);
    const bridge = createClientBridge(context, toast.events);
    cleanup.defer(bridge.close);
    cleanup.defer(
      (
        await context.session.hook("compaction", async (event) => {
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
    const verify = async (sessionID: string) => {
      const result = await bridge.input.client.session.todo({ path: { id: sessionID } });
      assert.deepEqual(
        result.data,
        todos.map((todo) => ({ ...todo, priority: "medium" })),
      );
    };
    cleanup.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: "fixture-precomputed-todo",
            async execute(event) {
              const existing = event.prompt.text.trim();
              if (existing !== "") {
                await verify(existing);
                return;
              }
              const id = event.sessionID;
              target = id;
              await bridge.start({});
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
                const before = await context.session.context({ sessionID: id }, options);
                const anchor = before.findLast((record) => record.type === RecordType.Assistant);
                assert.ok(anchor?.tokens?.input === 145_000, JSON.stringify(anchor));
                assert.equal(hasCompletedTodo(before), true);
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
                assert.equal(compacted.metadata?.["keepID"], anchor.id);
                assert.equal(hasCompletedTodo(after), false);
                assert.equal(summaryCalls, 1);
                await assert.doesNotReject(
                  verify(id),
                  `consumed one background summary: anchor=${anchor.id} boundary=${compacted.id}; no visible TodoWrite`,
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
