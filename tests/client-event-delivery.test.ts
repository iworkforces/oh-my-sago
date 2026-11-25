import { setImmediate } from "node:timers/promises";
import { expect, test } from "bun:test";
import type { PermissionAsked, SessionMessageAssistant, SessionTextDelta } from "@opencode/client";
import { LegacyEventType, SessionEventType } from "../src/enums.js";
import { EventSource, eventSession } from "./fixtures/client-plugin/event-source.js";
import { idleOf } from "./fixtures/client-plugin/events.js";

function assistant(text: string, id = "assistant"): SessionMessageAssistant {
  return {
    id,
    type: "assistant",
    agent: "agent",
    time: { created: 1 },
    model: { id: "m", providerID: "p" },
    content: [{ type: "text", text }],
  };
}

function delta(
  sessionID: string,
  index: number,
  assistantMessageID = "assistant",
): SessionTextDelta {
  return {
    id: String(index),
    created: index,
    type: SessionEventType.TextDelta,
    data: { sessionID, assistantMessageID, ordinal: 0, delta: "x" },
  };
}

function finish(sessionID: string) {
  return {
    type: SessionEventType.ExecutionSucceeded,
    id: "end",
    created: 15,
    durable: { aggregateID: sessionID, seq: 15, version: 1 },
    data: { sessionID },
  } as const;
}

test("distinct-tick passive fragments share reads and flush their final text before another session settles", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"), eventSession("barrier"));
  let text = "";
  source.read = async (id) => (id === "stream" ? [assistant(text)] : []);
  await source.run(
    async () => {
      for (let i = 0; i < 12; i++) {
        text += "x";
        await source.send(delta("stream", i));
        await setImmediate();
      }
      await source.send(finish("barrier"));
      await source.log.until(idleOf("barrier"), "cross-session barrier");
      const updates = source.log.since(0).flatMap((event) => {
        if (event.type === LegacyEventType.SessionIdle) return ["idle"];
        if (
          event.type === LegacyEventType.MessagePartUpdated &&
          event.properties.part.type === "text"
        )
          return [event.properties.part.text];
        return [];
      });
      expect(updates.slice(-2)).toEqual([text, "idle"]);
      expect(source.gets.filter((id) => id === "stream")).toHaveLength(1);
      expect(source.contexts.filter((id) => id === "stream")).toHaveLength(1);
    },
    { passiveMs: 60_000 },
  );
});

test("interleaved passive fragments read each session once and diff every target before idle", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("left"), eventSession("right"), eventSession("barrier"));
  const left = { first: "a", second: "b" };
  let right = "c";
  source.read = async (id) =>
    id === "left"
      ? [assistant(left.first, "first"), assistant(left.second, "second")]
      : id === "right"
        ? [assistant(right, "first")]
        : [];
  await source.run(
    async () => {
      for (const id of ["left", "right"]) {
        await source.send(finish(id));
        await source.log.until(idleOf(id), `initial ${id} idle`);
      }
      const mark = source.log.mark();
      const gets = source.gets.length;
      const contexts = source.contexts.length;
      for (let i = 0; i < 24; i++) {
        const id = i % 2 === 0 ? "left" : "right";
        const target = i % 4 === 2 ? "second" : "first";
        if (id === "left") left[target] += "x";
        else right += "x";
        await source.send(delta(id, i, target));
        await setImmediate();
      }
      await source.send(finish("barrier"));
      await source.log.until(idleOf("barrier"), "cross-session barrier", mark);

      const readSessions = ["barrier", "left", "right"];
      expect({
        gets: source.gets.slice(gets).toSorted(),
        contexts: source.contexts.slice(contexts).toSorted(),
      }).toEqual({ gets: readSessions, contexts: readSessions });
      const updates = source.log.since(mark).flatMap((event) => {
        if (event.type === LegacyEventType.SessionIdle) return ["idle"];
        if (event.type !== LegacyEventType.MessagePartUpdated) return [];
        const { part } = event.properties;
        return part.type === "text" ? [`${part.sessionID}/${part.messageID}: ${part.text}`] : [];
      });
      expect(updates.at(-1)).toBe("idle");
      expect(updates.slice(0, -1).toSorted()).toEqual([
        `left/first: ${left.first}`,
        `left/second: ${left.second}`,
        `right/first: ${right}`,
      ]);
    },
    { passiveMs: 60_000 },
  );
});

test("a lone passive flushes without a barrier and stopping cancels a pending window", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"));
  source.read = async () => [assistant("one")];
  await source.run(async (events) => {
    await source.send(delta("stream", 0));
    await source.log.until(
      (event) => event.type === LegacyEventType.MessagePartUpdated,
      "passive deadline",
    );
    await source.send(delta("stream", 1));
    await events.stop();
    expect(source.contexts).toEqual(["stream"]);
  });
});

test("a continuously ready stream cannot starve the first passive deadline", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"));
  await source.run(async () => {
    // No timer turns and no barrier: the producer remains ready until the first read starts.
    const deadline = performance.now() + 1_000;
    for (let i = 0; source.contexts.length === 0 && performance.now() < deadline; i++)
      await source.send(delta("stream", i));
    expect(source.contexts).toEqual(["stream"]);
  });
});

