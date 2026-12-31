import { setImmediate } from "node:timers/promises";
import { expect, spyOn, test, vi } from "bun:test";
import type {
  OpenCodeEvent,
  PermissionAsked,
  SessionCompactionStarted,
  SessionForked,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
  SessionMessageUser,
  SessionReasoningDelta,
  SessionReasoningEnded,
  SessionReasoningStarted,
  SessionRenamed,
  SessionTextDelta,
  SessionTextEnded,
  SessionTextStarted,
  SessionToolCalled,
  SessionToolProgress,
  SessionToolSuccess,
} from "@opencode/client";
import { EventQueue, type NativeEvent } from "../src/client/event-queue.js";
import type { LegacyEvent } from "../src/client/events.js";
import { todoCheckpointKey, writtenTodosKey } from "../src/client/todos.js";
import {
  LegacyEventType,
  MessageRole,
  NativeTool,
  SessionEventType,
  TodoPriority,
} from "../src/enums.js";
import { NativeSessionHook } from "../src/hooks.js";
import { markerMetadata } from "../src/session/markers.js";
import { EventSource, eventSession } from "./fixtures/client-plugin/event-source.js";
import { idleOf } from "./fixtures/client-plugin/events.js";
import { hostRecords } from "./fixtures/client-plugin/history-records.js";

type Content = SessionMessageAssistant["content"][number];

/** A running assistant; the seed's history boundary for an idle fixture session is 1. */
function assistant(text: string | Content[], id = "assistant"): SessionMessageAssistant {
  return {
    id,
    type: "assistant",
    agent: "agent",
    time: { created: 2 },
    model: { id: "m", providerID: "p" },
    content: typeof text === "string" ? [{ type: "text", text }] : text,
  };
}

function user(id: string, created: number): SessionMessageUser {
  return { id, type: "user", time: { created }, text: id };
}

let order = 0;
const durable = (sessionID: string) => ({
  aggregateID: sessionID,
  seq: ++order,
  version: 1 as const,
});
const base = () => ({ id: `event-${++order}`, created: order });

function delta(
  sessionID: string,
  index: number,
  assistantMessageID = "assistant",
  text = "x",
  ordinal = 0,
): SessionTextDelta {
  return {
    id: String(index),
    created: index,
    type: SessionEventType.TextDelta,
    data: { sessionID, assistantMessageID, ordinal, delta: text },
  };
}

function reasoningDelta(sessionID: string, text: string, ordinal = 0): SessionReasoningDelta {
  return {
    ...base(),
    type: SessionEventType.ReasoningDelta,
    data: { sessionID, assistantMessageID: "assistant", ordinal, delta: text },
  };
}

function textStarted(sessionID: string, ordinal = 0): SessionTextStarted {
  return {
    ...base(),
    type: SessionEventType.TextStarted,
    durable: durable(sessionID),
    data: { sessionID, assistantMessageID: "assistant", ordinal },
  };
}

function reasoningStarted(sessionID: string, ordinal = 0): SessionReasoningStarted {
  return {
    ...base(),
    type: SessionEventType.ReasoningStarted,
    durable: durable(sessionID),
    data: { sessionID, assistantMessageID: "assistant", ordinal },
  };
}

function textEnded(sessionID: string, text: string, ordinal = 0): SessionTextEnded {
  return {
    ...base(),
    type: SessionEventType.TextEnded,
    durable: durable(sessionID),
    data: { sessionID, assistantMessageID: "assistant", ordinal, text },
  };
}

function reasoningEnded(sessionID: string, text: string, ordinal = 0): SessionReasoningEnded {
  return {
    ...base(),
    type: SessionEventType.ReasoningEnded,
    durable: durable(sessionID),
    data: { sessionID, assistantMessageID: "assistant", ordinal, text },
  };
}

function renamed(sessionID: string): SessionRenamed {
  return {
    ...base(),
    type: SessionEventType.Renamed,
    durable: durable(sessionID),
    data: { sessionID, title: "renamed" },
  };
}

function compactionStarted(sessionID: string): SessionCompactionStarted {
  return {
    ...base(),
    type: SessionEventType.CompactionStarted,
    durable: durable(sessionID),
    data: { sessionID, reason: "auto" },
  };
}

function toolCalled(sessionID: string): SessionToolCalled {
  return {
    ...base(),
    type: SessionEventType.ToolCalled,
    durable: durable(sessionID),
    data: {
      sessionID,
      assistantMessageID: "assistant",
      id: "call",
      input: { command: "ls" },
      executed: true,
    },
  };
}

function progress(sessionID: string, step: number, id = "call"): SessionToolProgress {
  return {
    ...base(),
    type: SessionEventType.ToolProgress,
    data: { sessionID, assistantMessageID: "assistant", id, metadata: { step } },
  };
}

function toolSuccess(sessionID: string, assistantMessageID = "assistant"): SessionToolSuccess {
  return {
    ...base(),
    type: SessionEventType.ToolSuccess,
    durable: { ...durable(sessionID), version: 2 },
    data: {
      sessionID,
      assistantMessageID,
      id: "call",
      content: [{ type: "text", text: "done" }],
      executed: true,
    },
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

const partOf =
  (id: string) =>
  (event: LegacyEvent): boolean =>
    event.type === LegacyEventType.MessagePartUpdated && event.properties.part.id === id;

const updatedOf =
  (sessionID: string) =>
  (event: LegacyEvent): boolean =>
    event.type === LegacyEventType.SessionUpdated && event.properties.info.id === sessionID;

function deltas(events: readonly LegacyEvent[]) {
  return events.flatMap((event) =>
    event.type === LegacyEventType.MessagePartDelta ? [event.properties] : [],
  );
}

function firstArguments(spy: {
  readonly mock: { readonly calls: readonly unknown[][] };
}): unknown[] {
  return spy.mock.calls.map((call) => call[0]);
}

/** Holds the worker on the `gate` session's read, so the events sent meanwhile form one batch. */
async function batched(source: EventSource, events: readonly OpenCodeEvent[]): Promise<void> {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = source.read;
  source.read = async (id) => {
    if (id !== "gate") return await read(id);
    reading.resolve();
    await release.promise;
    return [];
  };
  try {
    await source.send(renamed("gate"));
    await reading.promise;
    for (const event of events) await source.send(event);
  } finally {
    source.read = read;
    release.resolve();
  }
}

function reads(source: EventSource, sessionID: string) {
  return {
    gets: source.gets.filter((id) => id === sessionID).length,
    contexts: source.contexts.filter((id) => id === sessionID).length,
  };
}

test("text fragments stream from their payloads without reads, ahead of the final text and idle", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"));
  let text = "";
  source.read = async () => [assistant(text)];
  await source.run(
    async () => {
      await source.send(textStarted("stream"));
      await source.log.until(partOf("assistant:0"), "the started text part");
      const before = reads(source, "stream");
      for (let i = 0; i < 12; i++) {
        await source.send(delta("stream", i));
        await setImmediate();
      }
      // A lifecycle read in mid-stream shows the durable, still empty text.
      const mid = source.log.mark();
      await source.send(renamed("stream"));
      await source.log.until(updatedOf("stream"), "the mid-stream rename", mid);
      expect(reads(source, "stream")).toEqual({
        gets: before.gets + 1,
        contexts: before.contexts + 1,
      });
      expect(source.log.since(mid).filter(partOf("assistant:0"))).toEqual([]);
      const streamed = deltas(source.log.since(0));
      expect(streamed.map(({ delta: value }) => value).join("")).toBe("x".repeat(12));
      expect(
        new Set(streamed.map(({ messageID, partID, field }) => `${messageID} ${partID} ${field}`)),
      ).toEqual(new Set(["assistant assistant:0 text"]));

      text = "x".repeat(12);
      await source.send(textEnded("stream", text));
      await source.send(finish("stream"));
      await source.log.until(idleOf("stream"), "idle after the stream");
      const types = source.log
        .since(0)
        .map((event) =>
          event.type === LegacyEventType.MessagePartUpdated && event.properties.part.type === "text"
            ? `text:${event.properties.part.text}`
            : event.type,
        );
      const final = types.indexOf(`text:${text}`);
      expect(types.filter((type) => type === `text:${text}`)).toHaveLength(1);
      expect(types.lastIndexOf(LegacyEventType.MessagePartDelta)).toBeLessThan(final);
      expect(final).toBeLessThan(types.indexOf(LegacyEventType.SessionIdle));
    },
    { passiveMs: 60_000 },
  );
});

test("reasoning and text fragments keep their own parts and fields", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"));
  source.read = async () => [
    assistant([
      { type: "reasoning", text: "", time: { created: 2 } },
      { type: "text", text: "" },
    ]),
  ];
  await source.run(
    async () => {
      await source.send(reasoningStarted("stream"));
      await source.send(textStarted("stream"));
      await source.log.until(partOf("assistant:1"), "the started parts");
      const mark = source.log.mark();
      await source.send(reasoningDelta("stream", "r1"));
      await source.send(delta("stream", 1, "assistant", "t1"));
      await source.send(reasoningDelta("stream", "r2"));
      await source.send(renamed("stream"));
      await source.log.until(updatedOf("stream"), "the barrier", mark);
      expect(
        deltas(source.log.since(mark)).map(({ partID, field, delta: value }) => [
          partID,
          field,
          value,
        ]),
      ).toEqual([
        ["assistant:0", "reasoning", "r1"],
        ["assistant:1", "text", "t1"],
        ["assistant:0", "reasoning", "r2"],
      ]);
    },
    { passiveMs: 60_000 },
  );
});

