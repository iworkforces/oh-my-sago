import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { SubagentWatch } from "../src/client/subagent-watch.js";

test("absent watch cursors wait for creation without retaining a projection for each unknown ID", async () => {
  const ids = new Set<string>();
  const visited: string[] = [];
  const watches = new SubagentWatch(
    () => (id) => {
      visited.push(id);
      return [];
    },
    (id) => ids.has(id),
  );
  const signal = AbortSignal.timeout(5_000);
  for (let i = 0; i < 1_000; i++) await watches.read({ sessionID: String(i) }, signal);
  watches.refresh();
  expect(visited).toEqual([]);
  const sessionID = "watched";
  const absent = await watches.read({ sessionID }, signal);
  const created = watches.read({ sessionID, cursor: absent.cursor }, signal);
  ids.add(sessionID);
  watches.refresh([sessionID]);
  const existing = await created;
  expect(existing.cursor).not.toBe(absent.cursor);
  const deleted = watches.read({ sessionID, cursor: existing.cursor }, signal);
  ids.delete(sessionID);
  watches.refresh([sessionID]);
  expect(await deleted).toEqual(absent);
  const abort = new AbortController();
  const canceled = watches.read({ sessionID, cursor: absent.cursor }, abort.signal);
  abort.abort();
  await assert.rejects(canceled, (error: unknown) => error === abort.signal.reason);
  ids.add(sessionID);
  watches.refresh();
  expect(visited).toEqual([sessionID]);
  expect((await watches.read({ sessionID, cursor: existing.cursor }, signal)).cursor).not.toBe(
    existing.cursor,
  );
});
