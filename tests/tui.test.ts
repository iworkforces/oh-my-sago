import { describe, expect, spyOn, test, vi } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Plugin } from "@opencode/plugin/tui";
import { BaseRenderable, RGBA } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { SubagentStatus, ToastVariant } from "../src/enums.js";
import { subagentSidebar } from "../src/subagent-sidebar.js";
import {
  type Subagent,
  type SubagentWatchInput,
  type SubagentWatchSnapshot,
  subagentWatchMs,
  subagentsRpc,
} from "../src/subagents.js";
import { type Toast, toastRpc } from "../src/toast.js";
import plugin from "../src/tui.js";

type ToastHandler = (event: { readonly data: Toast }) => void;

type Failure = "rpc" | "subscribe";

type Route = ReturnType<Plugin.Context["ui"]["router"]["current"]>;

// The routed session "ses_open" has a child "ses_child"; every other session is its own root.
const roots = new Map([["ses_child", "ses_open"]]);

function fakeHost(failure?: Failure) {
  const events = new EventEmitter();
  const rpc = new EventEmitter();
  const toasts: Parameters<Plugin.Context["ui"]["toast"]["show"]>[0][] = [];
  const slots = new Set<Parameters<Plugin.Context["ui"]["slot"]>[0]>();
  const error = new Error("toast forwarding unavailable");
  const router: { route: Route } = { route: { type: "session", sessionID: "ses_open" } };
  const context = {
    client: {
      rpc(definition: unknown) {
        assert.equal(definition, toastRpc);
        if (failure === "rpc") throw error;
        return {
          events: {
            on(name: "toast", handler: ToastHandler) {
              if (failure === "subscribe") throw error;
              rpc.on(name, handler);
              return () => {
                rpc.off(name, handler);
              };
            },
          },
        };
      },
    },
    data: {
      on(type, handler) {
        events.on(type, handler);
        return () => {
          events.off(type, handler);
        };
      },
      session: {
        root(sessionID) {
          return roots.get(sessionID) ?? sessionID;
        },
      },
    },
    ui: {
      slot(claim) {
        slots.add(claim);
        return () => {
          slots.delete(claim);
        };
      },
      router: {
        current() {
          return router.route;
        },
      },
      toast: {
        show(options) {
          toasts.push(options);
        },
      },
    },
  } satisfies {
    readonly client: {
      rpc(definition: typeof toastRpc): {
        readonly events: { on(name: "toast", handler: ToastHandler): () => void };
      };
    };
    readonly data: Pick<Plugin.Context["data"], "on"> & {
      readonly session: Pick<Plugin.Context["data"]["session"], "root">;
    };
    readonly ui: Pick<Plugin.Context["ui"], "slot" | "toast"> & {
      readonly router: Pick<Plugin.Context["ui"]["router"], "current">;
    };
  };
  return { context, events, rpc, router, slots, toasts, error };
}

async function load() {
  const { context, events, rpc, router, slots, toasts } = fakeHost();
  // Exercise the exported definition with only the SDK capabilities it uses.
  const cleanup: unknown = await Reflect.apply(plugin.setup, undefined, [context]);
  assert.ok(typeof cleanup === "function");
  return {
    events,
    rpc,
    router,
    slots,
    toasts,
    async [Symbol.asyncDispose]() {
      await Reflect.apply(cleanup, undefined, []);
    },
  };
}

test("TUI appends the subagent section to the native sidebar while the plugin is loaded", async () => {
  const host = await load();

  expect([...host.slots].map((slot) => slot.append)).toEqual(["sidebar.content"]);

  await host[Symbol.asyncDispose]();
  expect(host.slots.size).toBe(0);
});

test("TUI setup waits for a session event before showing a toast", async () => {
  await using host = await load();

  expect(host.toasts).toEqual([]);
});

test.each(["session.created", "session.execution.succeeded"])(
  "TUI shows the success toast for the open session of %s",
  async (type) => {
    await using host = await load();

    host.events.emit(type, { data: { sessionID: "ses_child" } });

    expect(host.toasts).toEqual([
      {
        message: "Sago is now on Steroids, oMoMoMoMo...",
        variant: "success",
        duration: 5000,
        sessionID: "ses_child",
      },
    ]);
  },
);