test("the queue merges back-to-back fragments only within one part", async () => {
  const queue = new EventQueue(60_000);
  const second: SessionTextDelta = {
    ...delta("stream", 4, "assistant", "d"),
    data: { ...delta("stream", 4, "assistant", "d").data, ordinal: 1 },
  };
  const items: NativeEvent[] = [
    delta("stream", 0, "assistant", "a"),
    delta("stream", 1, "assistant", "b"),
    reasoningDelta("stream", "r"),
    delta("stream", 2, "assistant", "c"),
    second,
    delta("other", 5, "assistant", "e"),
    progress("stream", 1),
    progress("stream", 2),
    progress("stream", 3, "other"),
  ];
  for (const item of items) queue.push(item);
  queue.flush();
  const batch = await queue.take();
  queue.stop();
  expect(
    batch.map((item) => {
      if (typeof item !== "object" || !("type" in item)) return "control";
      if (item.type === SessionEventType.ToolProgress)
        return `${item.type} ${item.data.id} ${JSON.stringify(item.data.metadata)}`;
      if (item.type === SessionEventType.TextDelta || item.type === SessionEventType.ReasoningDelta)
        return `${item.type} ${item.data.sessionID} ${item.data.ordinal} ${item.data.delta}`;
      return item.type;
    }),
  ).toEqual([
    "session.text.delta stream 0 ab",
    "session.reasoning.delta stream 0 r",
    "session.text.delta stream 0 c",
    "session.text.delta stream 1 d",
    "session.text.delta other 0 e",
    'session.tool.progress call {"step":2}',
    'session.tool.progress other {"step":3}',
  ]);
});

test("tool progress replaces the running part's metadata without a read and stops at success", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("tool"));
  const tool = (state: Extract<Content, { type: "tool" }>["state"]): Content => ({
    type: "tool",
    id: "call",
    name: "bash",
    time: { created: 2, ran: 3 },
    state,
  });
  let content = tool({ status: "running", input: { command: "ls" }, metadata: {} });
  source.read = async () => [assistant([content])];
  const running = (events: readonly LegacyEvent[]) =>
    events.flatMap((event) =>
      partOf("assistant:tool:call")(event) &&
      event.type === LegacyEventType.MessagePartUpdated &&
      event.properties.part.type === "tool" &&
      event.properties.part.state.status === "running"
        ? [event.properties.part.state]
        : [],
    );
  await source.run(
    async () => {
      await source.send(toolCalled("tool"));
      await source.log.until(partOf("assistant:tool:call"), "the running tool");
      const before = reads(source, "tool");
      const mark = source.log.mark();
      await source.send(progress("tool", 1));
      await setImmediate();
      await source.send(progress("tool", 2));
      await source.send(renamed("tool"));
      await source.log.until(updatedOf("tool"), "the barrier", mark);
      expect(reads(source, "tool")).toEqual({
        gets: before.gets + 1,
        contexts: before.contexts + 1,
      });
      const states = running(source.log.since(mark));
      expect(states.at(-1)).toMatchObject({ input: { command: "ls" }, metadata: { step: 2 } });

      content = tool({
        status: "completed",
        input: { command: "ls" },
        content: [{ type: "text", text: "done" }],
      });
      const done = source.log.mark();
      await source.send(toolSuccess("tool"));
      await source.log.until(
        (event) =>
          partOf("assistant:tool:call")(event) &&
          event.type === LegacyEventType.MessagePartUpdated &&
          event.properties.part.type === "tool" &&
          event.properties.part.state.status === "completed",
        "the completed tool",
        done,
      );
      await source.send(progress("tool", 3));
      await source.send(renamed("tool"));
      await source.log.until(updatedOf("tool"), "the barrier after success", done);
      expect(running(source.log.since(done))).toEqual([]);
    },
    { passiveMs: 60_000 },
  );
});

test("a reconnect drops fragment tracking from before the gap", async () => {
  const source = new EventSource();
  const marker = eventSession("marker");
  source.sessions.push(eventSession("stream"), marker);
  source.read = async (id) => (id === "stream" ? [assistant("")] : []);
  await source.run(async () => {
    await source.send(textStarted("stream"));
    await source.log.until(partOf("assistant:0"), "the started text part");
    await source.send(delta("stream", 0));
    await source.log.until(
      (event) => event.type === LegacyEventType.MessagePartDelta,
      "a fragment before the gap",
    );
    // The idle stream is unchanged, so the resync does not read it again.
    source.sessions[1] = { ...marker, title: "after gap" };
    source.end();
    await source.log.until(updatedOf("marker"), "the resync");
    const mark = source.log.mark();
    await source.send(delta("stream", 1));
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "a barrier after the gap", mark);
    expect(deltas(source.log.since(mark))).toEqual([]);
  });
});

test("consecutive parts of one kind in one batch get only their own fragments, never after their final value", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"), eventSession("gate"));
  source.read = async (id) =>
    id === "stream"
      ? [
          assistant([
            { type: "reasoning", text: "r0", time: { created: 2, completed: 3 } },
            { type: "reasoning", text: "", time: { created: 3 } },
            { type: "text", text: "AAA" },
            { type: "text", text: "" },
          ]),
        ]
      : [];
  await source.run(async () => {
    const mark = source.log.mark();
    await batched(source, [
      reasoningStarted("stream"),
      reasoningDelta("stream", "r0"),
      reasoningEnded("stream", "r0"),
      reasoningStarted("stream", 1),
      reasoningDelta("stream", "r1", 1),
      textStarted("stream"),
      delta("stream", 0, "assistant", "AAA"),
      textEnded("stream", "AAA"),
      textStarted("stream", 1),
      delta("stream", 1, "assistant", "B", 1),
    ]);
    await source.send(renamed("stream"));
    await source.log.until(updatedOf("stream"), "the barrier", mark);
    const relayed = source.log.since(mark).flatMap((event) => {
      if (event.type === LegacyEventType.MessagePartDelta)
        return [`delta ${event.properties.partID} ${event.properties.delta}`];
      if (event.type !== LegacyEventType.MessagePartUpdated) return [];
      const { part } = event.properties;
      return part.type === "text" || part.type === "reasoning"
        ? [`part ${part.id} ${part.text}`]
        : [];
    });
    expect(relayed).toEqual([
      "part assistant:0 r0",
      "part assistant:1 ",
      "part assistant:2 AAA",
      "part assistant:3 ",
      "delta assistant:1 r1",
      "delta assistant:3 B",
    ]);
  });
});

test("a fragment behind a snapshot that already ended its part goes nowhere", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"));
  // The read for the first start already shows that part ended and the next one open.
  source.read = async () => [
    assistant([
      { type: "text", text: "AAA" },
      { type: "text", text: "" },
    ]),
  ];
  await source.run(
    async () => {
      await source.send(textStarted("stream"));
      await source.log.until(partOf("assistant:1"), "the snapshot ahead of the stream");
      const mark = source.log.mark();
      await source.send(delta("stream", 0, "assistant", "AAA"));
      await source.send(textEnded("stream", "AAA"));
      await source.send(textStarted("stream", 1));
      await source.send(delta("stream", 1, "assistant", "B", 1));
      await source.send(renamed("stream"));
      await source.log.until(updatedOf("stream"), "the barrier", mark);
      expect(
        deltas(source.log.since(mark)).map(({ partID, delta: value }) => [partID, value]),
      ).toEqual([["assistant:1", "B"]]);
    },
    { passiveMs: 60_000 },
  );
});

