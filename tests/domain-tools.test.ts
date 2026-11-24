import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { tool, type Hooks } from "@opencode-ai/plugin";
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool";
import { Agent } from "@opencode/schema/agent";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Effect } from "effect";
import { prepareTools, type LegacyObserver } from "../src/domains/tools.js";

type LegacyExecute = NonNullable<Hooks["tool"]>[string]["execute"];

async function prepareProgressTool(execute: LegacyExecute) {
  const directory = process.cwd();
  const host = { location: { directory, project: { directory } }, tool: { list: async () => [] } };
  const hooks: Hooks = {
    tool: { report: tool({ description: "Report progress.", args: {}, execute }) },
  };
  const observer: LegacyObserver = {
    toolMetadata: () => undefined,
    toolCall: () => undefined,
    toolResult: () => undefined,
    command: () => undefined,
  };
  // Exercise preparation with just the SDK capabilities used by this tool.
  const prepared: unknown = await Reflect.apply(prepareTools, undefined, [host, hooks, observer]);
  assert.ok(Array.isArray(prepared));
  const definition: unknown = prepared[0];
  assert.ok(
    typeof definition === "object" &&
      definition !== null &&
      "execute" in definition &&
      typeof definition.execute === "function",
  );
  const { execute: executePrepared } = definition;
  return async (call: Pick<ToolContext, "progress" | "signal">): Promise<unknown> => {
    const context: ToolContext = {
      ...call,
      id: CallID.make("fixture-call"),
      agent: Agent.ID.make("fixture"),
      sessionID: Session.ID.make("ses_fixture"),
      messageID: SessionMessage.ID.make("msg_fixture"),
    };
    const result: unknown = await Reflect.apply(executePrepared, definition, [{}, context]);
    return result;
  };
}

test.each(["success", "error", "cancellation"] as const)(
  "legacy execution (%s) observes host progress rejections without a process-wide rejection",
  async (outcome) => {
    const progressFailure = new Error("host progress defect");
    const executionFailure = new Error("legacy execution failed or was cancelled");
    const controller = new AbortController();
    const execute = await prepareProgressTool(async (_input, context) => {
      context.metadata({ title: "working" });
      // Give Bun a turn to report any unhandled progress rejection before execution completes.
      await setImmediate();
      if (outcome === "error") throw executionFailure;
      context.abort.throwIfAborted();
      return "done";
    });

    const result = execute({
      signal: controller.signal,
      progress: () => {
        if (outcome !== "cancellation") return Effect.runPromise(Effect.die(progressFailure));
        const interrupted = Effect.runPromise(Effect.never, { signal: controller.signal });
        controller.abort(executionFailure);
        return interrupted;
      },
    });

    const expected = outcome === "success" ? progressFailure : executionFailure;
    await assert.rejects(result, (error: unknown) => error === expected);
  },
);

test("legacy tool publishes its final result only after host progress settles", async () => {
  const progress = Promise.withResolvers<void>();
  const execute = await prepareProgressTool(async (_input, context) => {
    context.metadata({ title: "working" });
    return "done";
  });
  const order: string[] = [];

  const result = execute({
    signal: new AbortController().signal,
    progress: () => progress.promise,
  }).then((value) => {
    order.push("result");
    return value;
  });
  await setImmediate();
  order.push("progress");
  progress.resolve();

  expect(await result).toMatchObject({ output: "done" });
  expect(order).toEqual(["progress", "result"]);
});
