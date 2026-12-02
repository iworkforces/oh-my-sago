import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { tool, type Hooks } from "@opencode-ai/plugin";
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool";
import { Agent } from "@opencode/schema/agent";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Effect } from "effect";
import { z } from "zod";
import { LegacyTool, PlanStep, ToolContentKind } from "../src/enums.js";
import { completedChild } from "../src/domains/fathos-plan.js";
import { legacyAction, nativeAction } from "../src/domains/permissions.js";
import { prepareTools, registerTools, type LegacyObserver } from "../src/domains/tools.js";
import { legacyArguments, legacyName, nativeArguments, nativeName } from "../src/domains/value.js";
import { NativeToolHook } from "../src/hooks.js";
import { retainedNotices } from "../src/toast.js";

type LegacyExecute = NonNullable<Hooks["tool"]>[string]["execute"];

const quietObserver = (
  toolMetadata: LegacyObserver["toolMetadata"] = () => undefined,
): LegacyObserver => ({
  toolMetadata,
  toolCall: () => undefined,
  toolResult: () => undefined,
  command: () => undefined,
});

async function prepareLegacy(
  hooks: Hooks,
  toolMetadata?: LegacyObserver["toolMetadata"],
): Promise<unknown> {
  const directory = process.cwd();
  const host = { location: { directory, project: { directory } }, tool: { list: async () => [] } };
  // Exercise preparation with just the SDK capabilities used by these tools.
  const prepared: unknown = await Reflect.apply(prepareTools, undefined, [
    host,
    hooks,
    quietObserver(toolMetadata),
  ]);
  assert.ok(Array.isArray(prepared));
  const first: unknown = prepared[0];
  return first;
}

async function prepareProgressTool(
  execute: LegacyExecute,
  toolMetadata?: LegacyObserver["toolMetadata"],
) {
  const hooks: Hooks = {
    tool: { report: tool({ description: "Report progress.", args: {}, execute }) },
  };
  return await preparedCall(hooks, {}, toolMetadata);
}

/** Calls the first prepared legacy tool with the input, as the host would in a fixture session. */
async function preparedCall(
  hooks: Hooks,
  input: Readonly<Record<string, unknown>>,
  toolMetadata?: LegacyObserver["toolMetadata"],
) {
  const definition = await prepareLegacy(hooks, toolMetadata);
  assert.ok(
    typeof definition === "object" &&
      definition !== null &&
      "execute" in definition &&
      typeof definition.execute === "function",
  );
  const { execute: executePrepared } = definition;
  return async (call: Pick<ToolContext, "progress" | "signal">): Promise<unknown> => {
    const context: ToolContext = {
      ...call,
      id: CallID.make("fixture-call"),
      agent: Agent.ID.make("fixture"),
      sessionID: Session.ID.make("ses_fixture"),
      messageID: SessionMessage.ID.make("msg_fixture"),
      tool: {
        call: () => {
          throw new Error("A legacy tool has no way to call another tool.");
        },
      },
    };
    const result: unknown = await Reflect.apply(executePrepared, definition, [input, context]);
    return result;
  };
}

/** The details of the warnings logged while `run` runs, which the console doesn't show. */
async function warningsDuring(run: () => Promise<void>): Promise<unknown[]> {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await run();
    return warn.mock.calls.map(([, details]: unknown[]) => details);
  } finally {
    warn.mockRestore();
  }
}

async function contractNotices(contract: string): Promise<number> {
  const { notices } = await retainedNotices();
  return notices.filter(({ noticeID }) => noticeID === `contract\n${contract}`).length;
}

test.each(["success", "error", "cancellation"] as const)(
  "legacy execution (%s) observes host progress rejections without a process-wide rejection",
  async (outcome) => {
    const progressFailure = new Error("host progress defect");
    const executionFailure = new Error("legacy execution failed or was cancelled");
    const controller = new AbortController();
    const execute = await prepareProgressTool(async (_input, context) => {
      context.metadata({ title: "working" });
      // Give Bun a turn to report any unhandled progress rejection before execution completes.
      await setImmediate();
      if (outcome === "error") throw executionFailure;
      context.abort.throwIfAborted();
      return "done";
    });

    const result = execute({
      signal: controller.signal,
      progress: () => {
        if (outcome !== "cancellation") return Effect.runPromise(Effect.die(progressFailure));
        const interrupted = Effect.runPromise(Effect.never, { signal: controller.signal });
        controller.abort(executionFailure);
        return interrupted;
      },
    });

    const expected = outcome === "success" ? progressFailure : executionFailure;
    await assert.rejects(result, (error: unknown) => error === expected);
  },
);