test("fragments after a batch the bridge cannot read wait for its next snapshot", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"), eventSession("marker"));
  let unreadable = false;
  source.read = async (id) => {
    if (id !== "stream") return [];
    if (unreadable) throw new Error("fixture context failure");
    return [assistant("")];
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(
      async () => {
        await source.send(textStarted("stream"));
        await source.log.until(partOf("assistant:0"), "the started text part");
        unreadable = true;
        const mark = source.log.mark();
        await source.send(renamed("stream"));
        await source.send(delta("stream", 0, "assistant", "dropped"));
        await source.send(renamed("marker"));
        await source.log.until(updatedOf("marker"), "the barrier", mark);
        expect(deltas(source.log.since(mark))).toEqual([]);

        unreadable = false;
        const recovered = source.log.mark();
        await source.send(renamed("stream"));
        await source.send(delta("stream", 1, "assistant", "kept"));
        await source.send(renamed("marker"));
        await source.log.until(updatedOf("marker"), "the barrier after recovery", recovered);
        expect(deltas(source.log.since(recovered)).map(({ delta: value }) => value)).toEqual([
          "kept",
        ]);
      },
      { passiveMs: 60_000 },
    );
    expect(firstArguments(errors)).toContain("Client bridge skipped events it could not snapshot");
  } finally {
    errors.mockRestore();
  }
});

test("a lone fragment flushes without a barrier and stopping cancels a pending window", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"));
  source.read = async () => [assistant("")];
  await source.run(async () => {
    await source.send(textStarted("stream"));
    await source.log.until(partOf("assistant:0"), "the started text part");
    await source.send(delta("stream", 0, "assistant", "a"));
    await source.log.until(
      (event) => event.type === LegacyEventType.MessagePartDelta,
      "the fragment deadline",
    );
    expect(source.contexts).toEqual(["stream"]);
  });
  const pending = new EventSource();
  pending.sessions.push(eventSession("stream"));
  pending.read = async () => [assistant("")];
  await pending.run(
    async (events) => {
      await pending.send(textStarted("stream"));
      await pending.log.until(partOf("assistant:0"), "the started text part");
      await pending.send(delta("stream", 0, "assistant", "b"));
      await events.stop();
      expect(deltas(pending.log.since(0))).toEqual([]);
    },
    { passiveMs: 60_000 },
  );
});

test("a continuously ready stream cannot starve the first fragment deadline", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("stream"));
  source.read = async () => [assistant("")];
  await source.run(async () => {
    await source.send(textStarted("stream"));
    await source.log.until(partOf("assistant:0"), "the started text part");
    const relayed = () => deltas(source.log.since(0)).length > 0;
    // No timer turns and no barrier: the producer stays ready until the first fragment goes out.
    const deadline = performance.now() + 1_000;
    for (let i = 0; !relayed() && performance.now() < deadline; i++)
      await source.send(delta("stream", i));
    expect(relayed()).toBe(true);
  });
});

test("message events behind a costly snapshot share the next one, read once an idle ends their wait", async () => {
  const source = new EventSource();
  const session = eventSession("stream");
  source.sessions.push(session);
  source.read = async () => [assistant("done")];
  // The bridge times its reads by this clock, which only the costly read below moves.
  let clock = performance.now();
  const now = spyOn(performance, "now").mockImplementation(() => clock);
  try {
    await source.run(async () => {
      await source.send(textStarted("stream"));
      await source.log.until(partOf("assistant:0"), "the first snapshot");
      source.read = async () => {
        clock += 60_000;
        return [assistant("done")];
      };
      const costly = source.log.mark();
      await source.send(renamed("stream"));
      await source.log.until(updatedOf("stream"), "the costly snapshot", costly);
      // Nothing costly came before this event, so it did not wait.
      expect(source.contexts).toHaveLength(2);

      source.read = async () => [assistant("changed")];
      const paced = source.log.mark();
      // Only the idle can end the wait, however long the sends below take.
      vi.useFakeTimers();
      await source.send(textEnded("stream", "changed"));
      await source.send(toolCalled("stream"));
      await source.send(toolSuccess("stream"));
      await setImmediate();
      expect(source.contexts).toHaveLength(2);
      session.time.idle = 15;
      await source.send(finish("stream"));
      await source.log.until(idleOf("stream"), "the idle", paced);
      expect(source.contexts).toHaveLength(3);
      // OmO acts on the idle status, and takes a message update behind it for new activity.
      expect(source.log.since(paced).map(({ type }) => type)).toEqual([
        LegacyEventType.MessagePartUpdated,
        LegacyEventType.SessionStatus,
        LegacyEventType.SessionIdle,
      ]);
    });
  } finally {
    vi.useRealTimers();
    now.mockRestore();
  }
});

test.each(["live", "behind a gap"] as const)(
  "a child that failed %s has left its parent's rows once OmO hears of it",
  async (how) => {
    const source = new EventSource();
    const child = { ...eventSession("child"), parentID: "parent" };
    child.time = { ...child.time, busy: 1 };
    source.sessions.push(eventSession("parent"), child);
    const error = { type: "api", message: "provider failed" };
    await source.run(async (events) => {
      const rows = async () =>
        (await events.watchSubagents({ sessionID: "parent" }, AbortSignal.timeout(5_000))).rows;
      expect(await rows()).toHaveLength(1);
      child.time = { ...child.time, idle: 15 };
      source.read = async () => [
        { id: "terminal", type: "idle", outcome: "failed", time: { created: 15 }, error },
      ];
      let heard: ReturnType<typeof rows> | undefined;
      const failure = source.log.until((event) => {
        if (event.type !== LegacyEventType.SessionError) return false;
        heard ??= rows();
        return true;
      }, "the child's error");
      if (how === "live")
        await source.send({
          ...finish("child"),
          type: SessionEventType.ExecutionFailed,
          data: { sessionID: "child", error },
        });
      else source.end();
      await failure;
      expect(await heard).toEqual([]);
    });
  },
);

/** The errors OmO was told a session's assistant messages have. */
const assistantErrors = (events: readonly LegacyEvent[]): unknown[] =>
  events.flatMap((event) =>
    event.type === LegacyEventType.MessageUpdated &&
    event.properties.info.role === MessageRole.Assistant
      ? [event.properties.info.error]
      : [],
  );

const sessionErrors = (events: readonly LegacyEvent[]): unknown[] =>
  events.flatMap((event) =>
    event.type === LegacyEventType.SessionError ? [event.properties] : [],
  );

test.each(["live", "behind a gap"] as const)(
  "a failed turn %s reaches OmO as one error it may act on, with its model, and a step OpenCode retries as none",
  async (how) => {
    const source = new EventSource();
    const session = eventSession("mine");
    session.time = { ...session.time, busy: 2 };
    source.sessions.push(session);
    source.read = async () => [user("user", 2)];
    const error = { type: "provider.internal", message: "Overloaded", status: 200 };
    const step = (id: string, created: number): SessionMessageAssistant => ({
      ...assistant("half", id),
      time: { created, completed: created },
      finish: "error",
      error,
    });
    const failStep = async (id: string): Promise<void> => {
      const mark = source.log.mark();
      await source.send({
        ...base(),
        type: SessionEventType.StepFailed,
        durable: durable("mine"),
        data: { sessionID: "mine", assistantMessageID: id, error },
      });
      await source.send(renamed("mine"));
      await source.log.until(updatedOf("mine"), `the event behind step ${id}`, mark);
    };
    await source.run(async () => {
      source.read = async () => [user("user", 2), step("retried", 3)];
      await failStep("retried");
      session.time = { ...session.time, idle: 5 };
      source.read = async () => [
        user("user", 2),
        step("retried", 3),
        step("last", 4),
        { id: "terminal", type: "idle", outcome: "failed", time: { created: 5 }, error },
      ];
      if (how === "live") {
        await failStep("last");
        await source.send({
          ...finish("mine"),
          type: SessionEventType.ExecutionFailed,
          created: 5,
          data: { sessionID: "mine", error },
        });
      } else source.end();
      await source.log.until(idleOf("mine"), "the failed turn's idle");
    });
    const events = source.log.since(0, "mine");
    // Each failed step is told, but under a name none of OmO's fallbacks acts on.
    const muted = { name: "MessageAbortedError", data: { message: "" } };
    expect(assistantErrors(events)).toEqual([muted, muted]);
    expect(sessionErrors(events)).toEqual([
      {
        sessionID: "mine",
        error: { name: "APIError", data: { message: "Overloaded", isRetryable: true } },
        providerID: "p",
        modelID: "m",
      },
    ]);
    expect(events.at(-1)?.type).toBe(LegacyEventType.SessionIdle);
    // The text the failed steps wrote is still told.
    expect(events.filter(partOf("last:0"))).toHaveLength(1);
  },
);

