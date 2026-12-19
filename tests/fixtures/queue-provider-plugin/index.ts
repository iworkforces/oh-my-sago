import { basename } from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  ContentKind,
  MessageRole,
  NativeTool,
  OmoAgentName,
  TodoStatus,
} from "../../../src/enums.js";
import type { JsonRecord } from "../../../src/domains/value.js";
import { aborted, answer, type Script, scriptedProvider } from "../scripted-provider.js";
import { verifyAdmissionRecovery, verifyLongQueueSurvivesPolls } from "./checks.js";

export const queueFixture = {
  reserve: "Reserve the OmO queue slot",
  launch: "Queue the deferred OmO child",
  control: "Hold the pending entry in the other location",
  controlLocation: "second",
  deferred: "Inspect the deferred entry",
  unrelated: "Work on the independent entry",
  blockerChild: "OMSAGO_QUEUE_BLOCKER",
  deferredChild: "OMSAGO_QUEUE_DEFERRED",
} as const;

function call(id: string, toolName: string, input: JsonRecord): Awaited<ReturnType<Script>> {
  return {
    ...answer(""),
    content: [
      { type: ContentKind.ToolCall, toolCallId: id, toolName, input: JSON.stringify(input) },
    ],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
}

function todoWrite(status: typeof TodoStatus.Pending | typeof TodoStatus.InProgress) {
  return call(`queue-todo-${status}`, NativeTool.TodoWrite, {
    todos: [
      { content: queueFixture.deferred, status },
      { content: queueFixture.unrelated, status: TodoStatus.InProgress },
    ],
  });
}

export default Plugin.define({
  id: "omsago-queue-fixture",
  async setup(context) {
    const blockerEntered = Promise.withResolvers<void>();
    const blockerRelease = Promise.withResolvers<void>();
    const deferredEntered = Promise.withResolvers<void>();
    const provider = scriptedProvider(async (request) => {
      const allText = request.prompt
        .flatMap((message) => (message.role === MessageRole.User ? message.content : []))
        .flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
        .join("\n");
      if (allText.includes(queueFixture.blockerChild)) {
        blockerEntered.resolve();
        await Promise.race([blockerRelease.promise, aborted(request.abortSignal)]);
        return answer("Blocker released");
      }
      if (allText.includes(queueFixture.deferredChild)) {
        deferredEntered.resolve();
        return aborted(request.abortSignal);
      }
      const results = request.prompt
        .flatMap((message) => (message.role === MessageRole.Tool ? message.content : []))
        .filter((part) => part.type === ContentKind.ToolResult);
      const task = results.find((result) => result.toolName === "task");
      const launch = (description: string, prompt: string) =>
        call("queue-task", "task", {
          description,
          prompt,
          subagent_type: OmoAgentName.Explore,
          run_in_background: true,
          load_skills: [],
        });
      // The other location's parent holds the same pending row and queues nothing. It writes the row
      // once and answers, so only a start meant for another parent could give it another turn.
      if (basename(context.location.directory) === queueFixture.controlLocation)
        return !allText.includes(queueFixture.control) ||
          results.some((result) => result.toolCallId === `queue-todo-${TodoStatus.Pending}`)
          ? answer("The control parent keeps its Todo pending")
          : todoWrite(TodoStatus.Pending);
      if (allText.includes(queueFixture.reserve)) {
        return task
          ? answer("Blocking task launched")
          : launch("Occupy the slot", queueFixture.blockerChild);
      }
      if (!allText.includes(queueFixture.launch)) return answer("");
      if (!results.some((result) => result.toolCallId === `queue-todo-${TodoStatus.Pending}`))
        return todoWrite(TodoStatus.Pending);
      if (task === undefined) return launch(queueFixture.deferred, queueFixture.deferredChild);
      // The launch result identifies the row; only subsequent model input can signal its start.
      const taskID = JSON.stringify(task.output).match(/\bbg_[a-f0-9]{8}\b/)?.[0];
      const resultIndex = request.prompt.findIndex(
        (message) => message.role === MessageRole.Tool && message.content.includes(task),
      );
      const reportedStart = request.prompt.slice(resultIndex + 1).some((message) => {
        const text =
          message.role === MessageRole.System
            ? [message.content]
            : message.role === MessageRole.User
              ? message.content.flatMap((part) =>
                  part.type === ContentKind.Text ? [part.text] : [],
                )
              : [];
        return (
          taskID !== undefined &&
          text.some((part) => part.match(/\bbg_[a-f0-9]{8}\b/g)?.includes(taskID) === true)
        );
      });
      if (
        reportedStart &&
        !results.some((result) => result.toolCallId === `queue-todo-${TodoStatus.InProgress}`)
      )
        return todoWrite(TodoStatus.InProgress);
      return answer("Parent is waiting for the queued task");
    });
    await using scope = new AsyncDisposableStack();
    const cleanup = await provider.setup(context);
    if (cleanup) scope.defer(cleanup);
    scope.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: "fixture-queue-blocker-entered",
            async execute() {
              await blockerEntered.promise;
            },
          });
          editor.add({
            name: "fixture-queue-release-blocker",
            async execute() {
              await verifyLongQueueSurvivesPolls();
              blockerRelease.resolve();
            },
          });
          editor.add({
            name: "fixture-queue-deferred-entered",
            async execute() {
              await deferredEntered.promise;
              await verifyAdmissionRecovery(context, queueFixture.deferred);
            },
          });
          editor.add({
            name: "fixture-wait",
            async execute(event) {
              await context.session.wait(
                { sessionID: event.sessionID },
                { signal: AbortSignal.timeout(10_000) },
              );
            },
          });
        })
      ).dispose,
    );
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
