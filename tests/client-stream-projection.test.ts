import { expect, spyOn, test } from "bun:test";
import type { SessionInfo, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";
import { legacyMessages, legacyReply, streamedParts } from "../src/client/messages.js";
import { hostRecords } from "./fixtures/client-plugin/history-records.js";

const session: SessionInfo = {
  id: "session",
  projectID: "project",
  location: { directory: "/project" },
  time: { created: 0, updated: 1 },
  model: { providerID: "selected", id: "fallback" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};

function assistant(
  content: SessionMessageAssistant["content"],
  completed?: number,
): SessionMessageAssistant {
  return {
    id: "a",
    type: "assistant",
    agent: "agent",
    time: { created: 2, ...(completed === undefined ? {} : { completed }) },
    model: { id: "m", providerID: "p" },
    content,
  };
}

const streamed = (records: SessionMessageInfo[]) =>
  legacyMessages(session, records).flatMap((message) =>
    Array.from(streamedParts(message), (open) =>
      "ordinal" in open ? `${open.part.id} #${open.ordinal}` : open.part.id,
    ),
  );

test("a running assistant streams into its last empty text, last unfinished reasoning and running tools", () => {
  expect(
    streamed([
      assistant([
        { type: "text", text: "first" },
        { type: "reasoning", text: "done", time: { created: 2, completed: 3 } },
        { type: "reasoning", text: "", time: { created: 3 } },
        {
          type: "tool",
          id: "running",
          name: "bash",
          time: { created: 2, ran: 3 },
          state: { status: "running", input: {}, metadata: {} },
        },
        {
          type: "tool",
          id: "pending",
          name: "bash",
          time: { created: 2 },
          state: { status: "streaming", input: "" },
        },
        { type: "text", text: "" },
      ]),
    ]),
  ).toEqual(["a:5 #1", "a:2 #1", "a:tool:running"]);
});

test("ended text, finished assistants and user messages take no fragments", () => {
  expect(
    streamed([
      { type: "user", id: "u", time: { created: 1 }, text: "" },
      assistant([
        { type: "text", text: "" },
        { type: "text", text: "ended" },
        { type: "reasoning", text: "done", time: { created: 2, completed: 3 } },
      ]),
    ]),
  ).toEqual([]);
  expect(
    streamed([
      assistant(
        [
          { type: "text", text: "" },
          { type: "reasoning", text: "", time: { created: 2 } },
        ],
        4,
      ),
    ]),
  ).toEqual([]);
});

test("legacy reads name native tools and their arguments the way OmO knows them", () => {
  const call = (
    name: string,
    input: Record<string, string>,
  ): SessionMessageAssistant["content"][number] => ({
    type: "tool",
    id: name,
    name,
    time: { created: 2, ran: 3 },
    state: { status: "running", input, metadata: {} },
  });
  const patchText = "*** Begin Patch\n*** Add File: a.txt\n+a\n*** End Patch";
  const tools = legacyMessages(session, [
    assistant([
      call("shell", { command: "ls" }),
      call("patch", { patchText }),
      call("read", { path: "a.txt" }),
      call("task", { prompt: "go" }),
    ]),
  ]).flatMap((message) =>
    message.parts.flatMap((part) => (part.type === "tool" ? [[part.tool, part.state.input]] : [])),
  );
  expect(tools).toEqual([
    ["bash", { command: "ls" }],
    ["apply_patch", { patchText }],
    ["read", { filePath: "a.txt" }],
    ["task", { prompt: "go" }],
  ]);
});

test("content and tool states this build does not know are left out, and the rest keep their IDs", () => {
  const drifted = { ...session, id: "drifted-stream" };
  const records = hostRecords([
    { type: "user", id: "u", time: { created: 1 }, text: "asked" },
    {
      ...assistant([]),
      content: [
        { type: "text", text: "before" },
        { type: "future-content", payload: "unknown" },
        {
          type: "tool",
          id: "future",
          name: "bash",
          time: { created: 2 },
          state: { status: "held" },
        },
        {
          type: "tool",
          id: "running",
          name: "bash",
          time: { created: 2, ran: 3 },
          state: { status: "running", input: {}, metadata: {} },
        },
        { type: "text", text: "" },
      ],
    },
  ]);
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const read = () => legacyMessages(drifted, records);
    expect(read().map((message) => message.parts.map((part) => part.id))).toEqual([
      ["u:text"],
      ["a:0", "a:tool:running", "a:4"],
    ]);
    // A sync reply and a diff project the same parts as a read.
    expect(legacyReply(drifted, records, "u")?.parts).toEqual(read()[1]?.parts);
    expect(
      read().flatMap((message) =>
        Array.from(streamedParts(message), (open) =>
          "ordinal" in open ? `${open.part.id} #${open.ordinal}` : open.part.id,
        ),
      ),
    ).toEqual(["a:4 #1", "a:tool:running"]);
    expect(warnings.mock.calls).toEqual([
      [
        "omsago: Skipping a native assistant content this build does not know",
        { sessionID: "drifted-stream", type: "future-content" },
      ],
      [
        "omsago: Skipping a native tool status this build does not know",
        { sessionID: "drifted-stream", status: "held" },
      ],
    ]);
  } finally {
    warnings.mockRestore();
  }
});
