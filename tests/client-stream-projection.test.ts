import { expect, test } from "bun:test";
import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { legacyMessageEntries, legacyMessages } from "../src/client/messages.js";
import { RecordType, SessionOutcome } from "../src/enums.js";
import { historyRecords } from "./fixtures/client-plugin/history-records.js";

const session: SessionInfo = {
  id: "session",
  projectID: "project",
  location: { directory: "/project" },
  time: { created: 0, updated: 1 },
  model: { providerID: "selected", id: "fallback" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};

test("projecting a fragment on the final assistant does not visit earlier turns", () => {
  const { middle, reply, user } = historyRecords();
  const earlier = Array.from({ length: 9_997 }, (_, i) => ({
    type: RecordType.User,
    id: String(i),
    time: { created: i },
    text: "earlier turn",
  }));
  const records = [...earlier, user, middle, reply];
  const expected = legacyMessages(session, [user, middle, reply]).slice(-1);
  let visits = 0;
  const observed = new Proxy(records, {
    get(target, key, receiver): unknown {
      if (typeof key === "string" && /^[0-9]+$/.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  expect([...legacyMessageEntries(session, observed, new Set([reply.id]))]).toEqual(expected);
  expect(visits).toBeLessThanOrEqual(4);
});

test("passive targets agree with ordered history across changes to offsets, roles and parents", () => {
  const { user, middle, reply, extraUsers, rows } = historyRecords();
  const ids = new Set([reply.id]);
  const failed = {
    type: RecordType.Idle,
    id: "failure",
    time: { created: 20 },
    outcome: SessionOutcome.Failed,
  } as const;
  const snapshots: readonly (readonly SessionMessageInfo[])[] = [
    [user, middle, reply],
    [user, reply, failed], // Same length, but the target moved and now carries an idle error.
    [middle, reply, { ...user, id: "replacement" }],
    [middle, failed, { ...user, id: reply.id }], // The expected slot no longer holds an assistant.
    [middle, failed, user], // Target disappeared.
    [middle, failed, reply], // An assistant without a preceding user-like record.
    ...extraUsers.map((parent) => [user, parent, reply]),
  ];
  for (const records of snapshots) {
    expect([...legacyMessageEntries(session, records, ids)]).toEqual(
      legacyMessages(session, records).filter(({ info }) => ids.has(info.id)),
    );
  }
  const reversed = new Set([reply.id, middle.id]);
  expect([...legacyMessageEntries(session, rows, reversed)]).toEqual(
    legacyMessages(session, rows).filter(({ info }) => reversed.has(info.id)),
  );
});
