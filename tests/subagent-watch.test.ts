import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { SubagentWatch } from "../src/client/subagent-watch.js";
import type { Subagent } from "../src/subagents.js";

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

test("full refresh after 1,000 navigations visits only the most recently used idle sessions", async () => {
  const sessionIDs = Array.from({ length: 1_000 }, (_, index) => String(index));
  const visited: string[] = [];
  let rows: Subagent[] = [];
  const watches = new SubagentWatch(
    () => (id) => {
      visited.push(id);
      return rows;
    },
    () => true,
  );
  const { signal } = new AbortController();
  const navigate = async (sessionID: string) => {
    const snapshot = await watches.read({ sessionID }, signal);
    const navigation = new AbortController();
    const pending = watches.read({ sessionID, cursor: snapshot.cursor }, navigation.signal);
    navigation.abort();
    await assert.rejects(pending, (error: unknown) => error === navigation.signal.reason);
    return snapshot;
  };
  for (const id of sessionIDs.slice(0, 872)) await navigate(id);
  const old = await navigate("872");
  for (const id of sessionIDs.slice(873, -1)) await navigate(id);
  // Touch the oldest retained session before adding one more. Its neighbor is now oldest.
  await watches.read({ sessionID: "871" }, signal);
  await navigate("999");

  visited.length = 0;
  watches.refresh();
  expect(visited).toHaveLength(128);
  expect(new Set(visited)).toEqual(new Set(["871", ...sessionIDs.slice(-127)]));

  rows = [{ id: "child", title: "Started while evicted", status: "running" }];
  const fresh = await watches.read({ sessionID: "872", cursor: old.cursor }, signal);
  expect(fresh.cursor).not.toBe(old.cursor);
  expect(fresh.rows).toEqual(rows);
  expect(old.rows).toEqual([]);
  const next = new AbortController();
  const pending = watches.read({ sessionID: "872", cursor: fresh.cursor }, next.signal);
  next.abort();
  await assert.rejects(pending, (error: unknown) => error === next.signal.reason);
});

test("live scopes have their own capacity and become bounded when their waits resolve", async () => {
  const { signal } = new AbortController();
  let rows: Subagent[] = [];
  let projections = 0;
  const watches = new SubagentWatch(
    () => () => {
      projections++;
      return rows;
    },
    () => true,
  );
  const live = [];
  for (let index = 0; index < 129; index++) {
    const sessionID = String(index);
    const { cursor } = await watches.read({ sessionID }, signal);
    live.push(watches.read({ sessionID, cursor }, signal));
  }
  await watches.read({ sessionID: "recent" }, signal);

  projections = 0;
  watches.refresh();
  expect(projections).toBe(130);

  rows = [{ id: "child", title: "New work", status: "running" }];
  watches.refresh();
  // Publication ends the waits, even before their asynchronous cleanup runs.
  projections = 0;
  watches.refresh();
  expect(projections).toBe(128);
  for (const snapshot of await Promise.all(live)) expect(snapshot.rows).toEqual(rows);
});

test("deletion answers both readers without dropping a new waiter for the same ID", async () => {
  const sessionID = "watched";
  const { signal } = new AbortController();
  let present = false;
  const watches = new SubagentWatch(
    () => () => [],
    () => present,
  );
  const absent = await watches.read({ sessionID }, signal);
  present = true;
  const existing = await watches.read({ sessionID }, signal);
  const first = watches.read({ sessionID, cursor: existing.cursor }, signal);
  const second = watches.read({ sessionID, cursor: existing.cursor }, signal);

  present = false;
  watches.refresh([sessionID]);
  const replacement = watches.read({ sessionID, cursor: absent.cursor }, signal);
  expect(await Promise.all([first, second])).toEqual([absent, absent]);

  present = true;
  watches.refresh([sessionID]);
  const recreated = await replacement;
  expect(recreated.cursor).not.toBe(existing.cursor);
  expect(recreated.cursor).not.toBe(absent.cursor);
});
