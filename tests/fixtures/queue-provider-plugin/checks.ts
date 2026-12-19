import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { SessionMessageAssistant } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { QueuedStarts } from "../../../src/client/queued-starts.js";
import {
  AssistantContentKind,
  NativeTool,
  RecordType,
  TodoStatus,
  ToolContentKind,
  ToolRunStatus,
} from "../../../src/enums.js";

// OmO's TASK_TTL_MS and POLLING_INTERVAL_MS: a poll prunes a pending task queued longer than the TTL.
const queueTtlMs = 30 * 60_000;
const pollIntervalMs = 3_000;
const queuedTask = z.object({
  status: z.string(),
  queuedAt: z.date(),
  error: z.string().optional(),
});

function activeTaskReaders(): Map<unknown, unknown> {
  const registry: unknown = Reflect.get(globalThis, "__omoBackgroundTaskRegistry");
  assert.ok(typeof registry === "object" && registry !== null);
  const tasks: unknown = Reflect.get(registry, "activeTasks");
  assert.ok(tasks instanceof Map);
  return tasks;
}

// The task waits for the only slot, so a poll after the TTL must not drop it. Each reader returns the
// task's own queuedAt Date, which ages the wait without a real 30 minutes.
export async function verifyLongQueueSurvivesPolls(): Promise<void> {
  const waiting = [...activeTaskReaders().values()].flatMap((reader) => {
    if (typeof reader !== "function") return [];
    const read = () => queuedTask.parse(Reflect.apply(reader, undefined, []));
    return read().status === "pending" ? [read] : [];
  });
  const [read, ...others] = waiting;
  assert.ok(read !== undefined && others.length === 0, "exactly one task must wait for the slot");
  read().queuedAt.setTime(Date.now() - queueTtlMs - 60_000);
  // Two polling intervals plus slack always include a poll after the backdating.
  const polled = AbortSignal.timeout(2 * pollIntervalMs + 1_000);
  while (read().status === "pending" && !polled.aborted) await Bun.sleep(100);
  const { status, queuedAt, error } = read();
  assert.ok(
    Date.now() - queuedAt.getTime() > queueTtlMs,
    "the backdated wait must outlast the TTL",
  );
  assert.deepEqual(
    { status, error },
    { status: "pending", error: undefined },
    "a poll must not drop a task that waits for the held slot",
  );
}

export async function verifyAdmissionRecovery(
  context: Plugin.Context,
  deferred: string,
): Promise<void> {
  const tasks = activeTaskReaders();
  const directory = context.location.directory;
  const pendingTodo: SessionMessageAssistant = {
    type: RecordType.Assistant,
    id: "msg_fixture_todo",
    time: { created: 1 },
    agent: "fixture",
    model: { providerID: "fixture", id: "fixture" },
    content: [
      {
        type: AssistantContentKind.Tool,
        id: "fixture-todo",
        name: NativeTool.TodoWrite,
        time: { created: 1, ran: 2, completed: 3 },
        state: {
          status: ToolRunStatus.Completed,
          input: { todos: [{ content: deferred, status: TodoStatus.Pending }] },
          content: [{ type: ToolContentKind.Text, text: "saved" }],
        },
      },
    ],
  };
  const markers = join(directory, ".omo", "run-continuation");
  await mkdir(markers, { recursive: true });
  for (const { fault, expected } of [
    { fault: "before", expected: [2, 2, [2]] },
    { fault: "after", expected: [2, 2, [1, 1]] },
    { fault: "persistent", expected: [2, 2, []] },
    { fault: "stopped", expected: [1, 1, []] },
    { fault: "aborted", expected: [1, 1, []] },
  ] as const) {
    const parent = await context.session.create({ location: { directory } });
    const child = await context.session.create({ parentID: parent.id, location: { directory } });
    const taskID = "fixture-queued-" + child.id;
    let running = false;
    const read = () => ({
      id: taskID,
      parentSessionId: parent.id,
      queuedAt: new Date(0),
      status: running ? "running" : "pending",
      sessionId: running ? child.id : undefined,
      attempts: [{ attemptNumber: 1 }],
    });
    const abort = new AbortController();
    let sends = 0;
    const receipts: unknown[] = [];
    const tracker = new QueuedStarts(
      {
        ...context,
        session: {
          ...context.session,
          get(input, options) {
            return input.sessionID === child.id
              ? Promise.resolve({ ...child, time: { ...child.time, busy: 1 } })
              : context.session.get(input, options);
          },
          context: () => Promise.resolve([pendingTodo]),
          async synthetic(input, options) {
            sends += 1;
            assert.equal(input.resume, true);
            assert.equal(options?.signal, abort.signal);
            if (fault === "persistent" || (sends === 1 && fault !== "after"))
              throw new Error("fixture rejected before host admission");
            const first = sends === 1;
            // Keep the actual host admission pending. A replay returns the original metadata.
            const receipt = await context.session.synthetic(
              {
                ...input,
                resume: false,
                metadata: { ...input.metadata, fixtureAdmission: sends },
              },
              options,
            );
            receipts.push(receipt.payload.metadata?.["fixtureAdmission"]);
            if (first) throw new Error("fixture rejected after host admission");
            return receipt;
          },
        },
      },
      abort.signal,
    );
    tasks.set(taskID, read);
    try {
      tracker.queued(parent.id, taskID);
      running = true;
      await tracker.running(child.id);
      assert.equal(sends, 1, "the first valid running signal must attempt admission");
      if (fault === "stopped") {
        await Bun.write(
          join(markers, parent.id + ".json"),
          JSON.stringify({
            sources: { stop: { state: "stopped", updatedAt: new Date(1).toISOString() } },
          }),
        );
      }
      if (fault === "aborted") abort.abort();
      if (fault === "after" || fault === "persistent") {
        await Promise.all([
          tracker.running(child.id),
          tracker.running(child.id),
          tracker.running(child.id),
        ]);
      } else {
        await tracker.running(child.id);
      }
      const afterRetrySignals = sends;
      await tracker.running(child.id);
      assert.deepEqual(
        [afterRetrySignals, sends, receipts],
        expected,
        "queued admission: " + fault,
      );
    } finally {
      tasks.delete(taskID);
    }
  }
}