test("legacy tool publishes its final result only after host progress settles", async () => {
  const progress = Promise.withResolvers<void>();
  const order: string[] = [];
  const execute = await prepareProgressTool(
    async (_input, context) => {
      context.metadata({ title: "working" });
      order.push("legacy returned");
      return "done";
    },
    () => {
      order.push("observer");
    },
  );

  const result = execute({
    signal: new AbortController().signal,
    progress: () => {
      order.push("host started");
      return progress.promise;
    },
  }).then((value) => {
    order.push("result");
    return value;
  });
  await setImmediate();
  order.push("progress");
  progress.resolve();

  expect(await result).toMatchObject({ output: "done" });
  expect(order).toEqual(["observer", "host started", "legacy returned", "progress", "result"]);
});

test.each(["before", "after"] as const)(
  "a progress rejection %s legacy execution returns fails without waiting for a hung update",
  async (timing) => {
    const hung = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const releaseExecution = Promise.withResolvers<void>();
    const secondReason = new Error("first observed rejection");
    const execute = await prepareProgressTool(async (_input, context) => {
      context.metadata({ title: "hung" });
      context.metadata({ title: "first" });
      context.metadata({ title: "second" });
      await releaseExecution.promise;
      return "done";
    });
    const updates = [hung.promise, first.promise, second.promise].values();
    const outcome = execute({
      signal: new AbortController().signal,
      progress: () => {
        const update = updates.next();
        assert.ok(update.done !== true);
        return update.value;
      },
    }).then(
      () => ({ state: "fulfilled" }) as const,
      (reason: unknown) => ({ state: "rejected", reason }) as const,
    );

    if (timing === "after") {
      releaseExecution.resolve();
      await setImmediate();
    }
    second.reject(secondReason);
    first.reject(undefined);
    if (timing === "before") {
      await setImmediate();
      releaseExecution.resolve();
    }

    const settled = await Promise.race([outcome, setImmediate()]);
    assert.ok(settled?.state === "rejected", "must reject without waiting for the hung update");
    expect(settled.reason).toBe(timing === "before" ? undefined : secondReason);
  },
);

test.each([
  ["task", "subagent"],
  ["write", "edit"],
  ["bridge_echo", "bridge_echo"],
])(
  "the legacy %s tool is hidden and checked under the %s permission action",
  async (name, action) => {
    const hooks: Hooks = {
      tool: {
        [name]: tool({ description: "Legacy tool.", args: {}, execute: async () => "done" }),
      },
    };
    const definition = await prepareLegacy(hooks);
    expect(definition).toMatchObject({ name, options: { codemode: false, permission: action } });
  },
);

test.each([
  ["shell", "bash"],
  ["subagent", "task"],
  ["generate_image", "experimental_image_generate"],
  ["generate_video", "experimental_video_generate"],
  ["edit", "edit"],
  ["bridge_echo", "bridge_echo"],
])("the native %s permission action reaches legacy hooks as %s", (native, legacy) => {
  expect(legacyAction(native)).toBe(legacy);
  expect(nativeAction(legacy)).toBe(native);
});

test("each request defines the native tools it offers under their native names", async () => {
  const toolIDs: string[] = [];
  const native = (id: string) => ({
    id,
    description: `Native ${id}.`,
    input: { type: "object", properties: {} },
  });
  const directory = process.cwd();
  const sessionHooks = new Map<string, unknown>();
  const disposable = { dispose: async () => undefined };
  const host = {
    location: { directory, project: { directory } },
    tool: {
      list: async () => ["shell", "patch", "edit", "read"].map(native),
      transform: async () => disposable,
      hook: async () => disposable,
    },
    session: {
      hook: async (name: string, handler: unknown) => {
        sessionHooks.set(name, handler);
        return disposable;
      },
    },
  };
  const hooks: Hooks = {
    tool: { report: tool({ description: "Report.", args: {}, execute: async () => "done" }) },
    "tool.definition": async ({ toolID }, output) => {
      toolIDs.push(toolID);
      if (toolID === "patch") output.description = "Patch the way OmO says.";
    },
  };
  const prepared: unknown = await Reflect.apply(prepareTools, undefined, [
    host,
    hooks,
    quietObserver(),
  ]);
  expect(toolIDs).toEqual(["report"]);
  await Reflect.apply(registerTools, undefined, [host, hooks, prepared, quietObserver()]);
  expect([...sessionHooks.keys()]).toEqual(["context", "generate", "compaction"]);
  const read = native("read");
  const event = {
    sessionID: "ses_fixture",
    tools: { patch: native("patch"), read, report: native("report") },
  };
  toolIDs.length = 0;
  const handler = sessionHooks.get("context");
  assert.ok(typeof handler === "function");
  await Reflect.apply(handler, undefined, [event]);
  expect(toolIDs).toEqual(["patch", "read"]);
  expect(event.tools.patch.description).toBe("Patch the way OmO says.");
  expect(event.tools.read).toBe(read);
});