test.each([
  // OmO takes a hard limit from the message's update and declines it as a session error.
  { message: "Reached its hard billing limit", status: 402, type: "provider.quota", told: true },
  { message: "The terminal quota is exhausted", status: 402, type: "provider.quota", told: true },
  { message: "A non-terminal quota is low", status: 402, type: "provider.quota", told: false },
  { message: "Insufficient credits", status: 402, type: "provider.quota", told: false },
  // OmO sends a refused request again unless its error says that a retry is no use.
  { message: "Filtered", status: 400, type: "provider.content-filter", told: false },
  { message: "Unprocessable", status: 422, type: "provider.unknown", told: false },
])(
  'a $status that says "$message" stays one for OmO to act on once',
  async ({ message, status, type, told }) => {
    const source = new EventSource();
    const session = eventSession("mine");
    source.sessions.push(session);
    source.read = async () => [user("user", 2)];
    const error = { type, message, status };
    await source.run(async () => {
      session.time = { ...session.time, idle: 4 };
      source.read = async () => [
        user("user", 2),
        { ...assistant([], "last"), time: { created: 3, completed: 3 }, finish: "error", error },
        { id: "terminal", type: "idle", outcome: "failed", time: { created: 4 }, error },
      ];
      await source.send({
        ...finish("mine"),
        type: SessionEventType.ExecutionFailed,
        created: 4,
        data: { sessionID: "mine", error },
      });
      await source.log.until(idleOf("mine"), "the failed turn's idle");
    });
    const events = source.log.since(0, "mine");
    const real = { name: "APIError", data: { message, isRetryable: false, statusCode: status } };
    expect(assistantErrors(events)).toEqual([
      told ? real : { name: "MessageAbortedError", data: { message: "" } },
    ]);
    expect(sessionErrors(events)).toEqual([
      { sessionID: "mine", error: real, providerID: "p", modelID: "m" },
    ]);
  },
);

test.each(["move", "delete", "disconnect"] as const)(
  "a %s flushes the pending fragment prefix",
  async (barrier) => {
    const source = new EventSource();
    const session = eventSession("stream");
    source.sessions.push(session);
    source.read = async () => [assistant("")];
    await source.run(
      async () => {
        await source.send(textStarted(session.id));
        await source.log.until(partOf("assistant:0"), "the started text part");
        const mark = source.log.mark();
        await source.send(delta(session.id, 0));
        const common = { id: "barrier", created: 3, data: { sessionID: session.id } };
        const stamp = { aggregateID: session.id, seq: 1 };
        if (barrier === "disconnect") source.end();
        else if (barrier === "move")
          await source.send({
            ...common,
            type: SessionEventType.Moved,
            durable: { ...stamp, version: 1 },
            data: { ...common.data, projectID: session.projectID, location: session.location },
          });
        else
          await source.send({
            ...common,
            type: SessionEventType.Deleted,
            durable: { ...stamp, version: 2 },
          });
        const last =
          barrier === "delete"
            ? LegacyEventType.SessionDeleted
            : barrier === "move"
              ? LegacyEventType.SessionUpdated
              : LegacyEventType.MessagePartDelta;
        await source.log.until((event) => event.type === last, barrier, mark);
        const types = source.log.since(mark).map((event) => event.type);
        const fragment = types.indexOf(LegacyEventType.MessagePartDelta);
        expect(fragment).toBeGreaterThanOrEqual(0);
        expect(fragment).toBeLessThanOrEqual(types.indexOf(last));
      },
      { passiveMs: 60_000 },
    );
  },
);

test("the seed records settled history silently and baselines busy sessions", async () => {
  const source = new EventSource();
  const idle: SessionInfo = { ...eventSession("idle"), time: { created: 0, updated: 5, idle: 5 } };
  const busy: SessionInfo = { ...eventSession("busy"), time: { created: 0, updated: 4, busy: 3 } };
  source.sessions.push(idle, busy);
  const failed: SessionMessageAssistant = {
    ...assistant("partial", "failed"),
    time: { created: 2, completed: 3 },
    error: { type: "api", message: "old failure" },
  };
  let resumed = false;
  const history: Record<string, SessionMessageInfo[]> = {
    idle: [user("first", 1), failed],
    busy: [user("asked", 3), assistant("", "streaming")],
    fresh: [user("hello", 1)],
  };
  source.read = async (id) => [
    ...(history[id] ?? []),
    ...(resumed && id === "idle" ? [user("next", 10)] : []),
  ];
  await source.run(async () => {
    expect(source.contexts).toEqual(["busy"]);
    expect(source.log.since(0)).toEqual([]);
    await source.send(delta("busy", 0, "streaming"));
    await source.log.until(
      (event) => event.type === LegacyEventType.MessagePartDelta,
      "a fragment for a part the seed saw open",
    );
    expect(deltas(source.log.since(0))).toEqual([
      {
        sessionID: "busy",
        messageID: "streaming",
        partID: "streaming:0",
        field: "text",
        delta: "x",
      },
    ]);
    expect(source.contexts).toEqual(["busy"]);

    const message =
      (id: string) =>
      (event: LegacyEvent): boolean =>
        event.type === LegacyEventType.MessageUpdated && event.properties.info.id === id;
    resumed = true;
    await source.send(renamed("idle"));
    await source.log.until(message("next"), "the idle session's next turn");
    source.sessions.push(eventSession("fresh"));
    await source.send(renamed("fresh"));
    await source.log.until(message("hello"), "a session the seed never saw");
    const messages = source.log
      .since(0)
      .flatMap((event) =>
        event.type === LegacyEventType.MessageUpdated ? [event.properties.info.id] : [],
      );
    expect(messages).toEqual(["next", "hello"]);
  });
});

test("a busy session whose seed read fails still sends its running turn, but not its history", async () => {
  const source = new EventSource();
  source.sessions.push({
    ...eventSession("busy"),
    time: { created: 0, updated: 9, idle: 2, busy: 3 },
  });
  const old: SessionMessageAssistant = {
    ...assistant("old", "old"),
    time: { created: 1, completed: 2 },
    error: { type: "api", message: "old failure" },
  };
  let text = "";
  let seeding = true;
  source.read = async () => {
    if (seeding) {
      seeding = false;
      throw new Error("fixture seed read failure");
    }
    return [user("first", 1), old, user("asked", 3), { ...assistant(text), time: { created: 4 } }];
  };
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await source.run(async () => {
      expect(source.contexts).toEqual(["busy"]);
      text = "final";
      await source.send(textEnded("busy", "final"));
      await source.send(finish("busy"));
      await source.log.until(idleOf("busy"), "the running turn's idle");
      const sent = source.log.since(0).flatMap((event) => {
        if (event.type === LegacyEventType.MessageUpdated) return [event.properties.info.id];
        if (event.type !== LegacyEventType.MessagePartUpdated) return [];
        const { part } = event.properties;
        return part.type === "text" ? [`${part.id} ${part.text}`] : [];
      });
      expect(sent).toEqual(["asked", "asked:text asked", "assistant", "assistant:0 final"]);
    });
    expect(firstArguments(warnings)).toContain(
      "Client bridge could not seed an active session's context",
    );
  } finally {
    warnings.mockRestore();
  }
});

