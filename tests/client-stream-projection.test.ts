import { setImmediate } from "node:timers/promises";
import { expect, spyOn, test } from "bun:test";
import type { SessionInfo, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { legacyMessages, legacyReply, streamedParts } from "../src/client/messages.js";
import { promptRoutes, SessionPermissionWrites } from "../src/client/prompts.js";
import { sessionRoutes } from "../src/client/session-routes.js";
import { BackgroundWaits, IdleHolds, SessionRetries } from "../src/client/sessions.js";
import { ClientSessionState } from "../src/client/state.js";
import { SessionOperation } from "../src/enums.js";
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

test("a later failed turn cannot replace a prompt's own reply or outcome", () => {
  const records: SessionMessageInfo[] = [
    { type: "user", id: "first", time: { created: 1 }, text: "first" },
    { ...assistant([{ type: "text", text: "first reply" }], 3), id: "first-reply" },
    { type: "idle", id: "first-idle", time: { created: 4 }, outcome: "succeeded" },
    { type: "user", id: "second", time: { created: 5 }, text: "second" },
    { type: "idle", id: "second-idle", time: { created: 6 }, outcome: "failed" },
  ];
  const snapshot = { ...session, outcome: "failed" as const };
  expect(legacyReply(snapshot, records, "first")?.info).toMatchObject({
    id: "first-reply",
    parentID: "first",
  });
  expect(legacyReply(snapshot, records, "first")?.info.error).toBeUndefined();
  expect(legacyReply(snapshot, records, "second")?.info).toMatchObject({
    parentID: "second",
    error: { name: "UnknownError" },
  });
  expect(legacyReply(snapshot, records, "absent")).toBeUndefined();
});

test("an aborted permission writer does not let the next writer take a stale snapshot", async () => {
  const writes = new SessionPermissionWrites();
  const firstRead = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  const active = new AbortController();
  const abandoned = new AbortController();
  let rules = ["read"];
  const first = writes.run("same", active.signal, async () => {
    const previous = rules;
    firstRead.resolve();
    await finishFirst.promise;
    rules = [...previous, "shell"];
  });
  await firstRead.promise;
  const second = writes.run("same", abandoned.signal, async () => {
    rules = [...rules, "abandoned"];
  });
  abandoned.abort();
  expect(await second.catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
  const third = writes.run("same", active.signal, async () => {
    rules = [...rules, "edit"];
  });
  await writes.run("other", active.signal, async () => {
    expect(rules).toEqual(["read"]);
  });
  finishFirst.resolve();
  await Promise.all([first, third]);
  expect(rules).toEqual(["read", "shell", "edit"]);
});

test("concurrent legacy prompts preserve both disjoint tool denials", async () => {
  let rules: NonNullable<SessionInfo["permissions"]> = [
    { action: "read", resource: "*.md", effect: "allow" },
  ];
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const host = {
    location: session.location,
    session: {
      get: async () => ({ ...session, permissions: rules }),
      update: async ({ permissions }: { permissions: typeof rules }) => {
        if (permissions.some(({ action }) => action === "shell")) {
          writing.resolve();
          await release.promise;
        }
        rules = permissions;
      },
      prompt: async () => ({ id: "admitted" }),
    },
  };
  await Reflect.apply(
    async (context: Plugin.Context) => {
      const route = promptRoutes(context, new ClientSessionState(), new IdleHolds());
      const deny = (tool: string) =>
        route(
          new Request("http://omsago.invalid/", {
            method: "POST",
            body: JSON.stringify({
              tools: { [tool]: false },
              parts: [{ type: "text", text: tool }],
            }),
          }),
          session.id,
          SessionOperation.PromptAsync,
        );
      const shell = deny("bash");
      await writing.promise;
      const edit = deny("apply_patch");
      await Bun.sleep(0);
      release.resolve();
      expect((await Promise.all([shell, edit])).map(({ status }) => status)).toEqual([204, 204]);
    },
    undefined,
    [host],
  );
  expect(rules).toEqual([
    { action: "read", resource: "*.md", effect: "allow" },
    { action: "shell", resource: "*", effect: "deny" },
    { action: "edit", resource: "*", effect: "deny" },
  ]);
});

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

test("message lists asked for during a read share the next one, which starts after them", async () => {
  const records: SessionMessageInfo[] = [];
  const reading = () => ({
    begun: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  });
  const reads = [reading(), reading(), reading(), reading()] as const;
  let count = 0;
  const host = {
    app: { version: "fixture" },
    location: session.location,
    session: {
      get: async () => session,
      context: async () => {
        const snapshot = structuredClone(records);
        const read = reads[count++];
        read?.begun.resolve();
        await read?.release.promise;
        return snapshot;
      },
    },
  };
  await Reflect.apply(
    async (context: Plugin.Context) => {
      const route = sessionRoutes(context, {
        state: new ClientSessionState(),
        retries: new SessionRetries(),
        waits: new BackgroundWaits(),
        holds: new IdleHolds(),
        pendingHandOffs: () => [],
      });
      const list = async (): Promise<string[]> => {
        const path = ["session", session.id, "message"];
        const response = await route(new Request(`http://omsago.invalid/${path.join("/")}`), path);
        return z
          .array(z.object({ info: z.object({ id: z.string() }) }))
          .parse(await response.json())
          .map(({ info }) => info.id);
      };
      const [one, two, three, four] = reads;
      const first = list();
      await one.begun.promise;
      records.push({ id: "written", type: "user", time: { created: 2 }, text: "written" });
      const later = [list(), list(), list()];
      await setImmediate();
      // Joining the read already under way would miss what was written after it began.
      expect(count).toBe(1);
      one.release.resolve();
      expect(await first).toEqual([]);
      two.release.resolve();
      expect(await Promise.all(later)).toEqual([["written"], ["written"], ["written"]]);
      expect(count).toBe(2);

      // Nothing is kept once a read has ended, and a failed one fails only those who asked for it.
      const failing = list();
      await three.begun.promise;
      const behind = list();
      three.release.reject(new Error("fixture context failure"));
      four.release.resolve();
      await expect(failing).rejects.toThrow("fixture context failure");
      expect(await behind).toEqual(["written"]);
      expect(count).toBe(4);
    },
    undefined,
    [host],
  );
});