test.each([
  ["session.created", "another session is open", { type: "session", sessionID: "ses_open" }],
  [
    "session.execution.succeeded",
    "another session is open",
    { type: "session", sessionID: "ses_open" },
  ],
  ["session.created", "no session is open", { type: "home" }],
  ["session.execution.succeeded", "no session is open", { type: "home" }],
] as const)("TUI does not show the success toast of %s while %s", async (type, _, route) => {
  await using host = await load();
  host.router.route = route;

  host.events.emit(type, { data: { sessionID: "ses_other" } });

  expect(host.toasts).toEqual([]);
});

test.each(["session.execution.failed", "session.execution.interrupted"])(
  "TUI does not show a success toast on %s",
  async (type) => {
    await using host = await load();

    host.events.emit(type);

    expect(host.toasts).toEqual([]);
  },
);

test.each(["session.created", "session.execution.succeeded"])(
  "TUI cleanup stops toasts on %s",
  async (type) => {
    const host = await load();

    await host[Symbol.asyncDispose]();
    host.events.emit(type);

    expect(host.toasts).toEqual([]);
  },
);

test("TUI forwards each OmO toast event to the toast API unchanged", async () => {
  await using host = await load();

  host.rpc.emit("toast", {
    data: {
      title: "Background task",
      message: "done",
      variant: ToastVariant.Info,
      duration: 3000,
      sessionID: "ses_child",
    },
  });
  host.rpc.emit("toast", { data: { message: "fallback model", variant: ToastVariant.Warning } });

  expect(host.toasts).toEqual([
    {
      title: "Background task",
      message: "done",
      variant: "info",
      duration: 3000,
      sessionID: "ses_child",
    },
    { message: "fallback model", variant: "warning" },
  ]);
});

test("TUI drops an OmO toast naming a session whose family is not open", async () => {
  await using host = await load();

  host.rpc.emit("toast", {
    data: { message: "done", variant: ToastVariant.Info, sessionID: "ses_other" },
  });
  host.router.route = { type: "home" };
  host.rpc.emit("toast", {
    data: { message: "done", variant: ToastVariant.Info, sessionID: "ses_open" },
  });

  expect(host.toasts).toEqual([]);
});

test("TUI shows an OmO toast naming no session whatever is open", async () => {
  await using host = await load();
  host.router.route = { type: "home" };

  host.rpc.emit("toast", { data: { message: "fallback model", variant: ToastVariant.Warning } });

  expect(host.toasts).toEqual([{ message: "fallback model", variant: "warning" }]);
});

test("TUI cleanup removes the OmO toast subscription", async () => {
  const host = await load();

  await host[Symbol.asyncDispose]();
  host.rpc.emit("toast", { data: { message: "late", variant: ToastVariant.Error } });

  expect(host.rpc.listenerCount("toast")).toBe(0);
  expect(host.toasts).toEqual([]);
});

test.each(["rpc", "subscribe"] as const)(
  "TUI setup unsubscribes its listeners and rethrows when the toast forwarding fails at %s",
  async (failure) => {
    const { context, events, rpc, error } = fakeHost(failure);

    let thrown: unknown;
    try {
      await Reflect.apply(plugin.setup, undefined, [context]);
    } catch (caught) {
      thrown = caught;
    }

    expect(thrown).toBe(error);

    expect(events.listenerCount("session.created")).toBe(0);
    expect(events.listenerCount("session.execution.succeeded")).toBe(0);
    expect(rpc.listenerCount("toast")).toBe(0);
  },
);

function requests<Input, Output>() {
  const pending: (PromiseWithResolvers<Output> & {
    readonly input: Input;
    readonly signal: AbortSignal;
  })[] = [];
  return {
    pending,
    call(this: void, input: Input, { signal }: { readonly signal: AbortSignal }): Promise<Output> {
      const result = Promise.withResolvers<Output>();
      pending.push({ ...result, input, signal });
      return result.promise;
    },
    next() {
      const request = pending.shift();
      assert.ok(request, "expected a subagent RPC request");
      return request;
    },
  };
}

