import { expect, test } from "bun:test";
import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { legacyMessagePage, legacyMessages, parseMessageCursor } from "../src/client/messages.js";
import { RecordType, SessionOutcome } from "../src/enums.js";
import { historyRecords } from "./fixtures/client-plugin/history-records.js";

const session: SessionInfo = {
  id: "session",
  projectID: "project",
  location: { directory: "/project" },
  agent: "initial",
  model: { providerID: "initial", id: "fallback" },
  time: { created: 0, updated: 1 },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};

test("small pages skip unrelated turns when the needed parent is nearby", () => {
  const { user, reply } = historyRecords();
  const records = Array.from({ length: 2048 }, (_, i) =>
    i % 5 === 3 ? { ...user, id: String(i) } : { ...reply, id: String(i) },
  );
  const full = legacyMessages(session, records);
  let visits = 0;
  const observed = new Proxy(records, {
    get(target, key, receiver): unknown {
      if (typeof key === "string" && /^[0-9]+$/.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  const latest = legacyMessagePage(session, observed, { limit: 2, before: undefined });
  expect(latest.messages).toEqual(full.slice(-2));
  if (latest.nextCursor === undefined) throw new Error("Expected an older page");
  const next = legacyMessagePage(session, observed, {
    limit: 2,
    before: parseMessageCursor(latest.nextCursor),
  });
  expect(next.messages).toEqual(full.slice(-4, -2));
  expect(visits).toBeLessThan(32);
});

test("looking for inherited switches does not project the entire user prefix", () => {
  let identities = 0;
  let payloads = 0;
  const records = Array.from({ length: 2048 }, (_, i) => ({
    type: RecordType.User,
    get id() {
      identities++;
      return String(i);
    },
    time: { created: 1 },
    get text() {
      payloads++;
      return String(i);
    },
  }));
  const latest = legacyMessagePage(session, records, { limit: 2, before: undefined });
  if (latest.nextCursor === undefined) throw new Error("Expected an older page");
  const next = legacyMessagePage(session, records, {
    limit: 2,
    before: parseMessageCursor(latest.nextCursor),
  });
  expect([latest, next].map((page) => page.messages.map(({ info }) => info.id))).toEqual([
    ["2046", "2047"],
    ["2044", "2045"],
  ]);
  expect(identities).toBeLessThan(64);
  expect(payloads).toBe(4);
});

test("pages and cursor bytes match full projection after edits to the active window", () => {
  const { user, oldReply, reply, earlier, rows, appended } = historyRecords();
  const switchAgent = {
    type: RecordType.AgentSwitched,
    id: "a",
    time: { created: 40 },
    agent: "second",
  } as const;
  const switchModel = {
    type: RecordType.ModelSwitched,
    id: "m",
    time: { created: 1 },
    model: { providerID: "other", id: "other" },
  } as const;
  const failed = {
    type: RecordType.Idle,
    id: "idle",
    time: { created: 7 },
    outcome: SessionOutcome.Failed,
  } as const;
  const compaction = {
    type: RecordType.Compaction,
    id: "c",
    time: { created: 0 },
    status: "running",
    reason: "auto",
    summary: "",
  } as const;
  const snapshots: readonly (readonly SessionMessageInfo[])[] = [
    rows,
    [...rows, appended],
    [switchAgent, user, switchModel, ...earlier, reply],
    [oldReply, user, switchAgent, switchModel, reply],
    [oldReply, switchAgent, switchModel, user, reply],
    [
      failed,
      switchModel,
      { ...failed, id: "hidden" },
      user,
      switchAgent,
      compaction,
      reply,
      { ...failed, id: "annotation" },
    ],
    [switchModel, switchAgent, user, failed, compaction, { ...failed, id: "hidden" }, reply],
    [user, { ...failed, outcome: SessionOutcome.Succeeded }, reply],
    [
      user,
      reply,
      { ...failed, outcome: SessionOutcome.Succeeded },
      switchAgent,
      switchModel,
      failed,
    ],
    [compaction, reply],
    [user, { ...compaction, id: reply.id, time: reply.time }],
    [],
  ];
  for (const snapshot of snapshots) {
    const full = legacyMessages(session, snapshot);
    for (const anchor of [undefined, ...snapshot, appended, { ...reply, time: { created: 99 } }]) {
      const before = anchor && { id: anchor.id, time: anchor.time.created };
      const end = before
        ? full.findIndex(({ info }) => info.id === before.id && info.time.created === before.time)
        : full.length;
      for (const limit of [1, 2, 3, Number.MAX_SAFE_INTEGER]) {
        const page = () => legacyMessagePage(session, snapshot, { before, limit });
        if (end < 0) {
          expect(page).toThrow("Message cursor is no longer in session context");
          continue;
        }
        const messages = full.slice(Math.max(0, end - limit), end);
        const oldest = messages[0]?.info;
        const nextCursor =
          end > limit && oldest
            ? Buffer.from(JSON.stringify({ id: oldest.id, time: oldest.time.created })).toString(
                "base64url",
              )
            : undefined;
        expect(page()).toEqual(nextCursor === undefined ? { messages } : { messages, nextCursor });
      }
    }
  }
});
