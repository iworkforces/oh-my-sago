import { describe, expect, spyOn, test, vi } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { LocationRef } from "@opencode/client";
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
import { type CompatibilityNotice, type Toast, toastRpc } from "../src/toast.js";
import plugin from "../src/tui.js";

type ToastHandler = (event: { readonly data: Toast }) => void;

type NoticesInput = Record<string, never>;
type Notices = { readonly notices: CompatibilityNotice[] };

type Failure = "rpc" | "subscribe";

type Route = ReturnType<Plugin.Context["ui"]["router"]["current"]>;

// The routed session "ses_open" has a child "ses_child"; every other session is its own root.
const roots = new Map([["ses_child", "ses_open"]]);

function fakeHost(failure?: Failure, renderer: object = {}) {
  const events = new EventEmitter();
  const rpc = new EventEmitter();
  const notices = requests<NoticesInput, Notices>();
  // How many toast subscriptions were open as each notices fetch started.
  const subscribedAtFetch: number[] = [];
  // The toast API throws this many times before it shows a toast again.
  const display = { failures: 0 };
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
          notices(input: NoticesInput, options: { readonly signal: AbortSignal }) {
            subscribedAtFetch.push(rpc.listenerCount("toast"));
            return notices.call(input, options);
          },
          events: {
            on(name: "toast", handler: ToastHandler) {
              if (failure === "subscribe") throw error;
              // Like the OpenCode client, a handler that throws ends its subscription.
              const listener = (event: { readonly data: Toast }): void => {
                try {
                  handler(event);
                } catch {
                  rpc.off(name, listener);
                }
              };
              rpc.on(name, listener);
              return () => {
                rpc.off(name, listener);
              };
            },
          },
        };
      },
    },
    renderer,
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
          if (display.failures > 0) {
            display.failures -= 1;
            throw new Error("toast area unavailable");
          }
          toasts.push(options);
        },
      },
    },
  } satisfies {
    readonly client: {
      rpc(definition: typeof toastRpc): {
        notices(input: NoticesInput, options: { readonly signal: AbortSignal }): Promise<Notices>;
        readonly events: { on(name: "toast", handler: ToastHandler): () => void };
      };
    };
    readonly renderer: object;
    readonly data: Pick<Plugin.Context["data"], "on"> & {
      readonly session: Pick<Plugin.Context["data"]["session"], "root">;
    };
    readonly ui: Pick<Plugin.Context["ui"], "slot" | "toast"> & {
      readonly router: Pick<Plugin.Context["ui"]["router"], "current">;
    };
  };
  return {
    context,
    events,
    rpc,
    router,
    slots,
    toasts,
    error,
    notices,
    subscribedAtFetch,
    display,
  };
}

