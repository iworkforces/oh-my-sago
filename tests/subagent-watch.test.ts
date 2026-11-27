import { expect, spyOn, test } from "bun:test";
import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { SubagentWatch } from "../src/client/subagent-watch.js";
import { SubagentProjection, subagentSnapshot } from "../src/client/subagents.js";
import type { Subagent, SubagentWatchSnapshot } from "../src/subagents.js";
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
  expect(await canceled).toEqual(absent);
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
    expect(await pending).toEqual(snapshot);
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
  expect(await pending).toEqual(fresh);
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

test("a watch held past the bound answers its unchanged snapshot, and its scope is capped as idle", async () => {
  const watchMs = 30;
  const { signal } = new AbortController();
  let projections = 0;
  const watches = new SubagentWatch(
    () => {
      projections++;
      return [];
    },
    () => true,
    { watchMs },
  );
  const first: SubagentWatchSnapshot[] = [];
  const held: Promise<SubagentWatchSnapshot>[] = [];
  for (let index = 0; index < 129; index++) {
    const sessionID = String(index);
    const snapshot = await watches.read({ sessionID }, signal);
    first.push(snapshot);
    held.push(watches.read({ sessionID, cursor: snapshot.cursor }, signal));
  }
  const started = performance.now();
  expect(await Promise.all(held)).toEqual(first);
  expect(performance.now() - started).toBeGreaterThanOrEqual(watchMs - 5);

  // The expired waits are idle now, so the cap applies to them as it does to a refreshed wait.
  projections = 0;
  watches.refresh();
  expect(projections).toBe(128);
});

test("an aborted watch answers its current snapshot, and an absent session keeps no waiter", async () => {
  const ids = new Set<string>();
  const visited: string[] = [];
  const watches = new SubagentWatch(
    (id) => {
      visited.push(id);
      return [];
    },
    (id) => ids.has(id),
  );
  const { signal } = new AbortController();
  const sessionID = "missing";
  const absent = await watches.read({ sessionID }, signal);
  const caller = new AbortController();
  const held = watches.read({ sessionID, cursor: absent.cursor }, caller.signal);
  caller.abort();
  expect(await held).toEqual(absent);
  expect(await watches.read({ sessionID, cursor: absent.cursor }, AbortSignal.abort())).toEqual(
    absent,
  );

  ids.add(sessionID);
  watches.refresh();
  expect(visited).toEqual([]);
});

test("stopping the bridge answers a held watch with its snapshot", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("parent"));
  await source.run(async (events) => {
    const signal = AbortSignal.timeout(5_000);
    const snapshot = await events.watchSubagents({ sessionID: "parent" }, signal);
    const held = events.watchSubagents({ sessionID: "parent", cursor: snapshot.cursor }, signal);
    await events.stop();
    expect(await held).toEqual(snapshot);
    expect(
      await events.watchSubagents({ sessionID: "parent", cursor: snapshot.cursor }, signal),
    ).toEqual(snapshot);
    expect(signal.aborted).toBe(false);
  });
});

test("before a seed lands a watch answers like a list, and the seed changes its cursor", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("parent"), {
    ...eventSession("child"),
    parentID: "parent",
    time: { created: 1, updated: 2, busy: 3 },
  });
  const listing = source.list;
  let failing = true;
  source.list = async (directory) => {
    if (failing) throw new Error("fixture seed failure");
    return await listing(directory);
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(async (events) => {
      const signal = AbortSignal.timeout(10_000);
      const unseeded = await events.watchSubagents({ sessionID: "parent" }, signal);
      expect(unseeded.rows).toEqual([]);
      const seeded = events.watchSubagents(
        { sessionID: "parent", cursor: unseeded.cursor },
        signal,
      );
      failing = false;
      const landed = await seeded;
      expect(landed.cursor).not.toBe(unseeded.cursor);
      expect(landed.rows.map(({ id }) => id)).toEqual(["child"]);
    });
  } finally {
    errors.mockRestore();
  }
});

test("a seed that keeps failing parks no watch past the bound", async () => {
  const source = new EventSource();
  source.list = async () => {
    throw new Error("fixture seed failure");
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const watchMs = 30;
    await source.run(
      async (events) => {
        const signal = AbortSignal.timeout(10_000);
        const unseeded = await events.watchSubagents({ sessionID: "parent" }, signal);
        const started = performance.now();
        expect(
          await events.watchSubagents({ sessionID: "parent", cursor: unseeded.cursor }, signal),
        ).toEqual(unseeded);
        expect(performance.now() - started).toBeGreaterThanOrEqual(watchMs - 5);
        expect(signal.aborted).toBe(false);
      },
      { watchMs },
    );
  } finally {
    errors.mockRestore();
  }
});

test("a busy child keeps its step's model when its context already holds that execution's idle", () => {
  const model = { id: "m", providerID: "p" };
  const child = (time: SessionInfo["time"]): SessionInfo => ({
    ...eventSession("child"),
    parentID: "parent",
    time,
  });
  const step = (created: number): SessionMessageInfo => ({
    id: `assistant-${created}`,
    type: "assistant",
    agent: "agent",
    time: { created },
    model,
    content: [],
  });
  const ended = (created: number): SessionMessageInfo => ({
    id: `idle-${created}`,
    type: "idle",
    time: { created },
    outcome: "succeeded",
  });
  const user: SessionMessageInfo = { id: "user", type: "user", time: { created: 3 }, text: "go" };

  // Read as busy, while the context read after it holds the step and that execution's idle.
  expect(
    subagentSnapshot(child({ created: 0, updated: 1, busy: 2 }), [user, step(4), ended(5)]),
  ).toMatchObject({ model });
  // A new execution has run no step yet; the previous execution's idle and model are not its own.
  expect(
    subagentSnapshot(child({ created: 0, updated: 7, busy: 7, idle: 5 }), [step(4), ended(5)])
      .model,
  ).toBeUndefined();
});
