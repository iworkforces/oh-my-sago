import assert from "node:assert/strict";
import { expect, spyOn, test } from "bun:test";
import { SubagentWatch } from "../src/client/subagent-watch.js";
import { SubagentProjection } from "../src/client/subagents.js";
import type { Subagent } from "../src/subagents.js";
import { EventSource, eventSession } from "./fixtures/client-plugin/event-source.js";

test("deep watched scopes ignore an unchanged row but publish a changed leaf and a moved inactive subtree", async () => {
  const source = new EventSource();
  const scopes = Array.from({ length: 32 }, (_, index) => String(index));
  let descendantReads = 0;
  let unrelatedReads = 0;
  for (const [index, id] of scopes.entries()) {
    const session = eventSession(id);
    const parentID = scopes[index - 1];
    source.sessions.push({
      ...session,
      ...(parentID === undefined ? {} : { parentID }),
      get time() {
        descendantReads++;
        return session.time;
      },
    });
  }
  const leaf = {
    ...eventSession("leaf"),
    parentID: "31",
    title: "working",
    time: { created: 2, updated: 2, busy: 3 },
  };
  source.sessions.push(leaf, eventSession("other"));
  for (let index = 0; index < 256; index++)
    source.sessions.push({
      ...eventSession(`unrelated-${index}`),
      get parentID() {
        unrelatedReads++;
        return "other";
      },
    });
  await source.run(async (events) => {
    const signal = AbortSignal.timeout(5_000);
    const watch = (sessionID: string) => events.watchSubagents({ sessionID }, signal);
    const initial = await Promise.all(scopes.map(watch));
    const row: Subagent = { id: leaf.id, status: "running", title: leaf.title };
    for (const snapshot of initial) expect(snapshot.rows).toEqual([row]);
    await watch("other");
    let seq = 0;
    const refresh = async (sessionID: string) => {
      const mark = source.log.mark();
      const id = String(++seq);
      await source.send({
        type: "session.metadata.updated",
        id,
        created: seq,
        durable: { aggregateID: sessionID, seq, version: 1 },
        data: { sessionID, metadata: { revision: id } },
      });
      // A permission wait is delivered only after the preceding watch batch commits.
      await source.send({
        type: "permission.asked",
        id,
        created: seq,
        data: { sessionID: "other", id, action: "read", resources: [] },
      });
      await source.log.until((event) => event.type === "permission.asked", "publication", mark);
    };

    descendantReads = 0;
    unrelatedReads = 0;
    {
      using projections = spyOn(SubagentProjection.prototype, "rows");
      await refresh(leaf.id);
      expect(projections).not.toHaveBeenCalled();
    }
    expect({ descendantReads, unrelatedReads }).toEqual({ descendantReads: 0, unrelatedReads: 0 });
    expect(await Promise.all(scopes.map(watch))).toEqual(initial);

    leaf.title = "renamed";
    await refresh(leaf.id);
    const renamed = { ...row, title: leaf.title };
    // Leave the root unread across both publications: equal final rows must not reuse its cursor.
    for (const snapshot of await Promise.all(scopes.slice(1).map(watch)))
      expect(snapshot.rows).toEqual([renamed]);
    leaf.title = row.title;
    await refresh(leaf.id);
    const restored = await watch("0");
    expect(restored.rows).toEqual([row]);
    expect(restored.cursor).not.toBe(initial[0]?.cursor);

    const middle = 16;
    const moved = await watch(String(middle));
    source.sessions[middle] = { ...eventSession(String(middle)), parentID: "other" };
    await refresh(String(middle));
    expect((await watch("0")).rows).toEqual([]);
    expect((await watch("other")).rows).toEqual([row]);
    expect(await watch(String(middle))).toEqual(moved);
  });
});

test("absent watch cursors wait for creation without retaining a projection for each unknown ID", async () => {
  const ids = new Set<string>();
  const visited: string[] = [];
  const watches = new SubagentWatch(
    (id) => {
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
    (id) => {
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
    () => {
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
    () => [],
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