// Exercise a plugin definition's setup with only the SDK capabilities it uses.
async function load(renderer?: object, setup: unknown = plugin.setup) {
  const { context, ...host } = fakeHost(undefined, renderer);
  assert.ok(typeof setup === "function");
  const cleanup: unknown = await Reflect.apply(setup, undefined, [context]);
  assert.ok(typeof cleanup === "function");
  return {
    ...host,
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

// A notices answer reaches the toast API through promise callbacks alone, and those all run
// before the next turn of the event loop.
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const noticeMs = 1_234;
const notice = (noticeID: string, message: string): CompatibilityNotice => ({
  noticeID,
  message,
  variant: ToastVariant.Warning,
  duration: noticeMs,
});
const duplicate = notice("omo.duplicate", "Remove the extra OmO entry from your plugins");
const drift = notice("drift.session", "OpenCode changed a session contract omsago adapts");
// The toast a notice shows: its toast fields, without its ID.
const shown = ({ message, variant, duration }: CompatibilityNotice) => ({
  message,
  variant,
  ...(duration === undefined ? {} : { duration }),
});

function noticeTimers(timers: DisposableStack): void {
  vi.useFakeTimers();
  timers.defer(() => {
    vi.useRealTimers();
  });
}

let reloads = 0;
// A plugin reload imports the entry again, so module state doesn't carry over to the next setup.
async function reloadedSetup(): Promise<unknown> {
  reloads += 1;
  const entry: unknown = await import(`../src/tui.js?reload=${reloads}`);
  assert.ok(typeof entry === "object" && entry !== null);
  const definition: unknown = Reflect.get(entry, "default");
  assert.ok(typeof definition === "object" && definition !== null);
  return Reflect.get(definition, "setup");
}

test("TUI shows the notices raised before it mounted once subscribed, whatever is open", async () => {
  using timers = new DisposableStack();
  noticeTimers(timers);
  await using host = await load();
  host.router.route = { type: "home" };

  const fetch = host.notices.next();
  expect(fetch.input).toEqual({});
  expect(host.subscribedAtFetch).toEqual([1]);
  fetch.resolve({ notices: [duplicate, drift] });
  await Promise.resolve();

  vi.advanceTimersByTime(noticeMs - 1);
  expect(host.toasts).toEqual([shown(duplicate)]);
  vi.advanceTimersByTime(1);
  expect(host.toasts).toEqual([shown(duplicate), shown(drift)]);
});

test("TUI treats a server without the notices method as having none and keeps its toasts", async () => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await using host = await load();

  host.notices.next().reject({
    type: "rpc.method_not_found",
    message: "Unknown RPC method: omsago.notices",
  });
  await settle();
  host.rpc.emit("toast", { data: { message: "fallback model", variant: ToastVariant.Warning } });

  expect(host.toasts).toEqual([{ message: "fallback model", variant: "warning" }]);
  expect(warn).not.toHaveBeenCalled();
});

test("the TUI retries retained notices after a transient failure and cancels the retry on disposal", async () => {
  using timers = new DisposableStack();
  noticeTimers(timers);
  await using recovered = await load();
  recovered.notices.next().reject({ type: "rpc.unavailable" });
  await settle();
  vi.advanceTimersByTime(1_000);
  recovered.notices.next().resolve({ notices: [duplicate] });
  await settle();
  expect(recovered.toasts).toEqual([shown(duplicate)]);

  await using disposed = await load();
  disposed.notices
    .next()
    .reject(Object.assign(new Error("offline"), { name: "ClientError", reason: "Transport" }));
  await settle();
  await disposed[Symbol.asyncDispose]();
  vi.advanceTimersByTime(1_000);
  expect(disposed.notices.pending).toHaveLength(0);
});

test.each([
  ["a payload that is not a toast", { message: 42, variant: "loud" }, 0],
  ["an event without a payload", null, 0],
  ["a toast the toast API fails to show", { message: "lost", variant: ToastVariant.Info }, 1],
] as const)("TUI still shows the next toast after %s", async (_, data, failures) => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await using host = await load();

  host.display.failures = failures;
  host.rpc.emit("toast", { data });
  host.rpc.emit("toast", { data: { message: "next", variant: ToastVariant.Info } });

  expect(host.toasts).toEqual([{ message: "next", variant: "info" }]);
  expect(host.rpc.listenerCount("toast")).toBe(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

test("TUI shows a notice once when it arrives both live and in the fetched snapshot", async () => {
  using timers = new DisposableStack();
  noticeTimers(timers);
  await using host = await load();
  const fetch = host.notices.next();

  host.rpc.emit("toast", { data: duplicate });
  fetch.resolve({ notices: [duplicate, drift] });
  await Promise.resolve();
  host.rpc.emit("toast", { data: drift });

  expect(host.toasts).toEqual([shown(duplicate)]);
  vi.advanceTimersByTime(2 * noticeMs);
  expect(host.toasts).toEqual([shown(duplicate), shown(drift)]);
});

test("TUI reload shows only undisplayed notices, while another TUI shows its own copy", async () => {
  using timers = new DisposableStack();
  noticeTimers(timers);
  const renderer = {};
  const first = await load(renderer);
  first.notices.next().resolve({ notices: [duplicate, drift] });
  await Promise.resolve();
  expect(first.toasts).toEqual([shown(duplicate)]);
  await first[Symbol.asyncDispose]();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(2 * noticeMs);

  await using reloaded = await load(renderer, await reloadedSetup());
  const fetch = reloaded.notices.next();
  reloaded.rpc.emit("toast", { data: duplicate });
  fetch.resolve({ notices: [duplicate, drift] });
  await Promise.resolve();
  await using other = await load({});
  other.notices.next().resolve({ notices: [duplicate] });
  await Promise.resolve();

  expect(first.toasts).toEqual([shown(duplicate)]);
  expect(reloaded.toasts).toEqual([shown(drift)]);
  expect(other.toasts).toEqual([shown(duplicate)]);
});

test("a retained notice that fails to display does not stall the next one", async () => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await using host = await load();
  host.display.failures = 1;
  host.notices.next().resolve({ notices: [duplicate, drift] });
  await settle();

  expect(host.toasts).toEqual([shown(drift)]);
  expect(warn).toHaveBeenCalledTimes(1);
});

type NoticeRequest = ReturnType<ReturnType<typeof fakeHost>["notices"]["next"]>;

test.each([
  [
    "answer",
    (request: NoticeRequest) => {
      request.resolve({ notices: [duplicate] });
    },
  ],
  [
    "abort error",
    (request: NoticeRequest) => {
      request.reject(new DOMException("The operation was aborted.", "AbortError"));
    },
  ],
] as const)("TUI cleanup aborts the notices fetch and ignores its late %s", async (_, end) => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  const host = await load();
  const fetch = host.notices.next();

  await host[Symbol.asyncDispose]();
  expect(fetch.signal.aborted).toBe(true);
  end(fetch);
  await settle();

  expect(host.toasts).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
});

test.each(["rpc", "subscribe"] as const)(
  "TUI setup unsubscribes its listeners and rethrows when the toast forwarding fails at %s",
  async (failure) => {
    const { context, events, rpc, error, notices } = fakeHost(failure);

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
    expect(notices.pending).toHaveLength(0);
  },
);

function requests<Input, Output>() {
  const pending: (PromiseWithResolvers<Output> & {
    readonly input: Input;
    readonly signal: AbortSignal;
    readonly location?: LocationRef;
  })[] = [];
  return {
    pending,
    call(
      this: void,
      input: Input,
      options: { readonly signal: AbortSignal; readonly location?: LocationRef },
    ): Promise<Output> {
      const result = Promise.withResolvers<Output>();
      pending.push({ ...result, input, ...options });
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
  const [location, move] = createSignal<LocationRef>({ directory: "/session-workspace" });
  const ink = RGBA.fromInts(255, 255, 255);
  const context = {
    client: peer.client,
    location: { directory: "/client-default" },
    data: { session: { get: () => ({ location: location() }) } },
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
    move,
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
      expect(snapshot.location).toEqual({ directory: "/session-workspace" });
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

    test("restarts the watch when the mounted session moves to another location", async () => {
      using host = await mountSidebar();
      const before = host.watch.next();
      host.move({ directory: "/moved" });
      expect(before.signal.aborted).toBe(true);
      const after = host.watch.next();
      expect(after.input).toEqual({ sessionID: "ses_open" });
      expect(after.location).toEqual({ directory: "/moved" });
    });

    test.each([
      [
        "connection loss",
        Object.assign(new Error("connection lost"), { name: "ClientError", reason: "Transport" }),
      ],
      ["RPC unavailable", { type: "rpc.unavailable", message: "RPC is unavailable" }],
    ] as const)("retains rows and takes a fresh snapshot after %s", async (_, failure) => {
      using host = await mountSidebar();
      host.watch.next().resolve({ cursor: "old", rows: [row("Before disconnect")] });
      expect(await host.frame()).toContain("Before disconnect");
      host.watch.next().reject(failure);

      expect(await host.frame()).toContain("Before disconnect");
      expect(host.list.pending).toHaveLength(0);
      vi.runOnlyPendingTimers();

      const snapshot = host.watch.next();
      expect(snapshot.input).toEqual({ sessionID: "ses_open" });
      snapshot.resolve({ cursor: "new", rows: [row("After reconnect")] });
      const frame = await host.frame();
      expect(frame).toContain("After reconnect");
      expect(frame).not.toContain("Before disconnect");
      expect(host.watch.next().input).toEqual({ sessionID: "ses_open", cursor: "new" });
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

    test("times out a stalled list fallback and ignores its late response", async () => {
      using host = await mountSidebar(100);
      host.watch.next().reject({ type: "rpc.method_not_found" });
      await Promise.resolve();
      const stalled = host.list.next();
      vi.advanceTimersByTime(100);
      expect(stalled.signal.aborted).toBe(true);
      vi.advanceTimersByTime(999);
      expect(host.list.pending).toHaveLength(0);
      vi.advanceTimersByTime(1);
      const retry = host.list.next();
      retry.resolve([row("Recovered child")]);
      stalled.resolve([row("Stale child")]);
      const frame = await host.frame();
      expect(frame).toContain("Recovered child");
      expect(frame).not.toContain("Stale child");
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