test("only the shell and patch tools are renamed between native and legacy names", () => {
  expect(legacyName("shell")).toBe("bash");
  expect(nativeName("bash")).toBe("shell");
  expect(legacyName("patch")).toBe("apply_patch");
  expect(nativeName("apply_patch")).toBe("patch");
  for (const name of ["read", "write", "edit", "glob", "grep", "subagent", "task"]) {
    expect(legacyName(name)).toBe(name);
    expect(nativeName(name)).toBe(name);
  }
});

test.each(["read", "write", "edit"])(
  "the native %s tool renames only a present path key and maps idempotently",
  (name) => {
    expect(legacyArguments(name, { path: "/a", offset: 1 })).toEqual({ offset: 1, filePath: "/a" });
    expect(nativeArguments(name, { filePath: "/a", offset: 1 })).toEqual({ offset: 1, path: "/a" });
    expect(legacyArguments(name, { filePath: "/a" })).toEqual({ filePath: "/a" });
    expect(nativeArguments(name, { path: "/a" })).toEqual({ path: "/a" });
    expect(legacyArguments(name, {})).toEqual({});
    expect(nativeArguments(name, {})).toEqual({});
  },
);

test.each(["shell", "bash", "task", "subagent", "patch", "apply_patch"])(
  "the %s tool arguments pass through unchanged",
  (name) => {
    const input = { command: "ls", path: "/a", filePath: "/b" };
    expect(legacyArguments(name, input)).toBe(input);
    expect(nativeArguments(name, input)).toBe(input);
  },
);

test("a patch header OmO rewrote without its space reaches the native patch with it", () => {
  const rewritten = [
    "*** Begin Patch",
    "*** Add File:/abs/plan.md",
    "+*** Add File:kept",
    "*** Update File:a.md",
    "*** Move to:b.md",
    "@@",
    "-x",
    "*** Delete File:c.md",
    "*** End Patch",
  ].join("\n");
  const spaced = rewritten.replace(/^(\*\*\* [A-Za-z ]+:)/gm, "$1 ");
  expect(spaced).toContain("+*** Add File:kept");
  expect(nativeArguments("patch", { patchText: rewritten })).toEqual({ patchText: spaced });
  const input = { patchText: spaced };
  expect(nativeArguments("patch", input)).toBe(input);
  expect(legacyArguments("patch", { patchText: rewritten })).toEqual({ patchText: rewritten });
});

const addPatch = (file: string) => `*** Begin Patch\n*** Add File: ${file}\n+one\n*** End Patch`;

const dispatched = [
  {
    name: "shell",
    legacy: "bash",
    input: { command: "sleep 1", workdir: "/fixture", timeout: 5000 },
    args: { command: "sleep 1", workdir: "/fixture", timeout: 5000 },
    edit: { command: "echo edited" },
    expected: { command: "echo edited", workdir: "/fixture", timeout: 5000 },
  },
  {
    name: "patch",
    legacy: "apply_patch",
    input: { patchText: addPatch("a.txt") },
    args: { patchText: addPatch("a.txt") },
    edit: { patchText: addPatch("b.txt") },
    expected: { patchText: addPatch("b.txt") },
  },
  {
    name: "read",
    legacy: "read",
    input: { path: "/fixture" },
    args: { filePath: "/fixture" },
    edit: { filePath: "/edited" },
    expected: { path: "/edited" },
  },
  {
    name: "task",
    legacy: "task",
    input: { description: "look", prompt: "find it" },
    args: { description: "look", prompt: "find it" },
    edit: { prompt: "find it again" },
    expected: { description: "look", prompt: "find it again" },
  },
];