test("a busy session holding an unknown record and bad metadata still seeds, with the sessions after it", async () => {
  const source = new EventSource();
  const child = (id: string, created: number): SessionInfo => ({
    ...eventSession(id),
    parentID: "seed-root",
    time: { created, updated: 4, busy: 3 },
  });
  source.sessions.push(
    eventSession("seed-root"),
    child("seed-poisoned", 1),
    child("seed-later", 2),
  );
  // The first listing outlasts startMs, so a watch can ask before the seed that follows lands.
  const stalled = Promise.withResolvers<SessionInfo[]>();
  let first = true;
  source.list = async (directory) => {
    if (first) {
      first = false;
      return await stalled.promise;
    }
    return source.sessions.filter((session) => session.location.directory === directory);
  };
  const poisoned = hostRecords([
    {
      type: "user",
      id: "asked",
      time: { created: 3 },
      text: "asked",
      metadata: { [markerMetadata]: "oops" },
    },
    { type: "future-record", id: "future", time: { created: 3 } },
    assistant("", "streaming"),
  ]);
  source.read = async (id) =>
    id === "seed-poisoned" ? poisoned : [user("asked", 3), assistant("", "streaming")];
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(
      async (events) => {
        const signal = AbortSignal.timeout(10_000);
        const unseeded = await events.watchSubagents({ sessionID: "seed-root" }, signal);
        expect(unseeded.rows).toEqual([]);
        const seeded = await events.watchSubagents(
          { sessionID: "seed-root", cursor: unseeded.cursor },
          signal,
        );
        expect(seeded.cursor).not.toBe(unseeded.cursor);
        expect(seeded.rows.map((row) => row.id)).toEqual(["seed-poisoned", "seed-later"]);
        expect(events.subagents("seed-root").map((row) => row.id)).toEqual([
          "seed-poisoned",
          "seed-later",
        ]);
        expect(source.contexts.toSorted()).toEqual(["seed-later", "seed-poisoned"]);
        // A later batch reads and diffs the session again without saying it twice.
        await source.send(renamed("seed-poisoned"));
        await source.log.until(updatedOf("seed-poisoned"), "the poisoned session's rename");
        expect(source.contexts.filter((id) => id === "seed-poisoned")).toHaveLength(2);
      },
      { startMs: 50 },
    );
    expect(firstArguments(errors)).toEqual(["Client bridge could not load sessions; retrying"]);
    expect(warnings.mock.calls).toEqual([
      [
        "omsago: Ignoring stored metadata of an unexpected shape",
        { sessionID: "seed-poisoned", key: markerMetadata },
      ],
      [
        "omsago: Skipping a native record type this build does not know",
        { sessionID: "seed-poisoned", type: "future-record" },
      ],
    ]);
  } finally {
    stalled.resolve([]);
    warnings.mockRestore();
    errors.mockRestore();
  }
});

test("seeds and resyncs list only this location and read at most four busy sessions at once", async () => {
  const source = new EventSource();
  const busy = (id: string, directory?: string): SessionInfo => ({
    ...eventSession(id, directory),
    time: { created: 0, updated: 1, busy: 1 },
  });
  const ids = Array.from({ length: 10 }, (_, i) => `mine-${i}`);
  source.sessions.push(...ids.map((id) => busy(id)), busy("theirs", "/foreign"));
  let inflight = 0;
  let peak = 0;
  source.read = async () => {
    peak = Math.max(peak, ++inflight);
    await setImmediate();
    inflight--;
    return [];
  };
  await source.run(async () => {
    expect(peak).toBe(4);
    expect(source.contexts.toSorted()).toEqual(ids.toSorted());
    source.end();
    source.sessions[0] = { ...busy("mine-0"), title: "after gap" };
    await source.log.until(updatedOf("mine-0"), "the resync");
    expect(source.lists).toEqual(["/project", "/project"]);
    expect(source.gets).not.toContain("theirs");
    expect(source.contexts).not.toContain("theirs");
  });
});

test("a failed todo checkpoint removal leaves delivery running", async () => {
  const source = new EventSource();
  source.sessions.push(
    { ...eventSession("doomed"), time: { created: 0, updated: 1, busy: 1 } },
    eventSession("other"),
  );
  let failNext = false;
  source.read = async (id) => {
    if (id === "doomed" && failNext) {
      failNext = false;
      // The resync read fails, and the session is deleted before its retry.
      source.sessions.splice(0, 1);
      throw new Error("fixture context failure");
    }
    return [];
  };
  const removed: string[] = [];
  source.remove = async (key) => {
    removed.push(key);
    throw new Error("fixture checkpoint failure");
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(async () => {
      failNext = true;
      source.end();
      await source.log.until(
        (event) =>
          event.type === LegacyEventType.SessionDeleted && event.properties.info.id === "doomed",
        "the deletion found by a catch-up retry",
      );
      await source.send(renamed("other"));
      await source.log.until(updatedOf("other"), "delivery after the failed removal");
    });
    expect(firstArguments(errors)).toContain(
      "Client bridge could not remove a deleted session's todo checkpoint",
    );
    expect(removed).toEqual([todoCheckpointKey("doomed"), writtenTodosKey("doomed")]);
  } finally {
    errors.mockRestore();
  }
});

test("an unreadable session missing from the listing catches up alone, without reconnecting", async () => {
  const source = new EventSource();
  const changed = eventSession("changed");
  source.sessions.push(eventSession("stale"), changed);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(async () => {
      const recovered = Promise.withResolvers<void>();
      let failed = false;
      source.list = async (directory) =>
        source.sessions.filter(
          (session) => session.id !== "stale" && session.location.directory === directory,
        );
      source.lookup = async (sessionID) => {
        if (sessionID === "stale") {
          if (!failed) {
            failed = true;
            throw new Error("fixture lookup failure");
          }
          recovered.resolve();
        }
        const found = source.sessions.find(({ id }) => id === sessionID);
        if (found === undefined) throw new Error(`fixture session ${sessionID} is missing`);
        return found;
      };
      source.sessions[1] = { ...changed, title: "after gap" };
      source.end();
      await source.log.until(updatedOf("changed"), "the rest of the resync");
      await recovered.promise;
      expect(source.subscriptions).toBe(2);
    });
    expect(firstArguments(errors)).toContain(
      "Client bridge could not recheck a session missing from its location",
    );
  } finally {
    errors.mockRestore();
  }
});

test("a failed seed does not fail startup, and a resync before any seed succeeds stays silent", async () => {
  const source = new EventSource();
  source.sessions.push({ ...eventSession("settled"), time: { created: 0, updated: 5, idle: 5 } });
  source.read = async () => [user("first", 1)];
  let failures = 2;
  source.list = async (directory) => {
    if (failures-- > 0) throw new Error("fixture listing failure");
    return source.sessions.filter((session) => session.location.directory === directory);
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(async (events) => {
      source.end();
      const signal = AbortSignal.timeout(10_000);
      // Until a seed lands a watch answers like a list, and holds its cursor for the seed.
      const unseeded = await events.watchSubagents({ sessionID: "settled" }, signal);
      expect(source.lists).toHaveLength(1);
      await events.watchSubagents({ sessionID: "settled", cursor: unseeded.cursor }, signal);
      expect(source.lists).toHaveLength(3);
      expect(source.subscriptions).toBe(2);
      expect(source.log.since(0)).toEqual([]);
    });
    expect(firstArguments(errors)).toContain("Client bridge could not load sessions; retrying");
  } finally {
    errors.mockRestore();
  }
});

test("a seed slower than startMs does not hold up startup", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("late"));
  const stalled = Promise.withResolvers<SessionInfo[]>();
  let first = true;
  source.list = async (directory) => {
    if (first) {
      first = false;
      return await stalled.promise;
    }
    return source.sessions.filter((session) => session.location.directory === directory);
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(
      async (events) => {
        const signal = AbortSignal.timeout(10_000);
        const unseeded = await events.watchSubagents({ sessionID: "late" }, signal);
        expect(source.lists).toHaveLength(1);
        await events.watchSubagents({ sessionID: "late", cursor: unseeded.cursor }, signal);
        expect(source.lists).toHaveLength(2);
      },
      { startMs: 50 },
    );
  } finally {
    stalled.resolve([]);
    errors.mockRestore();
  }
});

