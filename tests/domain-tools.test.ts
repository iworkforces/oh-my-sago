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
import { LegacyTool, ToolContentKind } from "../src/enums.js";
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
  return async (
    call: Pick<ToolContext, "progress" | "signal"> & Partial<Pick<ToolContext, "id">>,
  ): Promise<unknown> => {
    const context: ToolContext = {
      id: CallID.make("fixture-call"),
      ...call,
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

/** Registers the hooks and returns runners for the native tool hooks the host would fire. */
async function registeredToolHooks(hooks: Hooks, observer: LegacyObserver = quietObserver()) {
  const handlers = new Map<string, unknown>();
  const disposable = { dispose: async () => undefined };
  const host = {
    tool: {
      transform: async () => disposable,
      hook: async (hookName: string, handler: unknown) => {
        handlers.set(hookName, handler);
        return disposable;
      },
    },
  };
  const disposer: unknown = await Reflect.apply(registerTools, undefined, [
    host,
    hooks,
    [],
    observer,
  ]);
  assert.ok(typeof disposer === "function");
  return {
    run: async (hookName: string, event: Record<string, unknown>) => {
      const handler = handlers.get(hookName);
      assert.ok(typeof handler === "function");
      await Reflect.apply(handler, undefined, [event]);
    },
    dispose: async () => {
      await Reflect.apply(disposer, undefined, []);
    },
  };
}

const linkedSession = "ses_fixture";

/**
 * Stands in for OmO's tool-metadata store. A tool publishes its title and child session under the
 * session and call it runs for, and the after-hook takes them back for that same call, keeping a
 * session link the native result already carries.
 */
async function linkedHost(name: string) {
  const stored = new Map<string, { title: string; metadata: Record<string, unknown> }>();
  const gates = new Map<
    string,
    { published: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }
  >();
  const afterCalls: { readonly tool: string; readonly callID: string }[] = [];
  const gate = (child: string) => {
    const known = gates.get(child);
    if (known !== undefined) return known;
    const created = {
      published: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    gates.set(child, created);
    return created;
  };
  const hooks: Hooks = {
    tool: {
      [name]: tool({
        description: "Publishes a child session while it runs.",
        args: {
          child: tool.schema.string(),
          mode: tool.schema.enum(["publish", "silent", "fail"]),
        },
        async execute({ child, mode }, context) {
          const { callID } = z.object({ callID: z.string() }).parse(context);
          if (mode !== "silent") {
            const update = {
              title: `child ${child}`,
              metadata: { sessionId: `ses_child_${child}`, taskId: `task_${child}` },
            };
            context.metadata(update);
            stored.set(`${context.sessionID}:${callID}`, update);
          }
          const { published, release } = gate(child);
          published.resolve();
          await release.promise;
          if (mode === "fail") throw new Error(`child ${child} failed`);
          return `done ${child}`;
        },
      }),
    },
    async "tool.execute.after"(input, output) {
      afterCalls.push({ tool: input.tool, callID: input.callID });
      const key = `${input.sessionID}:${input.callID}`;
      const entry = stored.get(key);
      if (entry === undefined) return;
      stored.delete(key);
      const current = z.record(z.string(), z.unknown()).parse(output.metadata);
      output.title = entry.title;
      output.metadata =
        typeof current["sessionId"] === "string"
          ? { ...entry.metadata, ...current }
          : { ...current, ...entry.metadata };
    },
  };
  const registered = await registeredToolHooks(hooks);
  return {
    afterCalls,
    /** Fires the before-hook and starts the call, which stays running until its `release`. */
    async start(child: string, mode: "publish" | "silent" | "fail") {
      const id = `call-${child}`;
      const input = { child, mode };
      await registered.run(NativeToolHook.ExecuteBefore, {
        tool: name,
        sessionID: linkedSession,
        id,
        input,
      });
      const execute = await preparedCall(hooks, input);
      const running = execute({
        id: CallID.make(id),
        signal: new AbortController().signal,
        progress: () => Promise.resolve(),
      });
      await Promise.race([gate(child).published.promise, running]);
      return { id, input, running, release: gate(child).release };
    },
    async finish(started: { id: string; input: unknown }, outcome: Record<string, unknown>) {
      const event: Record<string, unknown> = {
        tool: name,
        sessionID: linkedSession,
        id: started.id,
        input: started.input,
        ...outcome,
      };
      await registered.run(NativeToolHook.ExecuteAfter, event);
      return event;
    },
    dispose: registered.dispose,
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
    const { run, dispose } = await registeredToolHooks(hooks, observer);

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
    await dispose();
  },
);

test.each([
  ["link", "link"],
  ["shell", "bash"],
])(
  "overlapping %s calls that finish out of order each recover their own metadata as %s",
  async (name, legacy) => {
    const host = await linkedHost(name);
    const first = await host.start("a", "publish");
    const second = await host.start("b", "publish");

    second.release.resolve();
    const secondDone = await host.finish(second, {
      status: "completed",
      result: await second.running,
    });
    first.release.resolve();
    const firstDone = await host.finish(first, {
      status: "completed",
      result: await first.running,
    });

    expect(secondDone).toMatchObject({
      result: {
        output: "done b",
        metadata: { title: "child b", sessionId: "ses_child_b", taskId: "task_b" },
      },
    });
    expect(firstDone).toMatchObject({
      result: {
        output: "done a",
        metadata: { title: "child a", sessionId: "ses_child_a", taskId: "task_a" },
      },
    });
    expect(host.afterCalls).toEqual([
      { tool: legacy, callID: "call-b" },
      { tool: legacy, callID: "call-a" },
    ]);
    await host.dispose();
  },
);

test("a call that fails supplies no metadata to the calls around it", async () => {
  const host = await linkedHost("link");
  const failing = await host.start("x", "fail");
  const overlapping = await host.start("y", "silent");

  failing.release.resolve();
  await assert.rejects(failing.running, { message: "child x failed" });
  await host.finish(failing, { status: "error" });
  const next = await host.start("z", "silent");
  overlapping.release.resolve();
  next.release.resolve();
  const overlappingDone = await host.finish(overlapping, {
    status: "completed",
    result: await overlapping.running,
  });
  const nextDone = await host.finish(next, { status: "completed", result: await next.running });

  expect(overlappingDone["result"]).toEqual({
    output: "done y",
    content: "done y",
    metadata: { title: "" },
  });
  expect(nextDone["result"]).toEqual({
    output: "done z",
    content: "done z",
    metadata: { title: "" },
  });
  expect(host.afterCalls).toEqual([
    { tool: "link", callID: "call-y" },
    { tool: "link", callID: "call-z" },
  ]);
  await host.dispose();
});

test("a native session link on a result outranks the one recovered for its call", async () => {
  const host = await linkedHost("link");
  const native = await host.start("n", "publish");
  const plain = await host.start("m", "publish");

  plain.release.resolve();
  const plainDone = await host.finish(plain, {
    status: "completed",
    result: await plain.running,
  });
  native.release.resolve();
  const returned = z.record(z.string(), z.unknown()).parse(await native.running);
  const nativeDone = await host.finish(native, {
    status: "completed",
    result: { ...returned, metadata: { sessionId: "ses_native" } },
  });

  expect(nativeDone).toMatchObject({
    result: { metadata: { title: "child n", sessionId: "ses_native", taskId: "task_n" } },
  });
  expect(plainDone).toMatchObject({
    result: { metadata: { title: "child m", sessionId: "ses_child_m", taskId: "task_m" } },
  });
  await host.dispose();
});

test("a legacy after-hook failure keeps the completed result", async () => {
  const hooks: Hooks = {
    tool: { report: tool({ description: "Report.", args: {}, execute: async () => "done" }) },
    "tool.execute.after": () => Promise.reject(new Error("after-hook defect")),
  };
  const registered = await registeredToolHooks(hooks);
  const execute = await preparedCall(hooks, {});
  const result = await execute({
    signal: new AbortController().signal,
    progress: () => Promise.resolve(),
  });
  const event = {
    tool: "report",
    sessionID: linkedSession,
    id: "fixture-call",
    status: "completed",
    input: {},
    result,
  };

  const warnings = await warningsDuring(() => registered.run(NativeToolHook.ExecuteAfter, event));

  expect(event.result).toBe(result);
  expect(warnings).toEqual([{ tool: "report", reason: "after-hook defect" }]);
  await registered.dispose();
});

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
