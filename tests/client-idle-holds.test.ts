import { expect, test } from "bun:test";
import { type IdleHoldHandOff, IdleHolds } from "../src/client/sessions.js";

const child = "ses_child";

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