function subagentPeer() {
  const watch = requests<SubagentWatchInput, SubagentWatchSnapshot>();
  const list = requests<Pick<SubagentWatchInput, "sessionID">, Subagent[]>();
  return {
    watch,
    list,
    client: {
      rpc(definition: typeof subagentsRpc) {
        assert.equal(definition, subagentsRpc);
        return { watch: watch.call, list: list.call };
      },
    },
  };
}

const row = (title: string): Subagent => ({
  id: "ses_child",
  title,
  status: SubagentStatus.Running,
});

// A local wall-clock time on a day without a clock change, so the expected text holds in any zone.
const at = (hours: number, minutes: number, seconds: number): number =>
  new Date(2026, 10, 23, hours, minutes, seconds).getTime();

const retrying = (retry?: Subagent["retry"]): Subagent => ({
  id: "ses_child",
  title: "Stalled child",
  status: SubagentStatus.Retrying,
  ...(retry === undefined ? {} : { retry }),
});

const waiting = (work?: Subagent["work"]): Subagent => ({
  id: "ses_child",
  title: "Media child",
  status: SubagentStatus.Waiting,
  ...(work === undefined ? {} : { work }),
});

async function mountSidebar(deadlineMs?: number) {
  const peer = subagentPeer();
  const [sessionID, navigate] = createSignal("ses_open");
  const [client, replaceClient] = createSignal(peer.client);
  const ink = RGBA.fromInts(255, 255, 255);
  const context = {
    get client() {
      return client();
    },
    theme: {
      text: { base: ink, muted: ink, feedback: { warning: { base: ink }, error: { base: ink } } },
    },
  };
  const slot = {
    get sessionID() {
      return sessionID();
    },
  };
  const { renderer, renderOnce, captureCharFrame } = await testRender(() => {
    const node: unknown = Reflect.apply(
      subagentSidebar,
      undefined,
      deadlineMs === undefined ? [context, slot] : [context, slot, deadlineMs],
    );
    assert.ok(node instanceof BaseRenderable);
    return node;
  });
  vi.useFakeTimers();
  const unmount = () => {
    renderer.destroy();
  };
  return {
    ...peer,
    navigate,
    replaceClient,
    unmount,
    async frame() {
      await renderOnce();
      return captureCharFrame();
    },
    [Symbol.dispose]() {
      unmount();
      vi.useRealTimers();
    },
  };
}