test.each(["move", "delete", "disconnect"] as const)(
  "a %s flushes the pending passive prefix",
  async (barrier) => {
    const source = new EventSource();
    const session = eventSession("stream");
    source.sessions.push(session);
    source.read = async () => [assistant("last text")];
    await source.run(
      async () => {
        await source.send(delta(session.id, 0));
        const common = { id: "barrier", created: 3, data: { sessionID: session.id } };
        const durable = { aggregateID: session.id, seq: 1 };
        if (barrier === "disconnect") source.end();
        else if (barrier === "move")
          await source.send({
            ...common,
            type: SessionEventType.Moved,
            durable: { ...durable, version: 1 },
            data: { ...common.data, projectID: session.projectID, location: session.location },
          });
        else
          await source.send({
            ...common,
            type: SessionEventType.Deleted,
            durable: { ...durable, version: 2 },
          });
        const last =
          barrier === "delete"
            ? LegacyEventType.SessionDeleted
            : barrier === "move"
              ? LegacyEventType.SessionUpdated
              : LegacyEventType.MessagePartUpdated;
        await source.log.until((event) => event.type === last, barrier);
        const order = source.log.since(0).map((event) => event.type);
        const part = order.indexOf(LegacyEventType.MessagePartUpdated);
        expect(part).toBeGreaterThanOrEqual(0);
        expect(part).toBeLessThanOrEqual(order.indexOf(last));
      },
      { passiveMs: 60_000 },
    );
  },
);

test("reconnect prefetch stays bounded behind a slow first read; apply is ordered and queued retries win", async () => {
  const source = new EventSource();
  const ids = Array.from({ length: 8 }, (_, i) => String(i));
  source.sessions.push(...ids.map((id) => eventSession(id)), eventSession("unchanged"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let inflight = 0;
  let peak = 0;
  let fail = true;
  const saved = { attempt: 1, at: 5, error: { type: "api", message: "stale" } };
  await source.run(async () => {
    source.sessions.splice(
      0,
      8,
      ...ids.map((id) => ({ ...eventSession(id), time: { created: 0, updated: 1, busy: 1 } })),
    );
    source.read = async (id) => {
      peak = Math.max(peak, ++inflight);
      try {
        if (id === "0") {
          entered.resolve();
          await release.promise;
        }
        await setImmediate();
        if (id === "2" && fail) {
          fail = false;
          throw new Error("fixture: missed context");
        }
        return [{ ...assistant(id), ...(id === "1" ? { retry: saved } : {}) }];
      } finally {
        inflight--;
      }
    };
    source.end();
    await entered.promise;
    try {
      await setImmediate();
      expect(peak).toBe(4);
      expect(source.contexts).toEqual(ids.slice(0, peak));
      expect(source.log.since(0)).toEqual([]);
      await source.send({
        type: SessionEventType.RetryScheduled,
        id: "retry",
        created: 2,
        durable: { aggregateID: "1", seq: 2, version: 1 },
        data: { ...saved, sessionID: "1", assistantMessageID: "assistant", attempt: 2 },
      });
    } finally {
      release.resolve();
    }
    await source.log.until(
      (event) =>
        event.type === LegacyEventType.MessageUpdated && event.properties.info.sessionID === "2",
      "per-ID retry",
    );
    const events = source.log.since(0);
    expect(
      events.flatMap((event) =>
        event.type === LegacyEventType.MessageUpdated ? [event.properties.info.sessionID] : [],
      ),
    ).toEqual(["0", "1", "3", "4", "5", "6", "7", "2"]);
    expect(source.contexts).not.toContain("unchanged");
    expect(
      events.flatMap((event) =>
        event.type === LegacyEventType.SessionStatus && event.properties.status.type === "retry"
          ? [event.properties.status.attempt]
          : [],
      ),
    ).toEqual([2]);
  });
});

test("native permission waits notify only their owned location, once, without history or reconnect replay", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("mine"), eventSession("other", "/foreign"));
  const asked: PermissionAsked = {
    type: "permission.asked",
    id: "event",
    created: 10,
    data: {
      id: "request",
      sessionID: "mine",
      action: "read",
      resources: ["/path"],
      source: { type: "tool", id: "call", messageID: "msg" },
      message: "Read file?",
      metadata: { label: "file" },
    },
  };
  await source.run(async () => {
    await source.send(asked);
    await source.send({ ...asked, data: { ...asked.data, sessionID: "other" } });
    await source.send({ ...asked, location: { directory: "/foreign" } });
    await source.send({
      ...asked,
      data: { sessionID: "mine", id: "no-tool", action: "read", resources: [] },
    });
    await source.send({
      type: "permission.replied",
      id: "reply",
      created: 11,
      data: { sessionID: "mine", requestID: "request", reply: "once" },
    });
    await setImmediate();
    expect(source.contexts).toEqual([]);
    const notifications = source.log.since(0);
    expect(notifications).toEqual([
      {
        type: "permission.updated",
        properties: {
          id: "request",
          sessionID: "mine",
          type: "read",
          pattern: ["/path"],
          messageID: "msg",
          callID: "call",
          title: "Read file?",
          metadata: { label: "file" },
          time: { created: 10 },
        },
      },
      { type: "permission.asked", properties: { sessionID: "mine", id: "no-tool" } },
    ]);
    source.sessions[0] = { ...eventSession("mine"), title: "after gap" };
    source.end();
    await source.log.until((event) => event.type === LegacyEventType.SessionUpdated, "reconnect");
    expect(source.log.since(0).filter((event) => event.type.startsWith("permission."))).toEqual(
      notifications,
    );
  });
});
