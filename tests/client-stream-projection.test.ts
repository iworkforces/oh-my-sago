import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import type { SessionInfo, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { legacyMessages, legacyReply, streamedParts } from "../src/client/messages.js";
import { promptRoutes, SessionPermissionWrites } from "../src/client/prompts.js";
import { sessionRoutes } from "../src/client/session-routes.js";
import { BackgroundWaits, IdleHolds, SessionRetries } from "../src/client/sessions.js";
import { ClientSessionState } from "../src/client/state.js";
import { scratchRules } from "../src/domains/scratch.js";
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

type Rules = NonNullable<SessionInfo["permissions"]>;

const scratch = [...(await scratchRules())];
const temporary = join(await realpath(tmpdir()), "opencode");
const same = ["*", "**"].map((name): Rules[number] => ({
  action: "edit",
  resource: join(temporary, name),
  effect: "allow",
}));
const denial: Rules[number] = { action: "edit", resource: "*", effect: "deny" };
const envDenial: Rules[number] = { action: "edit", resource: "*.env", effect: "deny" };
const allowing: Rules[number] = { action: "*", resource: "*", effect: "allow" };
const asking: Rules[number] = { action: "*", resource: "*", effect: "ask" };
const unasked: Rules[number] = { action: "question", resource: "*", effect: "deny" };

test.each<[string, { agent?: Rules; session?: Rules; tools?: Record<string, boolean> }, Rules]>([
  ["no rule", {}, [denial, ...scratch]],
  ["an agent without the exception", { agent: [allowing] }, [denial]],
  ["an agent rule that allows everything", { agent: [...scratch, allowing] }, [denial, ...scratch]],
  ["an agent rule that asks about everything", { agent: [...scratch, asking] }, [denial]],
  ["an agent denial of some edits", { agent: [...scratch, envDenial] }, [denial]],
  [
    "an agent denial of another action",
    { agent: [...scratch, { action: "shell", resource: "*", effect: "deny" }] },
    [denial, ...scratch],
  ],
  [
    "a session rule that allows everything",
    { session: [allowing] },
    [allowing, denial, ...scratch],
  ],
  ["a session rule that asks about everything", { session: [asking] }, [asking, denial]],
  [
    "a session rule that asks about every edit",
    { session: [{ ...asking, action: "edit" }] },
    [{ ...asking, action: "edit" }, denial],
  ],
  ["a session denial of some edits", { session: [envDenial] }, [envDenial, denial]],
  [
    "a session OmO denied before the exception",
    { session: [denial, denial] },
    [denial, ...scratch],
  ],
  // OmO continues a child with toggles that leave edits out.
  [
    "such a session, continued",
    { session: [denial, denial], tools: { question: false } },
    [denial, denial, unasked, ...scratch],
  ],
  [
    "an agent rule newer than the session's exception, continued",
    { agent: [...scratch, asking], session: [denial, ...scratch], tools: { question: false } },
    [denial, unasked],
  ],
  ["no denial of edits", { tools: { question: false } }, [unasked]],
  // A user's own rules for the scratch directory are no part of the exception.
  ["agent rules for the same directory", { agent: [asking, ...same] }, [denial]],
  [
    "session rules for it before one that asks",
    { session: [...same, asking] },
    [...same, asking, denial],
  ],
])(
  "with %s, repeated prompts from OmO settle on one set of rules",
  async (
    _name,
    { agent = [...scratch], session: earlier = [], tools = { write: false, edit: false } },
    settled,
  ) => {
    let rules = earlier;
    const host = {
      location: session.location,
      agent: { list: async () => ({ data: [{ id: "explore", permissions: agent }] }) },
      session: {
        get: async () => ({ ...session, agent: "explore", permissions: rules }),
        update: async ({ permissions }: { permissions: Rules }) => {
          rules = permissions;
        },
        prompt: async () => ({ id: "admitted" }),
      },
    };
    await Reflect.apply(
      async (context: Plugin.Context) => {
        const route = promptRoutes(context, new ClientSessionState(), new IdleHolds());
        const send = async (text: string) => {
          const request = new Request("http://omsago.invalid/", {
            method: "POST",
            body: JSON.stringify({
              tools,
              parts: [{ type: "text", text }],
            }),
          });
          const response = await route(request, session.id, SessionOperation.PromptAsync);
          expect(response.status).toBe(204);
          return rules;
        };
        const first = await send("first");
        expect(first).toEqual(settled);
        // The same rules again are not written.
        expect(await send("continued")).toBe(first);
      },
      undefined,
      [host],
    );
  },
);

// OmO keeps a continued sub-agent's own restrictions only when its newest message names the agent.
test("every message names its agent, also a reply and a turn that ended without one", () => {
  const child = { ...session, agent: "explore" };
  const messages = legacyMessages(child, [
    { type: "user", id: "asked", time: { created: 1 }, text: "asked" },
    { ...assistant([{ type: "text", text: "reply" }], 3), agent: "explore" },
    { type: "idle", id: "replied", time: { created: 4 }, outcome: "succeeded" },
    { type: "user", id: "continued", time: { created: 5 }, text: "continued" },
    { type: "idle", id: "failed", time: { created: 6 }, outcome: "failed" },
  ]);
  expect(messages.map(({ info }) => info)).toMatchObject([
    { id: "asked", agent: "explore" },
    { id: "a", agent: "explore", mode: "explore" },
    { id: "continued", agent: "explore" },
    { id: "failed", agent: "explore", mode: "explore" },
  ]);
});

const quiet = { permission: "question", pattern: "*", action: "deny" };

test.each<[string, object, Rules | undefined]>([
  [
    "a child with rules of its own",
    { parentID: session.id, permission: [quiet] },
    [asking, unasked],
  ],
  ["a child without any, which OpenCode gives its parent's", { parentID: session.id }, undefined],
  ["a session without a parent", { permission: [quiet] }, [unasked]],
])("%s starts under the rules OpenCode's own would", async (_name, input, permissions) => {
  const created: { permissions?: Rules }[] = [];
  const host = {
    app: { version: "fixture" },
    location: session.location,
    session: {
      get: async () => ({ ...session, permissions: [asking] }),
      create: async (options: { permissions?: Rules }) => {
        created.push(options);
        return { ...session, id: "created" };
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
      const request = new Request("http://omsago.invalid/session", {
        method: "POST",
        body: JSON.stringify(input),
      });
      expect((await route(request, ["session"])).status).toBe(200);
    },
    undefined,
    [host],
  );
  expect(created.map((options) => options.permissions)).toEqual([permissions]);
});

test("a busy session counts as active from the status poll that ends a sleep", async () => {
  const second = 1000;
  const start = 1_000_000_000_000;
  // Both last updated before the computer slept; only `working` still runs.
  const working = { ...session, id: "working", time: { created: 1, updated: 2, busy: 3 } };
  const finished = { ...session, id: "finished", time: { created: 1, updated: 2, idle: 3 } };
  const sessions = [working, finished];
  const host = {
    app: { version: "fixture" },
    location: session.location,
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        sessions.find(({ id }) => id === sessionID),
      list: async () => ({ data: sessions, cursor: {} }),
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
      const answer = async (path: readonly string[]): Promise<unknown> =>
        (await route(new Request(`http://omsago.invalid/${path.join("/")}`), path)).json();
      const poll = (): Promise<unknown> => answer(["session", "status"]);
      const updated = async (id: string): Promise<number> =>
        z.object({ time: z.object({ updated: z.number() }) }).parse(await answer(["session", id]))
          .time.updated;
      try {
        // OmO polls every 3 s while a background task runs. A child silent all that time stays so.
        for (let elapsed = 0; elapsed <= 120 * second; elapsed += 3 * second) {
          setSystemTime(start + elapsed);
          await poll();
        }
        expect(await updated("working")).toBe(2);

        // The sleep can fall between a poll and the check that follows it, which then reads first.
        const woke = start + 8 * 60 * 60 * second;
        setSystemTime(woke);
        expect(await updated("working")).toBe(woke);
        await poll();
        setSystemTime(woke + 3 * second);
        await poll();
        expect(await updated("working")).toBe(woke);

        // Mostly the poll comes first, and later ones must not hide the gap from the check.
        const again = woke + 8 * 60 * 60 * second;
        setSystemTime(again);
        await poll();
        setSystemTime(again + 3 * second);
        await poll();
        expect(await updated("working")).toBe(again);
        expect(await updated("finished")).toBe(2);
      } finally {
        setSystemTime();
      }
    },
    undefined,
    [host],
  );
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