// Bun normally resolves Solid's SSR entry, where effects do not run. Exercise the real
// renderer in an isolated Bun process with its reactive entry, not a mocked Solid runtime.
if (import.meta.resolve("solid-js").endsWith("/server.js")) {
  test("Subagent sidebar lifecycle runs with reactive Solid", () => {
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--conditions=browser",
        "test",
        import.meta.path,
        "-t",
        "^Subagent sidebar",
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 4000 },
    );
    assert.equal(run.exitCode, 0, run.stdout.toString() + run.stderr.toString());
  });
} else {
  describe("Subagent sidebar", () => {
    test("keeps one quiet watch and removes the last row on an empty answer", async () => {
      using host = await mountSidebar();
      const snapshot = host.watch.next();
      expect(snapshot.input).toEqual({ sessionID: "ses_open" });
      snapshot.resolve({ cursor: "first", rows: [row("Active child")] });

      await Promise.resolve();
      const wait = host.watch.next();
      expect(wait.input).toEqual({ sessionID: "ses_open", cursor: "first" });
      // Only the watch's own deadline is pending: nothing polls while it waits.
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10_000);
      expect(host.watch.pending).toHaveLength(0);
      expect(host.list.pending).toHaveLength(0);
      expect(await host.frame()).toContain("Active child");

      wait.resolve({ cursor: "empty", rows: [] });
      expect(await host.frame()).not.toContain("Active child");
      expect(host.watch.next().input).toEqual({ sessionID: "ses_open", cursor: "empty" });
    });

    test.each([
      [
        "connection loss",
        Object.assign(new Error("connection lost"), { name: "ClientError", reason: "Transport" }),
        true,
      ],
      ["RPC unavailable", { type: "rpc.unavailable", message: "RPC is unavailable" }, false],
    ] as const)("retains rows and takes a fresh snapshot after %s", async (_, failure, replace) => {
      using host = await mountSidebar();
      host.watch.next().resolve({ cursor: "old", rows: [row("Before disconnect")] });
      expect(await host.frame()).toContain("Before disconnect");
      host.watch.next().reject(failure);
      // The sidebar has seen the failure before the connection is replaced.
      await Promise.resolve();

      const recovered = replace ? subagentPeer() : host;
      if (replace) host.replaceClient(recovered.client);
      expect(await host.frame()).toContain("Before disconnect");
      expect(host.list.pending).toHaveLength(0);
      vi.runOnlyPendingTimers();

      const snapshot = recovered.watch.next();
      expect(snapshot.input).toEqual({ sessionID: "ses_open" });
      snapshot.resolve({ cursor: "new", rows: [row("After reconnect")] });
      const frame = await host.frame();
      expect(frame).toContain("After reconnect");
      expect(frame).not.toContain("Before disconnect");
      expect(recovered.watch.next().input).toEqual({ sessionID: "ses_open", cursor: "new" });
    });

    test("aborts on navigation and unmount and ignores late responses", async () => {
      using host = await mountSidebar();
      host.watch.next().resolve({ cursor: "open", rows: [row("Original child")] });
      expect(await host.frame()).toContain("Original child");
      const previous = host.watch.next();

      host.navigate("ses_other");
      expect(previous.signal.aborted).toBe(true);
      const current = host.watch.next();
      expect(current.input).toEqual({ sessionID: "ses_other" });
      expect(await host.frame()).not.toContain("Original child");
      current.resolve({ cursor: "other", rows: [row("New child")] });
      expect(await host.frame()).toContain("New child");
      const last = host.watch.next();
      previous.resolve({ cursor: "late", rows: [row("Stale child")] });
      const frame = await host.frame();
      expect(frame).toContain("New child");
      expect(frame).not.toContain("Stale child");
      expect(host.watch.pending).toHaveLength(0);

      host.unmount();
      expect(last.signal.aborted).toBe(true);
      last.resolve({ cursor: "unmounted", rows: [row("Late child")] });
      await Promise.resolve();
      expect(host.watch.pending).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    test("waits past the server's bound, then abandons the watch and asks again without a warning", async () => {
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      {
        using host = await mountSidebar();
        host.watch.next().resolve({ cursor: "first", rows: [row("Active child")] });
        await Promise.resolve();
        const wait = host.watch.next();
        // The server answers at its bound, so a client that has given up by then misses the answer.
        vi.advanceTimersByTime(subagentWatchMs);
        expect(wait.signal.aborted).toBe(false);
        expect(host.watch.pending).toHaveLength(0);
      }

      using host = await mountSidebar(1000);
      host.watch.next().resolve({ cursor: "first", rows: [row("Active child")] });
      await Promise.resolve();
      const silent = host.watch.next();
      vi.advanceTimersByTime(999);
      expect(silent.signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(silent.signal.aborted).toBe(true);

      const restarted = host.watch.next();
      expect(restarted.input).toEqual({ sessionID: "ses_open" });
      expect(host.list.pending).toHaveLength(0);
      silent.resolve({ cursor: "stale", rows: [row("Stale child")] });
      restarted.resolve({ cursor: "again", rows: [row("Fresh child")] });
      const frame = await host.frame();
      expect(frame).toContain("Fresh child");
      expect(frame).not.toContain("Stale child");
      expect(host.watch.next().input).toEqual({ sessionID: "ses_open", cursor: "again" });
      expect(warn).not.toHaveBeenCalled();
    });

    test("abandons the request in flight at once when the client is replaced", async () => {
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      using host = await mountSidebar();
      host.watch.next().resolve({ cursor: "old", rows: [row("Old server child")] });
      await Promise.resolve();
      const inflight = host.watch.next();
      const replacement = subagentPeer();

      host.replaceClient(replacement.client);
      expect(inflight.signal.aborted).toBe(true);
      const snapshot = replacement.watch.next();
      expect(snapshot.input).toEqual({ sessionID: "ses_open" });
      expect(host.watch.pending).toHaveLength(0);
      inflight.resolve({ cursor: "late", rows: [row("Late old child")] });
      snapshot.resolve({ cursor: "new", rows: [row("New server child")] });
      const frame = await host.frame();
      expect(frame).toContain("New server child");
      expect(frame).not.toContain("Late old child");
      expect(replacement.watch.next().input).toEqual({ sessionID: "ses_open", cursor: "new" });
      expect(warn).not.toHaveBeenCalled();
    });

    test("warns once for an unexpected failure and does not poll list", async () => {
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      using host = await mountSidebar();
      host.watch.next().reject(new Error("unexpected failure"));
      await Promise.resolve();
      vi.runOnlyPendingTimers();
      host.watch.next().reject(new Error("unexpected failure again"));
      await Promise.resolve();
      vi.runOnlyPendingTimers();

      expect(host.watch.next().input).toEqual({ sessionID: "ses_open" });
      expect(host.list.pending).toHaveLength(0);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    test("polls list only after the server reports the watch method missing", async () => {
      using host = await mountSidebar();
      host.watch.next().reject({
        type: "rpc.method_not_found",
        message: "Unknown RPC method: omsago.subagents.watch",
      });
      await Promise.resolve();
      const list = host.list.next();
      expect(list.input).toEqual({ sessionID: "ses_open" });
      vi.advanceTimersByTime(10_000);
      expect(host.list.pending).toHaveLength(0);

      list.resolve([row("List-only child")]);
      expect(await host.frame()).toContain("List-only child");
      vi.runOnlyPendingTimers();
      host.list.next().resolve([]);
      expect(await host.frame()).not.toContain("List-only child");
      expect(host.watch.pending).toHaveLength(0);

      host.unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    test("shows the pending attempt and its local time, redrawing when only they change", async () => {
      using host = await mountSidebar();
      host.watch.next().resolve({
        cursor: "scheduled",
        rows: [retrying({ attempt: 2, next: at(14, 5, 9) })],
      });
      expect(await host.frame()).toMatch(
        /Retrying Stalled child *\nAttempt 2 at 14:05:09 *\nModel pending/,
      );

      host.watch.next().resolve({
        cursor: "rescheduled",
        rows: [retrying({ attempt: 2, next: at(14, 5, 41) })],
      });
      const rescheduled = await host.frame();
      expect(rescheduled).toContain("Attempt 2 at 14:05:41");
      expect(rescheduled).not.toContain("14:05:09");

      host.watch.next().resolve({
        cursor: "next attempt",
        rows: [retrying({ attempt: 3, next: at(14, 5, 41) })],
      });
      expect(await host.frame()).toContain("Attempt 3 at 14:05:41");

      host.watch.next().resolve({ cursor: "resumed", rows: [row("Stalled child")] });
      expect(await host.frame()).toMatch(/Running {2}Stalled child *\nModel pending/);
    });

    test("shows a bare Retrying for a server that sends no retry detail", async () => {
      using host = await mountSidebar();
      host.watch.next().resolve({ cursor: "legacy", rows: [retrying()] });

      expect(await host.frame()).toMatch(/Retrying Stalled child *\nModel pending/);
    });

    test("names the work a waiting child owns, redrawing when only the kinds change", async () => {
      using host = await mountSidebar();
      host.watch.next().resolve({ cursor: "shell", rows: [waiting(["shell"])] });
      expect(await host.frame()).toMatch(/Waiting {2}Media child *\nFor shell *\nModel pending/);

      host.watch.next().resolve({ cursor: "video", rows: [waiting(["video"])] });
      const video = await host.frame();
      expect(video).toMatch(/Waiting {2}Media child *\nFor video generation *\nModel pending/);
      expect(video).not.toContain("shell");

      host.watch.next().resolve({ cursor: "both", rows: [waiting(["shell", "video"])] });
      expect(await host.frame()).toContain("For shell, video generation");
    });

    test("shows a plain Waiting row from an older server that only lists", async () => {
      using host = await mountSidebar();
      host.watch.next().reject({
        type: "rpc.method_not_found",
        message: "Unknown RPC method: omsago.subagents.watch",
      });
      await Promise.resolve();
      host.list.next().resolve([waiting()]);

      expect(await host.frame()).toMatch(/Waiting {2}Media child *\nModel pending/);
    });
  });
}
