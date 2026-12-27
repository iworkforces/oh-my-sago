import { expect, test } from "bun:test";
import type { SessionInfo } from "@opencode/client";
import { listSessions } from "../src/client/sessions.js";
import { eventSession } from "./fixtures/client-plugin/event-source.js";

interface ListInput {
  readonly cursor?: string;
  readonly limit?: number;
}

/** Lists as OpenCode does: newest update first, 50 a page by default, a cursor after every row. */
function sessionHost(sessions: SessionInfo[], listed: () => void) {
  return {
    session: {
      list: async ({ cursor, limit = 50 }: ListInput) => {
        const rows = sessions
          .toSorted((a, b) => b.time.updated - a.time.updated)
          .filter(({ time }) => cursor === undefined || time.updated < Number(cursor))
          .slice(0, limit);
        const last = rows.at(-1);
        listed();
        return {
          data: rows,
          cursor: last === undefined ? {} : { next: String(last.time.updated) },
        };
      },
    },
  };
}

test("a session that updates while its location is listed stays in the listing", async () => {
  const sessions = Array.from({ length: 120 }, (_, i) => ({
    ...eventSession(`ses_${i}`),
    time: { created: 0, updated: 1000 - i },
  }));
  // The oldest session starts work again behind the first page, ahead of every later one.
  const host = sessionHost(sessions, () => {
    sessions[119] = { ...eventSession("ses_119"), time: { created: 0, updated: 2000 } };
  });
  const listed: unknown = await Reflect.apply(
    async (...input: Parameters<typeof listSessions>) =>
      (await listSessions(...input)).map(({ id }) => id).toSorted(),
    undefined,
    [host, { directory: "/project", signal: new AbortController().signal }],
  );
  expect(listed).toEqual(sessions.map(({ id }) => id).toSorted());
});