test("reconnect prefetch stays bounded behind a slow first read; apply is ordered and queued retries win", async () => {
  const source = new EventSource();
  const ids = Array.from({ length: 8 }, (_, i) => String(i));
  source.sessions.push(...ids.map((id) => eventSession(id)), eventSession("unchanged"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let inflight = 0;
  let peak = 0;
  let fail = true;
  const missedContext = new Error("fixture: missed context");
  const saved = { attempt: 1, at: 5, error: { type: "api", message: "stale" } };
  using errors = spyOn(console, "error").mockImplementation(() => {});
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
          throw missedContext;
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
  expect(errors.mock.calls).toEqual([
    ["Client bridge event subscription ended; resubscribing"],
    ["Client bridge could not resync a session", { sessionID: "2", error: missedContext }],
  ]);
});

test.each([
  ["failed", true],
  ["interrupted", true],
  ["failed", false],
] as const)(
  "reconnect delivers a missed %s execution once with terminal history present: %s",
  async (outcome, hasRecord) => {
    const source = new EventSource();
    const session = eventSession("mine");
    source.sessions.push(session, eventSession("marker"));
    const error = { type: "api", message: "provider failed" };
    const terminal: OpenCodeEvent =
      outcome === "failed"
        ? {
            ...finish("mine"),
            type: SessionEventType.ExecutionFailed,
            data: { sessionID: "mine", error },
          }
        : {
            ...finish("mine"),
            type: SessionEventType.ExecutionInterrupted,
            data: { sessionID: "mine", reason: "user" },
          };
    await source.run(async () => {
      source.sessions[0] = {
        ...session,
        outcome,
        time: { created: 0, updated: terminal.created, idle: terminal.created },
      };
      source.read = async (id) =>
        id === "mine" && hasRecord
          ? [
              {
                id: "terminal",
                type: "idle",
                outcome,
                time: { created: terminal.created },
                ...(outcome === "failed" ? { error } : {}),
              },
            ]
          : [];
      source.end();
      await source.log.until(idleOf("mine"), "recovered idle");
      await source.send({
        ...finish("mine"),
        id: "start",
        created: terminal.created - 1,
        type: SessionEventType.ExecutionStarted,
      });
      await source.send(terminal);
      await source.send(terminal);
      await source.send(renamed("marker"));
      await source.log.until(updatedOf("marker"), "a live event after the duplicate");
      const events = source.log.since(0);
      const errors = events.filter((event) => event.type === LegacyEventType.SessionError);
      expect(errors.map(({ properties }) => properties.error?.name)).toEqual([
        outcome === "failed" ? "APIError" : "MessageAbortedError",
      ]);
      expect(
        events.findIndex(({ type }) => type === LegacyEventType.SessionError) <
          events.findIndex(idleOf("mine")),
      ).toBe(hasRecord);
      expect(
        events.some(
          (event) =>
            event.type === LegacyEventType.SessionStatus && event.properties.status.type === "busy",
        ),
      ).toBe(false);
      expect(events.filter(idleOf("mine"))).toHaveLength(1);
    });
  },
);

test("a stalled live snapshot times out and catches up without blocking another session indefinitely", async () => {
  const source = new EventSource();
  const stalled = eventSession("stalled");
  source.sessions.push(stalled, eventSession("other"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<SessionMessageInfo[]>();
  let first = true;
  source.read = async (id) => {
    if (id === "stalled" && first) {
      first = false;
      entered.resolve();
      return await release.promise;
    }
    return [];
  };
  using errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await source.run(
      async () => {
        source.sessions[0] = { ...stalled, title: "catch up this session" };
        await source.send(renamed("stalled"));
        await entered.promise;
        await source.send(renamed("other"));
        await source.log.until(
          updatedOf("other"),
          "unrelated delivery after the snapshot deadline",
        );
        await source.log.until(updatedOf("stalled"), "targeted catch-up");
        expect(source.lists).toHaveLength(1);
      },
      { snapshotMs: 50 },
    );
    expect(firstArguments(errors)).toContain("Client bridge skipped events it could not snapshot");
  } finally {
    release.resolve([]);
  }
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

const copied = (n: number): string => `msg_${"a".repeat(26)}_${n}`;
const forkBoundary = { type: "through", messageID: "boundary" } as const;

function forked(sessionID: string): SessionForked {
  return {
    ...base(),
    type: SessionEventType.Forked,
    durable: { ...durable(sessionID), version: 2 },
    data: { sessionID, parentID: "source", boundary: forkBoundary },
  };
}

/** A fork's native record: its source is `fork`, never a delegating `parentID`. */
function forkOf(id: string, directory?: string): SessionInfo {
  return { ...eventSession(id, directory), fork: { sessionID: "source", boundary: forkBoundary } };
}

/** What the host shows for a fork: the records copied from its source, then its own. */
const forkRecords = (...own: SessionMessageInfo[]): SessionMessageInfo[] => [
  user(copied(1), 1),
  assistant("copied", copied(2)),
  ...own,
];

const createdOf =
  (sessionID: string) =>
  (event: LegacyEvent): boolean =>
    event.type === LegacyEventType.SessionCreated && event.properties.info.id === sessionID;

const messageOf =
  (id: string) =>
  (event: LegacyEvent): boolean =>
    event.type === LegacyEventType.MessageUpdated && event.properties.info.id === id;

/** Creations and message traffic in order; a `parentID` would show a fork taken for a task. */
function announced(events: readonly LegacyEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type === LegacyEventType.SessionCreated)
      return [`created ${event.properties.info.id} ${event.properties.info.parentID}`];
    if (event.type === LegacyEventType.MessageUpdated)
      return [`message ${event.properties.info.id}`];
    return event.type === LegacyEventType.MessagePartUpdated
      ? [`part ${event.properties.part.messageID}`]
      : [];
  });
}

test("a live fork is announced once, ahead of its own messages and without its copied history", async () => {
  const source = new EventSource();
  const marker = eventSession("marker");
  source.sessions.push(eventSession("source"), marker);
  source.read = async (id) => (id === "fork" ? forkRecords(user("own", 3)) : []);
  await source.run(async (events) => {
    source.sessions.push(forkOf("fork"));
    await source.send(forked("fork"));
    await source.log.until(partOf("own:text"), "the fork's own message");
    expect(announced(source.log.since(0))).toEqual([
      "created fork undefined",
      "message own",
      "part own",
    ]);
    // Nothing changed behind the next gap, so its resync adds nothing.
    const mark = source.log.mark();
    source.sessions[1] = { ...marker, title: "after gap" };
    source.end();
    await source.log.until(updatedOf("marker"), "the resync", mark);
    expect(announced(source.log.since(mark))).toEqual([]);
    expect(events.subagents("source")).toEqual([]);
  });
});

test("a fork missed during a disconnect is announced once by the resync, and its queued event adds nothing", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("source"), eventSession("marker"));
  source.read = async (id) => (id === "fork" ? forkRecords(user("own", 3)) : []);
  await source.run(async () => {
    source.sessions.push(forkOf("fork"));
    source.end();
    await source.log.until(messageOf("own"), "the resync");
    // An event published after the resync's reads reaches the consumer behind them.
    const mark = source.log.mark();
    await source.send(forked("fork"));
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "the barrier", mark);
    expect(announced(source.log.since(0))).toEqual([
      "created fork undefined",
      "message own",
      "part own",
    ]);
  });
});

test("a fork in another location is neither announced nor read", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("source"), eventSession("marker"));
  await source.run(async () => {
    source.sessions.push(forkOf("away", "/foreign"));
    await source.send(forked("away"));
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "the barrier");
    expect(announced(source.log.since(0))).toEqual([]);
    expect(source.gets).toContain("away");
    expect(source.contexts).not.toContain("away");
  });
});

test("a fork whose snapshot fails is announced once by the catch-up retry", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("source"), eventSession("marker"));
  source.read = async (id) => (id === "fork" ? forkRecords(user("own", 3)) : []);
  let failures = 1;
  const lookup = source.lookup;
  source.lookup = async (id) => {
    if (id === "fork" && failures-- > 0) throw new Error("fixture lookup failure");
    return await lookup(id);
  };
  using errors = spyOn(console, "error").mockImplementation(() => {});
  await source.run(async () => {
    source.sessions.push(forkOf("fork"));
    await source.send(forked("fork"));
    await source.log.until(messageOf("own"), "the catch-up retry");
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "the barrier");
    expect(announced(source.log.since(0))).toEqual([
      "created fork undefined",
      "message own",
      "part own",
    ]);
  });
  expect(firstArguments(errors)).toContain("Client bridge skipped events it could not snapshot");
});