test.each(dispatched)(
  "a native $name call runs the legacy hooks as $legacy and takes their edits",
  async ({ name, legacy, input, args, edit, expected }) => {
    const seen: { readonly phase: string; readonly tool: string; readonly args: unknown }[] = [];
    const hooks: Hooks = {
      async "tool.execute.before"(event, output) {
        seen.push({ phase: "before", tool: event.tool, args: structuredClone(output.args) });
        output.args = { ...z.record(z.string(), z.unknown()).parse(output.args), ...edit };
      },
      async "tool.execute.after"(event) {
        seen.push({ phase: "after", tool: event.tool, args: event.args });
      },
    };
    const observer: LegacyObserver = {
      ...quietObserver(),
      toolCall: (_sessionID, called, observed) => {
        seen.push({ phase: "call", tool: called, args: observed });
      },
    };
    const handlers = new Map<string, unknown>();
    const disposable = { dispose: async () => undefined };
    const context = {
      tool: {
        transform: async () => disposable,
        hook: async (hookName: string, handler: unknown) => {
          handlers.set(hookName, handler);
          return disposable;
        },
      },
    };
    const dispose: unknown = await Reflect.apply(registerTools, undefined, [
      context,
      hooks,
      [],
      observer,
    ]);
    assert.ok(typeof dispose === "function");
    const run = async (hookName: string, event: Record<string, unknown>) => {
      const handler = handlers.get(hookName);
      assert.ok(typeof handler === "function");
      await Reflect.apply(handler, undefined, [event]);
    };

    const before = {
      tool: name,
      sessionID: "ses_fixture",
      id: "call-1",
      input: structuredClone(input),
    };
    await run(NativeToolHook.ExecuteBefore, before);
    expect(before.input).toEqual(expected);
    await run(NativeToolHook.ExecuteAfter, {
      tool: name,
      sessionID: "ses_fixture",
      id: "call-1",
      status: "completed",
      input: before.input,
      result: { content: [{ type: ToolContentKind.Text, text: "done" }], metadata: {} },
    });

    const edited = { ...args, ...edit };
    expect(seen).toEqual([
      { phase: "before", tool: legacy, args },
      { phase: "call", tool: legacy, args: edited },
      { phase: "after", tool: legacy, args: edited },
    ]);
    await Reflect.apply(dispose, undefined, []);
  },
);

test("a skill header this build can't read under OmO's anchor reports drift once and passes through", async () => {
  const load = async (returned: string) => {
    const skill = tool({
      description: "Load a skill.",
      args: { name: tool.schema.string() },
      execute: async () => returned,
    });
    const call = await preparedCall({ tool: { [LegacyTool.Skill]: skill } }, { name: "fixture" });
    return await call({ signal: new AbortController().signal, progress: () => Promise.resolve() });
  };
  // A base directory other than the working directory needs nothing, and an error isn't a header.
  const foreign = "## Skill: fixture\n\n**Base directory**: /fixture/skills/fixture\n\nbody";
  const failure = 'Skill or command "fixture" not found.';
  const quiet = await warningsDuring(async () => {
    expect(await load(foreign)).toMatchObject({ output: foreign, content: foreign });
    expect(await load(failure)).toMatchObject({ output: failure, content: failure });
  });
  expect(quiet).toEqual([]);

  const drifted = `## Skill: fixture\n**Base directory**: ${process.cwd()}\n\nbody`;
  const reported = await warningsDuring(async () => {
    expect(await load(drifted)).toMatchObject({ output: drifted, content: drifted });
    expect(await load(drifted)).toMatchObject({ output: drifted, content: drifted });
  });
  expect(reported).toEqual([{ contract: "skill header", anchor: "## Skill: " }]);
  expect(await contractNotices("skill header")).toBe(1);
});

test("a completed task whose footer this build can't read reports drift once and stays unverified", async () => {
  const reads: string[] = [];
  const read = (method: string) => () => {
    reads.push(method);
    return Promise.reject(new Error("unexpected session read"));
  };
  const context = { session: { get: read("get"), context: read("context") } };
  const request = {
    handoff: { step: PlanStep.Preflight, brief: "fixture goal" },
    agent: "fixture-metis",
    prompt: "fixture prompt",
  };
  const child = async (output: unknown): Promise<unknown> => {
    const verified: unknown = await Reflect.apply(completedChild, undefined, [
      context,
      { parentID: "ses_fixture", started: 0, output, request },
    ]);
    return verified;
  };
  const footer = (...lines: string[]) =>
    ["", "", "<task_metadata>", ...lines, "</task_metadata>"].join("\n");
  const completed = "Task completed in 2s.\n\nAgent: fixture-metis\n\n---\n\nfixture advice";
  // A failure and a background launch carry no completion line, and another agent isn't drift.
  const quiet = await warningsDuring(async () => {
    expect(await child("Error: fixture failure")).toBeUndefined();
    expect(
      await child(
        "Background task launched.\n\nBackground Task ID: bg_0000f001" +
          footer("session_id: ses_child", "subagent: fixture-metis"),
      ),
    ).toBeUndefined();
    expect(
      await child(
        completed +
          footer("session_id: ses_child", "task_id: ses_child", "subagent: fixture-momus"),
      ),
    ).toBeUndefined();
  });
  expect(quiet).toEqual([]);

  const drifted = completed + footer("session_id: ses_child", "subagent: fixture-metis");
  const reported = await warningsDuring(async () => {
    expect(await child(drifted)).toBeUndefined();
    expect(await child(drifted)).toBeUndefined();
  });
  expect(reported).toEqual([{ contract: "task footer", anchor: "Task completed in" }]);
  expect(await contractNotices("task footer")).toBe(1);
  expect(reads).toEqual([]);
});
