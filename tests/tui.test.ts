import { describe, expect, spyOn, test, vi } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { LocationRef } from "@opencode/client";
import type { Plugin } from "@opencode/plugin/tui";
import type { KeymapCommand, KeymapLayer, SlotMap, SlotPath } from "@opencode/plugin/tui/context";
import { BaseRenderable, type CapturedFrame, RGBA } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { createRoot, createSignal, onCleanup } from "solid-js";
import { mismatchNoticeID, statusNotices } from "../src/compatibility-status.js";
import { SubagentStatus, ToastVariant } from "../src/enums.js";
import { omsagoVersion } from "../src/qualification.js";
import { element, subagentSidebar } from "../src/subagent-sidebar.js";
import {
  type Subagent,
  type SubagentWatchInput,
  type SubagentWatchSnapshot,
  subagentWatchMs,
  subagentsRpc,
} from "../src/subagents.js";
import {
  type CompatibilityNotice,
  type CompatibilityStatus,
  statusProtocol,
  toastRpc,
} from "../src/toast.js";
import plugin from "../src/tui.js";

type RpcEvent = "toast" | "withdrawn";
// The client hands event payloads over unchecked.
type EventHandler = (event: { readonly data: unknown }) => void;

type NoticesInput = Record<string, never>;
// An older server's notices have neither kind nor title.
type Notices = { readonly notices: readonly unknown[] };

type Failure = "rpc" | "subscribe";

type Route = ReturnType<Plugin.Context["ui"]["router"]["current"]>;

// The routed session "ses_open" has a child "ses_child"; every other session is its own root.
const roots = new Map([["ses_child", "ses_open"]]);