type Item = { readonly content: string; readonly status: "pending" | "completed" };
const finished: Item[] = [{ content: "a", status: "completed" }];
const unfinished: Item[] = [
  { content: "a", status: "completed" },
  { content: "b", status: "pending" },
];

/** An assistant record whose one `todowrite` call completed with `todos`. */
function todoWrite(id: string, todos: Item[], created = 2): SessionMessageAssistant {
  return {
    ...assistant(
      [
        {
          type: "tool",
          id: "call",
          name: NativeTool.TodoWrite,
          time: { created, ran: created },
          state: {
            status: "completed",
            input: { todos },
            content: [{ type: "text", text: "done" }],
          },
        },
      ],
      id,
    ),
    time: { created },
  };
}

const legacyTodos = (todos: readonly Item[]) =>
  todos.map((todo) => ({ ...todo, priority: TodoPriority.Medium }));

const todoUpdate =
  (sessionID: string) =>
  (event: LegacyEvent): boolean =>
    event.type === LegacyEventType.TodoUpdated && event.properties.sessionID === sessionID;

function todosOf(events: readonly LegacyEvent[], sessionID: string) {
  return events.flatMap((event) =>
    event.type === LegacyEventType.TodoUpdated && event.properties.sessionID === sessionID
      ? [event.properties.todos]
      : [],
  );
}

test("a todo write missed during a disconnect reaches OmO before the recovered idle, and a quiet reconnect adds nothing", async () => {
  const source = new EventSource();
  const session = eventSession("todo");
  const marker = eventSession("marker");
  source.sessions.push(session, marker);
  let records: SessionMessageInfo[] = [todoWrite("first", finished)];
  source.read = async (id) => (id === "todo" ? records : []);
  await source.run(async () => {
    await source.send(toolSuccess("todo", "first"));
    await source.log.until(todoUpdate("todo"), "the live write");
    // The next turn's write, and its idle, happen while the feed is down.
    records = [...records, todoWrite("second", unfinished, 4)];
    source.sessions[0] = { ...session, time: { created: 0, updated: 9, idle: 9 } };
    source.end();
    await source.log.until(idleOf("todo"), "the recovered idle");
    const events = source.log.since(0);
    expect(todosOf(events, "todo")).toEqual([legacyTodos(finished), legacyTodos(unfinished)]);
    expect(
      events.filter((e) => todoUpdate("todo")(e) || idleOf("todo")(e)).map(({ type }) => type),
    ).toEqual([
      LegacyEventType.TodoUpdated,
      LegacyEventType.TodoUpdated,
      LegacyEventType.SessionIdle,
    ]);

    const before = reads(source, "todo");
    const mark = source.log.mark();
    source.sessions[1] = { ...marker, title: "after gap" };
    source.end();
    await source.log.until(updatedOf("marker"), "the second resync", mark);
    expect(reads(source, "todo")).toEqual(before);
    expect(
      source.log.since(mark).filter((e) => todoUpdate("todo")(e) || idleOf("todo")(e)),
    ).toEqual([]);
  });
});

test("a revert that hides the write clears the list, and one the records cannot place clears nothing", async () => {
  const source = new EventSource();
  const session = eventSession("todo");
  source.sessions.push(session);
  source.read = async () => [user("ask", 1), todoWrite("w", unfinished)];
  await source.run(async () => {
    await source.send(toolSuccess("todo", "w"));
    await source.log.until(todoUpdate("todo"), "the live write");
    // The staged revert names a record the history no longer holds.
    source.sessions[0] = {
      ...session,
      revert: { messageID: "missing" },
      time: { created: 0, updated: 9, idle: 9 },
    };
    source.end();
    await source.log.until(idleOf("todo"), "the idle behind an unplaceable revert");
    expect(todosOf(source.log.since(0), "todo")).toEqual([legacyTodos(unfinished)]);

    const mark = source.log.mark();
    source.sessions[0] = {
      ...session,
      revert: { messageID: "ask" },
      time: { created: 0, updated: 11, idle: 11 },
    };
    source.end();
    await source.log.until(idleOf("todo"), "the idle behind a revert before the write", mark);
    const events = source.log.since(mark);
    expect(todosOf(events, "todo")).toEqual([[]]);
    expect(
      events.filter((e) => todoUpdate("todo")(e) || idleOf("todo")(e)).map(({ type }) => type),
    ).toEqual([LegacyEventType.TodoUpdated, LegacyEventType.SessionIdle]);
  });
});

test.each([
  ["with the idle it missed", 9],
  ["with no idle missed", 4],
] as const)(
  "a failed todo lookup clears nothing, holds the idle and recovers %s",
  async (_name, idle) => {
    const source = new EventSource();
    const session: SessionInfo = {
      ...eventSession("todo"),
      time: { created: 0, updated: 1, idle: 4 },
    };
    const marker = eventSession("marker");
    source.sessions.push(session, marker);
    // The write sits behind a completed compaction, so the list comes from the stored checkpoint.
    const compacted: SessionMessageInfo = {
      id: "boundary",
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "summary",
      time: { created: 5 },
    };
    source.read = async (id) => (id === "todo" ? [compacted] : []);
    let failures = 1;
    source.stored = async (key) => {
      if (failures-- > 0) throw new Error("fixture storage failure");
      return key === todoCheckpointKey("todo")
        ? [{ boundaryID: "boundary", todos: unfinished }]
        : undefined;
    };
    using errors = spyOn(console, "error").mockImplementation(() => {});
    await source.run(async () => {
      source.sessions[0] = { ...session, time: { created: 0, updated: 9, idle } };
      source.sessions[1] = { ...marker, title: "after gap" };
      source.end();
      await source.log.until(updatedOf("marker"), "the resync");
      await source.log.until(todoUpdate("todo"), "the recovered list");
      if (idle === 9) await source.log.until(idleOf("todo"), "the held idle");
      const mark = source.log.mark();
      await source.send(renamed("marker"));
      await source.log.until(updatedOf("marker"), "the barrier", mark);
      const events = source.log.since(0);
      expect(todosOf(events, "todo")).toEqual([legacyTodos(unfinished)]);
      expect(events.some(idleOf("todo"))).toBe(idle === 9);
      if (idle === 9)
        expect(events.findIndex(todoUpdate("todo"))).toBeLessThan(events.findIndex(idleOf("todo")));
    });
    expect(firstArguments(errors)).toContain("Client bridge could not resync a session");
  },
);

test("a write the resync already delivered is not sent again when its event arrives behind the snapshot", async () => {
  const source = new EventSource();
  const session = eventSession("todo");
  source.sessions.push(session, eventSession("marker"));
  source.read = async (id) => (id === "todo" ? [todoWrite("w", unfinished)] : []);
  await source.run(async () => {
    source.sessions[0] = { ...session, time: { created: 0, updated: 9, idle: 9 } };
    source.end();
    await source.log.until(idleOf("todo"), "the resync");
    const mark = source.log.mark();
    await source.send(toolSuccess("todo", "w"));
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "the barrier", mark);
    expect(todosOf(source.log.since(0), "todo")).toEqual([legacyTodos(unfinished)]);
  });
});

test("history the seed saw counts as delivered: only a later write reaches OmO", async () => {
  const source = new EventSource();
  const busy: SessionInfo = { ...eventSession("busy"), time: { created: 0, updated: 4, busy: 3 } };
  const quiet: SessionInfo = {
    ...eventSession("quiet"),
    time: { created: 0, updated: 5, idle: 5 },
  };
  const history = {
    busy: [user("asked", 3), todoWrite("busy-old", finished, 4)],
    quiet: [user("first", 1), todoWrite("quiet-old", finished, 2)],
  };
  source.sessions.push(busy, quiet);
  source.read = async (id) => (id === "busy" || id === "quiet" ? history[id] : []);
  await source.run(async () => {
    expect(source.log.since(0)).toEqual([]);
    source.sessions[0] = { ...busy, title: "after gap" };
    source.sessions[1] = {
      ...quiet,
      title: "after gap",
      time: { created: 0, updated: 9, idle: 9 },
    };
    source.end();
    await source.log.until(idleOf("quiet"), "the first resync");
    expect(todosOf(source.log.since(0), "busy")).toEqual([]);
    expect(todosOf(source.log.since(0), "quiet")).toEqual([]);

    history.quiet = [...history.quiet, todoWrite("quiet-new", unfinished, 10)];
    const mark = source.log.mark();
    source.sessions[1] = {
      ...quiet,
      title: "after gap",
      time: { created: 0, updated: 12, idle: 12 },
    };
    source.end();
    await source.log.until(idleOf("quiet"), "the second resync", mark);
    expect(todosOf(source.log.since(mark), "quiet")).toEqual([legacyTodos(unfinished)]);
    expect(todosOf(source.log.since(0), "busy")).toEqual([]);
  });
});

