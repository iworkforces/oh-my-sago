import { expect, test } from "bun:test";
import { omoTaskTtlMs } from "../src/client/omo-files.js";
import { type IdleHoldHandOff, IdleHolds } from "../src/client/sessions.js";

const child = "ses_child";
const parent = "ses_parent";
const registryKey = "__omoBackgroundTaskRegistry";

/** A closed bridge's child that ran a background task, then OmO continued it synchronously. */
function continuedSynchronously(): IdleHoldHandOff {
  const closed = new IdleHolds();
  closed.adopt(child, "ses_parent", "[quick] researched task (@explore subagent)");
  closed.link(child, "bg_task");
  closed.synchronous(child);
  expect(closed.runsTask(child)).toBe(false);
  const handOff = closed.handOff();
  closed.stop();
  return handOff;
}

test("a read of a task's output reported ahead of a reload leaves the child's synchronous task as it is", () => {
  const successor = new IdleHolds();
  successor.link(child, "bg_task", false);
  expect(successor.restore(continuedSynchronously(), new Set([child]))).toBe(true);
  expect(successor.runsTask(child)).toBe(false);
  successor.stop();
});

test("a task started ahead of a reload runs in the child again, also when a read of it follows", () => {
  const successor = new IdleHolds();
  successor.link(child, "bg_task");
  successor.link(child, "bg_task", false);
  expect(successor.restore(continuedSynchronously(), new Set([child]))).toBe(true);
  expect(successor.runsTask(child)).toBe(true);
  successor.stop();
});

function withRegistry(tasks: ReadonlyMap<string, () => unknown>, run: () => void): void {
  const found: unknown = Reflect.get(globalThis, registryKey);
  Reflect.set(globalThis, registryKey, { activeTasks: tasks });
  try {
    run();
  } finally {
    if (found === undefined) Reflect.deleteProperty(globalThis, registryKey);
    else Reflect.set(globalThis, registryKey, found);
  }
}

test("after the TTL a child pairs with its live launch, not a finished twin", () => {
  const twin = "[quick] twin task (@explore subagent)";
  const prompt = "Find the twin.";
  const task = (fields: Readonly<Record<string, unknown>>) => () => ({
    parentSessionId: parent,
    queuedAt: new Date(),
    attempts: [{ attemptNumber: 1 }],
    ...fields,
  });
  // A reader answers with the task as it is when asked, so a task OmO starts shows as running.
  const live: Record<string, unknown> = { id: "bg_live", status: "pending" };
  const finished = { id: "bg_finished", status: "completed" };
  const registry = new Map([
    ["bg_live", task(live)],
    ["bg_finished", task(finished)],
  ]);
  withRegistry(registry, () => {
    const holds = new IdleHolds();
    // A running child gives OmO time to poll past the orphan cleanup threshold.
    holds.adopt("ses_runner", "ses_elsewhere", undefined);
    holds.link("ses_runner", "bg_runner");
    holds.running("ses_runner", true);
    holds.launched(parent, "bg_finished", [twin], prompt);
    holds.launched(parent, "bg_live", [twin], prompt);
    holds.running("ses_runner", false, Date.now() + omoTaskTtlMs + 60_000);
    // A launch queued after that wait checks every launch of the parent against it again.
    holds.launched(parent, "bg_later", ["[quick] later task (@explore subagent)"], "Find later.");
    Object.assign(live, { status: "running", sessionId: "ses_live" });
    holds.adopt("ses_live", parent, twin);
    holds.prompted("ses_live", prompt);
    expect(holds.runsTask("ses_live")).toBe(true);
    const taken = holds.handOff().children.find(({ sessionID }) => sessionID === "ses_live");
    expect(taken?.tasks).toEqual(["bg_live"]);
    holds.stop();
  });
});