function fakeHost(failure?: Failure, renderer: object = {}) {
  const events = new EventEmitter();
  const rpc = new EventEmitter();
  const notices = requests<NoticesInput, Notices>();
  const status = requests<NoticesInput, unknown>();
  // How many toast subscriptions were open as each notices fetch started.
  const subscribedAtFetch: number[] = [];
  // How many toast and withdrawal subscriptions were open as each status fetch started.
  const subscribedAtStatus: Record<RpcEvent, number>[] = [];
  // The status call throws this many times before it asks the server again.
  const statusCall = { failures: 0 };
  // The toast API throws this many times before it shows a toast again.
  const display = { failures: 0 };
  const toasts: Parameters<Plugin.Context["ui"]["toast"]["show"]>[0][] = [];
  const slots = new Set<Parameters<Plugin.Context["ui"]["slot"]>[0]>();
  // Like the host, removing a claim or closing a dialog disposes what its render created.
  const mounted = new Map<object, () => void>();
  const layers = new Set<KeymapLayer>();
  const dialogs: { readonly render: () => unknown; readonly onClose?: () => void }[] = [];
  const closeDialogs = (): void => {
    for (const dialog of dialogs.splice(0)) {
      dialog.onClose?.();
      mounted.get(dialog)?.();
      mounted.delete(dialog);
    }
  };
  const mount = (owner: object, render: () => unknown): unknown =>
    createRoot((dispose) => {
      mounted.set(owner, dispose);
      return render();
    });
  const error = new Error("toast forwarding unavailable");
  const router: { route: Route } = { route: { type: "session", sessionID: "ses_open" } };
  const ink = RGBA.fromInts(255, 255, 255);
  // A distinct ink per feedback kind and for the scrollbar, so a test can tell which one is drawn.
  const feedback = {
    error: { base: RGBA.fromInts(255, 0, 0), muted: ink },
    warning: { base: RGBA.fromInts(255, 255, 0), muted: ink },
    success: { base: RGBA.fromInts(0, 255, 0), muted: ink },
    info: { base: RGBA.fromInts(0, 0, 255), muted: ink },
  };
  const theme = {
    text: { base: ink, muted: ink, feedback },
    background: { base: RGBA.fromInts(0, 0, 0) },
    scrollbar: { base: RGBA.fromInts(0, 255, 255) },
    surface: () => theme,
  };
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
          status(input: NoticesInput, options: { readonly signal: AbortSignal }) {
            subscribedAtStatus.push({
              toast: rpc.listenerCount("toast"),
              withdrawn: rpc.listenerCount("withdrawn"),
            });
            if (statusCall.failures > 0) {
              statusCall.failures -= 1;
              throw new Error("status call unavailable");
            }
            return status.call(input, options);
          },
          events: {
            on(name: RpcEvent, handler: EventHandler) {
              if (failure === "subscribe") throw error;
              // Like the OpenCode client, a handler that throws ends its subscription.
              const listener = (event: { readonly data: unknown }): void => {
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
    theme,
    keymap: {
      layer(factory) {
        const layer = factory();
        layers.add(layer);
        onCleanup(() => {
          layers.delete(layer);
        });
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
          mounted.get(claim)?.();
          mounted.delete(claim);
        };
      },
      dialog: {
        show(render, onClose) {
          // A new dialog replaces the open one.
          closeDialogs();
          dialogs.push(onClose === undefined ? { render } : { render, onClose });
        },
        clear: closeDialogs,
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
        status(input: NoticesInput, options: { readonly signal: AbortSignal }): Promise<unknown>;
        readonly events: { on(name: RpcEvent, handler: EventHandler): () => void };
      };
    };
    readonly renderer: object;
    readonly theme: object;
    readonly keymap: Pick<Plugin.Context["keymap"], "layer">;
    readonly data: Pick<Plugin.Context["data"], "on"> & {
      readonly session: Pick<Plugin.Context["data"]["session"], "root">;
    };
    readonly ui: Pick<Plugin.Context["ui"], "slot" | "toast"> & {
      readonly router: Pick<Plugin.Context["ui"]["router"], "current">;
      readonly dialog: Pick<Plugin.Context["ui"]["dialog"], "show" | "clear">;
    };
  };
  return {
    context,
    theme,
    events,
    rpc,
    router,
    slots,
    toasts,
    error,
    notices,
    status,
    statusCall,
    subscribedAtFetch,
    subscribedAtStatus,
    display,
    layers,
    dialogs,
    /** Renders the claim appended to a slot, as the host does while it shows that slot. */
    mountSlot(path: SlotPath, input: SlotMap[SlotPath]): unknown {
      const claim = [...slots].find((slot) => slot.append === path);
      assert.ok(claim, `expected a claim on ${path}`);
      return mount(claim, () => Reflect.apply(claim.render, undefined, [input]));
    },
    /** Renders the open dialog, as the host does until it closes. */
    mountDialog(): unknown {
      const dialog = dialogs.at(-1);
      assert.ok(dialog, "expected an open dialog");
      return mount(dialog, dialog.render);
    },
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

test("TUI claims the sidebar, the prompt status row and the app while the plugin is loaded", async () => {
  const host = await load();

  expect([...host.slots].map((slot) => slot.append)).toEqual([
    "sidebar.content",
    "prompt.footer.status",
    "app",
  ]);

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
const notice = (
  noticeID: string,
  title: string,
  message: string,
  variant: ToastVariant,
): CompatibilityNotice => ({
  noticeID,
  kind: "drift",
  title,
  message,
  variant,
  duration: noticeMs,
});
const duplicate = notice(
  "omo.duplicate",
  "Fixture duplicate entry",
  "Remove the extra OmO entry from your plugins",
  ToastVariant.Error,
);
const drift = notice(
  "drift.session",
  "Fixture contract drift",
  "OpenCode changed a session contract omsago adapts",
  ToastVariant.Warning,
);
// The toast a notice shows: its toast fields, without its ID.
const shown = ({ title, message, variant, duration }: CompatibilityNotice) => ({
  title,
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
    const { context, events, rpc, error, notices, status, slots } = fakeHost(failure);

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
    expect(rpc.listenerCount("withdrawn")).toBe(0);
    expect(notices.pending).toHaveLength(0);
    expect(status.pending).toHaveLength(0);
    expect(slots.size).toBe(0);
  },
);

// The status answer a server gives for these notices, from this TUI's own omsago build.
const statusAnswer = (notices: readonly CompatibilityNotice[]): CompatibilityStatus => ({
  protocol: statusProtocol,
  version: omsagoVersion(),
  host: { version: "0.0.0-host", qualified: false },
  omo: { version: null, qualified: false },
  qualified: { hosts: [], omo: [] },
  unrouted: [],
  notices: notices.map(({ noticeID, kind, title, variant, message }) => ({
    noticeID,
    kind,
    title,
    variant,
    message,
  })),
});

const paletteCommand = (layers: ReadonlySet<KeymapLayer>): KeymapCommand => {
  const command = [...layers]
    .flatMap(({ commands = [] }) => commands)
    .find(({ palette }) => palette === true);
  assert.ok(command, "expected a palette command");
  return command;
};

const isEnabled = ({ enabled }: KeymapCommand): boolean =>
  typeof enabled === "function" ? enabled() : enabled !== false;

test("the TUI reads a status answer in its protocol from its own omsago as the server's notices", () => {
  const answer = statusAnswer([duplicate, drift]);

  expect(statusNotices(answer, omsagoVersion())).toEqual(answer.notices);
  expect(() => statusNotices({ notices: answer.notices }, omsagoVersion())).toThrow();
  expect(() =>
    statusNotices({ ...answer, notices: [{ unreadable: true }] }, omsagoVersion()),
  ).toThrow();
});

test.each([
  ["status protocol", { protocol: statusProtocol + 1, notices: [{ unreadable: true }] }, []],
  ["omsago version", { version: "0.0.0-mismatch" }, [duplicate.noticeID]],
  [
    "omsago version, whose notices this build cannot read",
    { version: "0.0.0-mismatch", notices: [{ unreadable: true }] },
    [],
  ],
] as const)(
  "a server with another %s gets the TUI's mismatch notice first",
  (_, change, readable) => {
    const notices = statusNotices({ ...statusAnswer([duplicate]), ...change }, omsagoVersion());

    expect(notices.map(({ noticeID }) => noticeID)).toEqual([mismatchNoticeID, ...readable]);
    for (const value of Object.values(change))
      if (typeof value !== "object") expect(notices[0]?.message).toContain(String(value));
  },
);

test("TUI subscribes to toasts and withdrawals before it fetches the status", async () => {
  await using host = await load();

  expect(host.status.next().input).toEqual({});
  expect(host.subscribedAtStatus).toEqual([{ toast: 1, withdrawn: 1 }]);
  expect(host.notices.pending).toHaveLength(1);
});

test("TUI asks for the status again on each notice toast and withdrawal, and only the latest answer counts", async () => {
  using timers = new DisposableStack();
  noticeTimers(timers);
  await using host = await load();
  host.mountSlot("app", {});
  const first = host.status.next();

  host.rpc.emit("toast", { data: duplicate });
  expect(first.signal.aborted).toBe(true);
  const second = host.status.next();
  host.rpc.emit("withdrawn", { data: { noticeID: duplicate.noticeID } });
  expect(second.signal.aborted).toBe(true);
  const latest = host.status.next();
  host.rpc.emit("toast", { data: { message: "fallback model", variant: ToastVariant.Warning } });
  expect(host.status.pending).toHaveLength(0);

  first.resolve(statusAnswer([duplicate]));
  second.resolve(statusAnswer([duplicate]));
  await settle();
  expect(isEnabled(paletteCommand(host.layers))).toBe(false);
  latest.resolve(statusAnswer([drift]));
  await settle();
  expect(isEnabled(paletteCommand(host.layers))).toBe(true);

  // Nothing polls: only the notice toast's display timer was pending.
  vi.advanceTimersByTime(60_000);
  expect(vi.getTimerCount()).toBe(0);
  expect(host.status.pending).toHaveLength(0);
});

test.each([
  ["an unavailable RPC", { type: "rpc.unavailable" }],
  [
    "a connection loss",
    Object.assign(new Error("offline"), { name: "ClientError", reason: "Transport" }),
  ],
] as const)("after %s the status and the notices share one retry timer", async (_, failure) => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  using timers = new DisposableStack();
  noticeTimers(timers);
  await using host = await load();

  host.status.next().reject(failure);
  host.notices.next().reject(failure);
  await settle();
  // One timer asks again for both.
  expect(vi.getTimerCount()).toBe(1);
  expect(host.status.pending).toHaveLength(0);

  vi.advanceTimersByTime(1_000);
  host.notices.next().resolve({ notices: [] });
  await settle();
  expect(host.status.next().input).toEqual({});
  expect(vi.getTimerCount()).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

type StatusRequest = ReturnType<ReturnType<typeof fakeHost>["status"]["next"]>;

test.each([
  [
    "an older server's missing method",
    (request: StatusRequest) => {
      request.reject({ type: "rpc.method_not_found" });
    },
    0,
  ],
  [
    "a malformed answer",
    (request: StatusRequest) => {
      request.resolve({ protocol: "one" });
    },
    2,
  ],
] as const)("after %s the status sets no retry timer", async (_, end, warnings) => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  using timers = new DisposableStack();
  noticeTimers(timers);
  await using host = await load();

  end(host.status.next());
  await settle();
  host.notices.next().resolve({ notices: [] });
  await settle();
  end(host.status.next());
  await settle();

  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);
  expect(host.status.pending).toHaveLength(0);
  expect(host.notices.pending).toHaveLength(0);
  expect(warn).toHaveBeenCalledTimes(warnings);
});

test("a status answer to a live event cancels the pending status retry", async () => {
  using timers = new DisposableStack();
  noticeTimers(timers);
  await using host = await load();
  host.status.next().reject({ type: "rpc.unavailable" });
  await settle();
  expect(vi.getTimerCount()).toBe(1);

  host.rpc.emit("withdrawn", { data: { noticeID: duplicate.noticeID } });
  host.status.next().resolve(statusAnswer([]));
  await settle();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(1_000);
  expect(host.status.pending).toHaveLength(0);
});

test("disposal cancels a pending status retry", async () => {
  using timers = new DisposableStack();
  noticeTimers(timers);
  const host = await load();
  host.status.next().reject({ type: "rpc.unavailable" });
  await settle();
  expect(vi.getTimerCount()).toBe(1);

  await host[Symbol.asyncDispose]();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(1_000);
  expect(host.status.pending).toHaveLength(0);
});

test("a server reloaded without the status method clears what an earlier status reported", async () => {
  await using host = await load();
  host.mountSlot("app", {});
  host.status.next().resolve(statusAnswer([duplicate]));
  await settle();
  expect(isEnabled(paletteCommand(host.layers))).toBe(true);

  host.rpc.emit("toast", { data: drift });
  host.status.next().reject({ type: "rpc.method_not_found" });
  await settle();

  expect(isEnabled(paletteCommand(host.layers))).toBe(false);
  expect(host.status.pending).toHaveLength(0);
});

test("TUI keeps its subscriptions when the status call throws inside its handlers", async () => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await using host = await load();
  host.statusCall.failures = 2;

  host.rpc.emit("toast", { data: duplicate });
  host.rpc.emit("withdrawn", { data: null });
  host.rpc.emit("toast", { data: { message: "next", variant: ToastVariant.Info } });
  await settle();

  expect(host.rpc.listenerCount("toast")).toBe(1);
  expect(host.rpc.listenerCount("withdrawn")).toBe(1);
  expect(host.toasts.at(-1)).toEqual({ message: "next", variant: "info" });
  expect(warn).toHaveBeenCalledTimes(2);
});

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
  const reactive = (pattern: string, timeout: number): void => {
    const run = Bun.spawnSync(
      [process.execPath, "--conditions=browser", "test", import.meta.path, "-t", pattern],
      { stdout: "pipe", stderr: "pipe", timeout },
    );
    assert.equal(run.exitCode, 0, run.stdout.toString() + run.stderr.toString());
  };
  test("Subagent sidebar lifecycle runs with reactive Solid", () => {
    reactive("^Subagent sidebar", 4000);
  });
  test("Compatibility status rendering runs with reactive Solid", () => {
    reactive("^Compatibility status", 8000);
  }, 10_000);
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

  const homeFooter = { mode: "normal", showDetails: true } as const;
  const sessionFooter = { ...homeFooter, sessionID: "ses_open" } as const;

  // The ink of the first drawn text on a screen's first row.
  const firstInk = (screen: { captureSpans(): CapturedFrame }): RGBA | undefined =>
    screen.captureSpans().lines[0]?.spans.find(({ text }) => text.trim() !== "")?.fg;
  const inks = (screen: { captureSpans(): CapturedFrame }): RGBA[] =>
    screen.captureSpans().lines.flatMap(({ spans }) => spans.map(({ fg }) => fg));

  // The dialog's own keys, by binding.
  const dialogKeys = (layers: ReadonlySet<KeymapLayer>): Map<string, KeymapCommand> => {
    const keys = [...layers].find(({ mode }) => mode === "modal");
    assert.ok(keys, "expected the dialog's keys");
    return new Map(
      (keys.commands ?? []).flatMap((command): [string, KeymapCommand][] =>
        typeof command.bind === "string" ? [[command.bind, command]] : [],
      ),
    );
  };

  // Mounts the TUI and renders its status indicator and app claims as the host would.
  async function mountStatus(route: Route = { type: "session", sessionID: "ses_open" }) {
    const host = await load();
    host.router.route = route;
    const input = route.type === "session" ? sessionFooter : homeFooter;
    const screen = await testRender(
      () => {
        const node = host.mountSlot("prompt.footer.status", input);
        assert.ok(node instanceof BaseRenderable);
        return node;
      },
      { width: 48, height: 1 },
    );
    host.mountSlot("app", {});
    return {
      ...host,
      screen,
      async indicator() {
        await settle();
        await screen.renderOnce();
        return screen.captureCharFrame().trim();
      },
      async dialog(size = { width: 60, height: 24 }) {
        const view = await testRender(() => {
          const node = host.mountDialog();
          assert.ok(node instanceof BaseRenderable);
          return node;
        }, size);
        await view.renderOnce();
        return view;
      },
      async [Symbol.asyncDispose]() {
        await host[Symbol.asyncDispose]();
        screen.renderer.destroy();
      },
    };
  }

  describe("Compatibility status", () => {
    test.each([
      ["home", { type: "home" }],
      ["session", { type: "session", sessionID: "ses_open" }],
    ] as const)(
      "shows the indicator on the %s route only while notices exist",
      async (_, route) => {
        await using host = await mountStatus(route);
        expect(await host.indicator()).toBe("");

        host.status.next().resolve(statusAnswer([duplicate]));
        expect(await host.indicator()).toBe(`omsago: ${duplicate.title}`);
        host.notices.next().resolve({ notices: [] });
        await settle();
        host.status.next().resolve(statusAnswer([]));
        expect(await host.indicator()).toBe("");
      },
    );

    test("names one notice in its ink and counts several in the most severe one's", async () => {
      await using host = await mountStatus();

      host.status.next().resolve(statusAnswer([drift]));
      expect(await host.indicator()).toBe(`omsago: ${drift.title}`);
      expect(firstInk(host.screen)).toEqual(host.theme.text.feedback[drift.variant].base);

      host.rpc.emit("toast", { data: duplicate });
      const both = [drift, duplicate];
      host.status.next().resolve(statusAnswer(both));
      expect(await host.indicator()).toBe(`omsago: ${both.length} notices`);
      expect(firstInk(host.screen)).toEqual(host.theme.text.feedback[duplicate.variant].base);
    });

    test("gives up its width before a footer item beside it", async () => {
      await using host = await mountStatus();
      const claim = [...host.slots].find(({ append }) => append === "prompt.footer.status");
      assert.ok(claim);
      const hints = "fixture hints";
      await using footer = await testRender(
        () =>
          element("box", {
            flexDirection: "row",
            gap: 2,
            children: [
              (() => {
                const node: unknown = Reflect.apply(claim.render, undefined, [homeFooter]);
                assert.ok(node instanceof BaseRenderable);
                return node;
              })(),
              element("text", { flexShrink: 0, children: hints }),
            ],
          }),
        { width: 30, height: 1 },
      );

      host.status.next().resolve(statusAnswer([duplicate]));
      await settle();
      await footer.renderOnce();
      const line = footer.captureCharFrame().split("\n")[0] ?? "";
      // The item beside it keeps every cell; the indicator, still drawn, is truncated.
      expect(line.trimEnd().endsWith(hints)).toBe(true);
      expect(line.slice(0, line.indexOf(hints)).trim()).not.toBe("");
      expect(line).not.toContain(`omsago: ${duplicate.title}`);
    });

    test("lists each notice's title in its ink and its message in a read-only dialog", async () => {
      await using host = await mountStatus();
      const command = paletteCommand(host.layers);
      expect(isEnabled(command)).toBe(false);
      host.status.next().resolve(statusAnswer([duplicate, drift]));
      await settle();
      expect(isEnabled(command)).toBe(true);

      await command.run();
      const view = await host.dialog();
      const frame = view.captureCharFrame();
      for (const { title, message } of [duplicate, drift]) {
        expect(frame).toContain(title);
        expect(frame).toContain(message);
      }
      expect(frame.indexOf(duplicate.title)).toBeLessThan(frame.indexOf(drift.title));
      const titleInks = view
        .captureSpans()
        .lines.flatMap(({ spans }) => spans)
        .filter(({ text }) => text.includes(duplicate.title) || text.includes(drift.title))
        .map(({ fg }) => fg);
      expect(titleInks).toEqual([
        host.theme.text.feedback[duplicate.variant].base,
        host.theme.text.feedback[drift.variant].base,
      ]);
      // A list that fits shows no scrollbar.
      expect(inks(view)).not.toContainEqual(host.theme.scrollbar.base);
      // Choosing a notice only closes the dialog, which also removes its keys.
      const keys = dialogKeys(host.layers);
      await keys.get("return")?.run();
      expect(host.dialogs).toHaveLength(0);
      expect([...host.layers].some(({ mode }) => mode === "modal")).toBe(false);
      view.renderer.destroy();

      // The indicator opens it too, and clicking a notice closes it.
      await host.screen.mockMouse.click(0, 0);
      expect(host.dialogs).toHaveLength(1);
      const clicked = await host.dialog();
      const noticeRow = clicked
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes(drift.message));
      await clicked.mockMouse.click(4, noticeRow);
      expect(host.dialogs).toHaveLength(0);
      expect(host.status.pending).toHaveLength(0);
      clicked.renderer.destroy();
    });

    test("lists the most severe notice first, and notices of one severity in the server's order", async () => {
      await using host = await mountStatus();
      const calm = notice(
        "drift.calm",
        "Fixture calm title",
        "Fixture calm message",
        ToastVariant.Info,
      );
      const later = notice(
        "drift.later",
        "Fixture later title",
        "Fixture later message",
        ToastVariant.Warning,
      );
      host.status.next().resolve(statusAnswer([calm, drift, later, duplicate]));
      await settle();
      await paletteCommand(host.layers).run();
      await using view = await host.dialog({ width: 60, height: 40 });

      const frame = view.captureCharFrame();
      const titles = [duplicate, drift, later, calm].map(({ title }) => frame.indexOf(title));
      expect(titles).not.toContain(-1);
      expect(titles).toEqual(titles.toSorted((a, b) => a - b));
    });

    test("scrolls a list taller than the terminal with its keys and the wheel, behind a scrollbar", async () => {
      await using host = await mountStatus();
      const many = [1, 2, 3, 4].map((n) =>
        notice(`drift.${n}`, `Fixture notice ${n}`, `Fixture message ${n}`, ToastVariant.Info),
      );
      const [first] = many;
      const last = many.at(-1);
      assert.ok(first && last);
      host.status.next().resolve(statusAnswer(many));
      await settle();
      await paletteCommand(host.layers).run();
      await using view = await host.dialog({ width: 60, height: 12 });
      const frame = async (): Promise<string> => {
        await view.renderOnce();
        return view.captureCharFrame();
      };
      const keys = dialogKeys(host.layers);
      const press = async (bind: string): Promise<string> => {
        await keys.get(bind)?.run();
        return frame();
      };

      const top = await frame();
      expect(top).toContain(first.title);
      expect(top).not.toContain(last.title);
      expect(inks(view)).toContainEqual(host.theme.scrollbar.base);

      const end = await press("end");
      expect(end).toContain(last.message);
      expect(end).not.toContain(first.title);
      expect(await press("home")).toContain(first.title);
      expect(await press("pagedown")).not.toContain(first.message);
      expect(await press("pageup")).toContain(first.title);
      const down = await press("down");
      expect(down).not.toContain(first.title);
      expect(down).toContain(first.message);
      expect(await press("up")).toContain(first.title);
      expect(await press("j")).not.toContain(first.title);
      expect(await press("k")).toContain(first.title);

      const messageRow = top.split("\n").findIndex((line) => line.includes(first.message));
      for (const _ of many) await view.mockMouse.scroll(4, messageRow, "down");
      expect(await frame()).not.toContain(first.title);
      expect(host.dialogs).toHaveLength(1);
    });

    test("keeps the dialog open when a drag selects message text, and a click still closes it", async () => {
      await using host = await mountStatus();
      host.status.next().resolve(statusAnswer([duplicate]));
      await settle();
      await paletteCommand(host.layers).run();
      await using view = await host.dialog();
      const lines = view.captureCharFrame().split("\n");
      const messageRow = lines.findIndex((line) => line.includes(duplicate.message));
      const column = lines[messageRow]?.indexOf(duplicate.message) ?? -1;
      assert.ok(messageRow >= 0 && column >= 0);

      await view.mockMouse.drag(column, messageRow, column + 10, messageRow);
      const selected = view.renderer.getSelection()?.getSelectedText() ?? "";
      expect(selected).not.toBe("");
      expect(duplicate.message.startsWith(selected)).toBe(true);
      expect(host.dialogs).toHaveLength(1);

      await view.mockMouse.click(column + 2, messageRow);
      expect(host.dialogs).toHaveLength(0);
    });

    test.each([
      ["status protocol", { protocol: statusProtocol + 1, notices: [{ unreadable: true }] }],
      ["omsago version", { version: "0.0.0-mismatch" }],
    ] as const)("shows the mismatch with a server of another %s", async (_, change) => {
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      await using host = await mountStatus();

      host.status.next().resolve({ ...statusAnswer([duplicate]), ...change });
      expect(await host.indicator()).not.toBe("");
      await paletteCommand(host.layers).run();
      const view = await host.dialog();
      const frame = view.captureCharFrame();
      if ("version" in change) {
        expect(frame).toContain(change.version);
        expect(frame).toContain(duplicate.message);
      } else expect(frame).not.toContain(duplicate.message);
      expect(warn).not.toHaveBeenCalled();
      view.renderer.destroy();
    });

    test("keeps an older server's toasts and sidebar, with no indicator and nothing to retry", async () => {
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      using timers = new DisposableStack();
      await using host = await mountStatus();
      noticeTimers(timers);
      const missing = {
        type: "rpc.method_not_found",
        message: "Unknown RPC method: omsago.status",
      };
      const legacy = { noticeID: "qualification", message: "Unqualified host", variant: "warning" };

      host.status.next().reject(missing);
      host.notices.next().resolve({ notices: [legacy] });
      await settle();
      host.status.next().reject(missing);
      host.rpc.emit("toast", { data: { message: "fallback model", variant: ToastVariant.Info } });

      expect(host.toasts).toEqual([
        { message: legacy.message, variant: "warning", duration: 5_000 },
        { message: "fallback model", variant: "info" },
      ]);
      expect(await host.indicator()).toBe("");
      expect(isEnabled(paletteCommand(host.layers))).toBe(false);
      expect([...host.slots].map(({ append }) => append)).toContain("sidebar.content");
      vi.advanceTimersByTime(5_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(host.status.pending).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
    });

    test.each([
      ["an unavailable RPC", { type: "rpc.unavailable" }],
      [
        "a connection loss",
        Object.assign(new Error("offline"), { name: "ClientError", reason: "Transport" }),
      ],
    ] as const)(
      "after %s a status refetch retries until the server answers, then stops",
      async (_, failure) => {
        using warn = spyOn(console, "warn").mockImplementation(() => {});
        using timers = new DisposableStack();
        await using host = await mountStatus();
        noticeTimers(timers);
        host.status.next().resolve(statusAnswer([duplicate]));
        host.notices.next().resolve({ notices: [] });
        await settle();
        host.status.next().resolve(statusAnswer([duplicate]));
        expect(await host.indicator()).toBe(`omsago: ${duplicate.title}`);

        host.rpc.emit("withdrawn", { data: { noticeID: duplicate.noticeID } });
        host.status.next().reject(failure);
        await settle();
        // The indicator keeps the last answer while one timer waits to ask again.
        expect(await host.indicator()).toBe(`omsago: ${duplicate.title}`);
        expect(vi.getTimerCount()).toBe(1);
        expect(host.status.pending).toHaveLength(0);

        vi.advanceTimersByTime(1_000);
        host.status.next().reject(failure);
        await settle();
        expect(vi.getTimerCount()).toBe(1);

        vi.advanceTimersByTime(1_000);
        host.status.next().resolve(statusAnswer([]));
        expect(await host.indicator()).toBe("");
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(60_000);
        expect(host.status.pending).toHaveLength(0);
        expect(warn).not.toHaveBeenCalled();
      },
    );

    test.each([
      ["a malformed status", { protocol: "one" }],
      ["a status whose notices fail to parse", { ...statusAnswer([]), notices: [{ noticeID: 1 }] }],
    ] as const)("keeps the subscriptions alive after %s", async (_, answer) => {
      using warn = spyOn(console, "warn").mockImplementation(() => {});
      await using host = await mountStatus();

      host.status.next().resolve(answer);
      expect(await host.indicator()).toBe("");
      expect(warn).toHaveBeenCalledTimes(1);
      host.rpc.emit("toast", { data: { message: "next", variant: ToastVariant.Info } });
      host.rpc.emit("toast", { data: drift });
      host.status.next().resolve(statusAnswer([drift]));

      expect(host.toasts).toEqual([{ message: "next", variant: "info" }, shown(drift)]);
      expect(await host.indicator()).toBe(`omsago: ${drift.title}`);
    });

    test("closes the dialog and clears the indicator on withdrawal, and toasts a notice raised again", async () => {
      using timers = new DisposableStack();
      await using host = await mountStatus();
      noticeTimers(timers);
      host.status.next().resolve(statusAnswer([duplicate]));
      host.notices.next().resolve({ notices: [duplicate] });
      await settle();
      host.status.next().resolve(statusAnswer([duplicate]));
      expect(await host.indicator()).toBe(`omsago: ${duplicate.title}`);
      await paletteCommand(host.layers).run();
      expect(host.dialogs).toHaveLength(1);

      host.rpc.emit("withdrawn", { data: { noticeID: duplicate.noticeID } });
      host.status.next().resolve(statusAnswer([]));
      expect(await host.indicator()).toBe("");
      expect(host.dialogs).toHaveLength(0);
      expect(isEnabled(paletteCommand(host.layers))).toBe(false);

      host.rpc.emit("toast", { data: duplicate });
      vi.advanceTimersByTime(noticeMs);
      expect(host.toasts).toEqual([shown(duplicate), shown(duplicate)]);
      host.status.next().resolve(statusAnswer([duplicate]));
      expect(await host.indicator()).toBe(`omsago: ${duplicate.title}`);
    });

    test("disposal removes the claims, keys, dialog and subscriptions, and a late answer does not paint", async () => {
      using timers = new DisposableStack();
      const host = await load();
      const claim = [...host.slots].find(({ append }) => append === "prompt.footer.status");
      assert.ok(claim);
      // Rendered apart from the claim, as a host that has not yet unmounted it.
      await using screen = await testRender(
        () => {
          const node: unknown = Reflect.apply(claim.render, undefined, [sessionFooter]);
          assert.ok(node instanceof BaseRenderable);
          return node;
        },
        { width: 48, height: 1 },
      );
      host.mountSlot("app", {});
      noticeTimers(timers);
      host.status.next().resolve(statusAnswer([duplicate]));
      await settle();
      await paletteCommand(host.layers).run();
      host.rpc.emit("withdrawn", { data: { noticeID: drift.noticeID } });
      const late = host.status.next();

      await host[Symbol.asyncDispose]();
      expect(late.signal.aborted).toBe(true);
      expect(host.slots.size).toBe(0);
      expect(host.layers.size).toBe(0);
      expect(host.dialogs).toHaveLength(0);
      expect(host.rpc.listenerCount("toast")).toBe(0);
      expect(host.rpc.listenerCount("withdrawn")).toBe(0);
      late.resolve(statusAnswer([duplicate, drift]));
      await settle();
      await screen.renderOnce();
      expect(screen.captureCharFrame()).toContain(duplicate.title);
      expect(screen.captureCharFrame()).not.toContain(`${[duplicate, drift].length} notices`);
      expect(vi.getTimerCount()).toBe(0);
      expect(host.status.pending).toHaveLength(0);
    });
  });
}