test("a fork's copied todo writes are not its list, and its own write is", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("source"), eventSession("marker"));
  let records: SessionMessageInfo[] = [user(copied(1), 1), todoWrite(copied(2), finished)];
  source.read = async (id) => (id === "fork" ? records : []);
  await source.run(async () => {
    source.sessions.push(forkOf("fork"));
    source.end();
    await source.log.until(createdOf("fork"), "the resync");
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "the barrier");
    expect(todosOf(source.log.since(0), "fork")).toEqual([]);

    records = [...records, todoWrite("own", unfinished, 6)];
    await source.send(toolSuccess("fork", "own"));
    await source.log.until(todoUpdate("fork"), "the fork's own write");
    expect(todosOf(source.log.since(0), "fork")).toEqual([legacyTodos(unfinished)]);
  });
});

test("a deleted session's delivered todo state goes with it", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("todo"));
  source.read = async () => [todoWrite("w", unfinished)];
  await source.run(async () => {
    await source.send(toolSuccess("todo", "w"));
    await source.log.until(todoUpdate("todo"), "the first delivery");
    await source.send({
      ...base(),
      type: SessionEventType.Deleted,
      durable: { ...durable("todo"), version: 2 },
      data: { sessionID: "todo" },
    });
    await source.log.until(
      (event) => event.type === LegacyEventType.SessionDeleted,
      "the deletion",
    );
    // The same ID comes back with the same write, which OmO has not seen for this session.
    const mark = source.log.mark();
    await source.send(toolSuccess("todo", "w"));
    await source.log.until(todoUpdate("todo"), "the delivery after the deletion", mark);
  });
});

test("a list that moves behind a compaction checkpoint is not sent again, and a changed one is", async () => {
  const source = new EventSource();
  const session = eventSession("todo");
  source.sessions.push(session, eventSession("marker"));
  const compacted = (id: string, created: number): SessionMessageInfo => ({
    id,
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary: "summary",
    time: { created },
  });
  let records: SessionMessageInfo[] = [todoWrite("first", unfinished)];
  let checkpoint: unknown;
  let checkpointReads = 0;
  source.read = async (id) => (id === "todo" ? records : []);
  source.stored = async (key) => {
    if (key !== todoCheckpointKey("todo")) return undefined;
    checkpointReads++;
    return checkpoint;
  };
  await source.run(async () => {
    await source.send(toolSuccess("todo", "first"));
    await source.log.until(todoUpdate("todo"), "the live write");
    // Every gap changes the session, so its resync reads the records; the barrier follows it.
    const gap = async (info: SessionInfo): Promise<LegacyEvent[]> => {
      const mark = source.log.mark();
      source.sessions[0] = info;
      source.end();
      await source.log.until(updatedOf("todo"), "the resync", mark);
      await source.send(renamed("marker"));
      await source.log.until(updatedOf("marker"), "the barrier", mark);
      return source.log.since(mark);
    };
    records = [compacted("first-boundary", 5)];
    checkpoint = [{ boundaryID: "first-boundary", todos: unfinished }];
    const same = await gap({ ...session, title: "compacted", time: { created: 0, updated: 9 } });
    expect(todosOf(same, "todo")).toEqual([]);
    expect(checkpointReads).toBe(1);

    const longer = [...unfinished, { content: "c", status: "pending" } as const];
    records = [compacted("second-boundary", 8)];
    checkpoint = [{ boundaryID: "second-boundary", todos: longer }];
    const changed = await gap({ ...session, title: "again", time: { created: 0, updated: 12 } });
    expect(todosOf(changed, "todo")).toEqual([legacyTodos(longer)]);
  });
});

test("a background summary ends the compaction OmO took it for, and a running compaction does not", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("background"), eventSession("compacting"));
  const running: SessionMessageInfo = {
    id: "boundary",
    type: "compaction",
    status: "running",
    reason: "auto",
    summary: "",
    time: { created: 3 },
  };
  source.read = async (id) => [user("asked", 1), ...(id === "compacting" ? [running] : [])];
  await source.run(async () => {
    for (const sessionID of ["compacting", "background"])
      await source.hooks.get(NativeSessionHook.Compaction)?.({ sessionID, messages: [] });
    await source.log.until(
      (event) => event.type === LegacyEventType.SessionCompactionEnded,
      "the end of the background request",
    );
    expect(source.log.since(0)).toEqual([
      { type: LegacyEventType.SessionCompactionEnded, properties: { sessionID: "background" } },
    ]);
  });
});

test("a background summary requested before a compaction starts does not end that compaction", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("compacting"));
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<SessionMessageInfo[]>();
  source.read = async () => {
    asked.resolve();
    return await answer.promise;
  };
  await source.run(async () => {
    const request = source.hooks.get(NativeSessionHook.Compaction)?.({
      sessionID: "compacting",
      messages: [],
    });
    await asked.promise;
    // The request reads its records before the compaction starts and hears back after.
    await source.send(compactionStarted("compacting"));
    answer.resolve([user("asked", 1)]);
    await request;
    await source.log.until(
      (event) => event.type === LegacyEventType.SessionCompactionEnded,
      "the end of the background request",
    );
    await source.log.until(
      (event) => event.type === LegacyEventType.SessionCompactionStarted,
      "the start of the compaction",
    );
    expect(source.log.since(0).map(({ type }) => type)).toEqual([
      LegacyEventType.SessionCompactionEnded,
      LegacyEventType.SessionCompactionStarted,
    ]);
  });
});

test("a live todo write whose lookup fails reaches OmO through the catch-up it schedules", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("todo"));
  let contexts = 0;
  source.read = async (id) => {
    // The batch's snapshot is the first read; the write's own fresh read is the one that fails.
    if (id === "todo" && ++contexts === 2) throw new Error("fixture read failure");
    return id === "todo" ? [todoWrite("w", unfinished)] : [];
  };
  using errors = spyOn(console, "error").mockImplementation(() => {});
  await source.run(async () => {
    await source.send(toolSuccess("todo", "w"));
    await source.log.until(todoUpdate("todo"), "the recovered write");
    expect(todosOf(source.log.since(0), "todo")).toEqual([legacyTodos(unfinished)]);
  });
  expect(firstArguments(errors)).toContain("Client bridge skipped an event it could not deliver");
});

test("a later live change cannot overtake creation after a failed fork read", async () => {
  const source = new EventSource();
  source.sessions.push(eventSession("marker"));
  let failed = false;
  source.read = async (id) => {
    if (id !== "fork") return [];
    if (failed) return forkRecords(user("own", 3));
    failed = true;
    throw new Error("fork not yet readable");
  };
  using errors = spyOn(console, "error").mockImplementation(() => {});
  await source.run(async () => {
    source.sessions.push(forkOf("fork"));
    await source.send(forked("fork"));
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "first batch");
    await source.send(renamed("fork"));
    await source.log.until(partOf("own:text"), "a change before the retry");
    expect(announced(source.log.since(0))).toEqual([
      "created fork undefined",
      "message own",
      "part own",
    ]);
  });
  expect(firstArguments(errors)).toContain("Client bridge skipped events it could not snapshot");
});

test("late tool success for a reverted write must not restore the old list", async () => {
  const source = new EventSource();
  source.sessions.push(
    { ...eventSession("todo"), revert: { messageID: "ask" } },
    eventSession("marker"),
  );
  source.read = async (id) =>
    id === "todo" ? [user("ask", 1), todoWrite("hidden", unfinished)] : [];
  await source.run(async () => {
    await source.send(toolSuccess("todo", "hidden"));
    await source.send(renamed("marker"));
    await source.log.until(updatedOf("marker"), "the barrier");
    expect(todosOf(source.log.since(0), "todo")).toEqual([]);
  });
});
