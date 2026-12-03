import { Plugin } from "@opencode/plugin/tui";
import type { ClientError } from "@opencode/client";
import { createSignal } from "solid-js";
import {
  type StatusNotice,
  statusDialog,
  statusIndicator,
  statusIndicatorSlot,
  statusNotices,
} from "./compatibility-status.js";
import { RpcErrorKind, SessionEventType, ToastVariant } from "./enums.js";
import { pluginID } from "./plugin-id.js";
import { omsagoVersion } from "./qualification.js";
import { subagentSidebar, subagentSidebarSlot } from "./subagent-sidebar.js";
import { type Toast, sessionToast, toastEvent, toastRpc, withdrawnEvent } from "./toast.js";

// The notice IDs each TUI has shown, by its renderer, which outlives a plugin reload in that TUI.
// A reload imports this module again, so the registry belongs to the process.
const shownKey = Symbol.for("omsago.tui.shown-notices.v1");
const noticeDurationMs = 5_000;
const noticeRetryMs = 1_000;
const statusCommand = "omsago.compatibility.status";
const clientErrorName = "ClientError" satisfies ClientError["name"];
const transportErrorReason = "Transport" satisfies ClientError["reason"];

function shownNotices(renderer: object): Set<string> {
  const shared: typeof globalThis & { [shownKey]?: WeakMap<object, Set<string>> } = globalThis;
  const byRenderer = (shared[shownKey] ??= new WeakMap());
  let shown = byRenderer.get(renderer);
  if (shown === undefined) {
    shown = new Set();
    byRenderer.set(renderer, shown);
  }
  return shown;
}

// An older server has no notices method, so it keeps no notices.
const rpcErrorType = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "type" in error ? error.type : undefined;

const isTransportError = (error: unknown): boolean =>
  error instanceof Error &&
  error.name === clientErrorName &&
  "reason" in error &&
  error.reason === transportErrorReason;

// A live toast with a notice ID means the server's notices changed.
const carriesNotice = (data: unknown): boolean =>
  typeof data === "object" &&
  data !== null &&
  "noticeID" in data &&
  typeof data.noticeID === "string";

const plugin: Plugin.Definition = Plugin.define({
  id: pluginID,
  setup(context) {
    // A toast that names a session belongs to that session's family, so it shows only while that family is open.
    const open = (sessionID: string): boolean => {
      const route = context.ui.router.current();
      return (
        route.type === "session" &&
        context.data.session.root(route.sessionID) === context.data.session.root(sessionID)
      );
    };
    const toast = (event: { readonly data: { readonly sessionID: string } }): void => {
      if (!open(event.data.sessionID)) return;
      context.ui.toast.show({
        message: "Sago is now on Steroids, oMoMoMoMo...",
        variant: ToastVariant.Success,
        duration: 5000,
        sessionID: event.data.sessionID,
      });
    };
    // A notice shows once in this TUI, whether it arrives live, fetched, or both, and across reloads.
    const shown = shownNotices(context.renderer);
    const show = ({ title, message, variant, duration, sessionID }: Toast): void => {
      context.ui.toast.show({
        ...(title === undefined ? {} : { title }),
        message,
        variant,
        ...(duration === undefined ? {} : { duration }),
        ...(sessionID === undefined ? {} : { sessionID }),
      });
    };
    // OpenCode normally replaces the current toast on each call. Pace retained notices so
    // a batch gives each one its own time on screen, without delaying ordinary session toasts.
    const queued = new Map<string, Toast>();
    let advancing: ReturnType<typeof setTimeout> | undefined;
    const showNextNotice = (): void => {
      advancing = undefined;
      for (const [id, notice] of queued) {
        queued.delete(id);
        if (shown.has(id)) continue;
        const duration = notice.duration ?? noticeDurationMs;
        try {
          show({ ...notice, duration });
        } catch (error) {
          console.warn("omsago: Could not show a toast", { error });
          continue;
        }
        shown.add(id);
        advancing = setTimeout(showNextNotice, duration);
        return;
      }
    };
    // The client hands payloads over unchecked, and a handler that throws ends the subscription,
    // so one bad toast must not keep the next from showing.
    const deliver = (data: unknown): void => {
      try {
        const notice = sessionToast.parse(data);
        const { noticeID, sessionID } = notice;
        if (sessionID !== undefined && !open(sessionID)) return;
        if (noticeID === undefined) {
          show(notice);
          return;
        }
        if (shown.has(noticeID) || queued.has(noticeID)) return;
        queued.set(noticeID, notice);
        if (advancing === undefined) showNextNotice();
      } catch (error) {
        console.warn("omsago: Could not show a toast", { error });
      }
    };
    // The active notices, and a mismatch, from the latest status answer. Empty for an older server.
    const [active, setActive] = createSignal<readonly StatusNotice[]>([]);
    const ownVersion = omsagoVersion();
    // The dialog this TUI opened, until the host closes or replaces it.
    let dialog: object | undefined;
    const closeDialog = (): void => {
      if (dialog !== undefined) context.ui.dialog.clear();
    };
    const openDialog = (): void => {
      const opened = {};
      context.ui.dialog.show(
        () => statusDialog(context, active, closeDialog),
        () => {
          if (dialog === opened) dialog = undefined;
        },
      );
      dialog = opened;
    };
    // A registration that throws unwinds the listeners before it, and the host sees the error.
    using stack = new DisposableStack();
    stack.defer(() => {
      clearTimeout(advancing);
      queued.clear();
    });
    stack.defer(context.data.on(SessionEventType.Created, toast));
    stack.defer(context.data.on(SessionEventType.ExecutionSucceeded, toast));
    const rpc = context.client.rpc(toastRpc);
    // Aborted on unmount, which drops every answer still to come.
    const fetching = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    let statusRequest: AbortController | undefined;
    stack.defer(() => {
      fetching.abort();
      statusRequest?.abort();
      clearTimeout(retry);
    });
    // What a server that wasn't ready, or a dropped connection, left unanswered. One timer asks
    // again until the server answers; a notices answer asks for the status as well.
    const owed = { notices: false, status: false };
    const askAgain = (): void => {
      if (!owed.notices && !owed.status) {
        clearTimeout(retry);
        retry = undefined;
        return;
      }
      if (retry !== undefined || fetching.signal.aborted) return;
      retry = setTimeout(() => {
        retry = undefined;
        void (owed.notices ? fetchNotices() : refreshStatus());
      }, noticeRetryMs);
    };
    // Each live notice or withdrawal asks again, and the latest request wins.
    const refreshStatus = async (): Promise<void> => {
      statusRequest?.abort();
      if (fetching.signal.aborted) return;
      const request = new AbortController();
      statusRequest = request;
      try {
        const answer: unknown = await rpc.status({}, { signal: request.signal });
        if (request.signal.aborted) return;
        owed.status = false;
        askAgain();
        const next = statusNotices(answer, ownVersion);
        setActive(next);
        if (next.length === 0) closeDialog();
      } catch (error) {
        const type = rpcErrorType(error);
        if (request.signal.aborted) return;
        const unanswered = type === RpcErrorKind.Unavailable || isTransportError(error);
        owed.status = unanswered;
        askAgain();
        if (unanswered) return;
        // An older server reports no status, so this TUI shows its toasts as it always did.
        if (type === RpcErrorKind.MethodNotFound) {
          setActive([]);
          closeDialog();
          return;
        }
        console.warn("omsago: Could not read the compatibility status", { error });
      } finally {
        if (statusRequest === request) statusRequest = undefined;
      }
    };
    stack.defer(
      rpc.events.on(toastEvent, (event) => {
        deliver(event.data);
        if (carriesNotice(event.data)) void refreshStatus();
      }),
    );
    stack.defer(
      rpc.events.on(withdrawnEvent, (event) => {
        // A notice raised again after its withdrawal shows again, and one still queued never does.
        const withdrawal = toastRpc.events[withdrawnEvent].schema.safeParse(event.data);
        if (withdrawal.success) {
          shown.delete(withdrawal.data.noticeID);
          queued.delete(withdrawal.data.noticeID);
        }
        void refreshStatus();
      }),
    );
    stack.defer(
      context.ui.slot({
        append: subagentSidebarSlot,
        render: (input) => subagentSidebar(context, input),
      }),
    );
    stack.defer(
      context.ui.slot({
        append: statusIndicatorSlot,
        render: () => statusIndicator(context, active, openDialog),
      }),
    );
    // A keymap layer needs the host's render owner, so the command lives as long as this claim.
    // The palette lists only commands reachable from its own modal mode.
    stack.defer(
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global",
            commands: [
              {
                id: statusCommand,
                title: "Show omsago compatibility notices",
                group: "omsago",
                palette: true,
                enabled: () => active().length > 0,
                run: openDialog,
              },
            ],
          }));
          return null;
        },
      }),
    );
    stack.defer(closeDialog);
    void refreshStatus();
    // The server keeps the notices raised before this TUI subscribed. Fetching only once subscribed
    // means a notice raised in between arrives live, and its fetched copy is dropped.
    const fetchNotices = async (): Promise<void> => {
      try {
        const { notices } = await rpc.notices({}, { signal: fetching.signal });
        if (fetching.signal.aborted) return;
        owed.notices = false;
        for (const notice of notices) deliver(notice);
        void refreshStatus();
      } catch (error) {
        // Unmounting drops the answer.
        if (fetching.signal.aborted) return;
        const type = rpcErrorType(error);
        owed.notices = type === RpcErrorKind.Unavailable || isTransportError(error);
        askAgain();
        if (owed.notices || type === RpcErrorKind.MethodNotFound) return;
        console.warn("omsago: Could not fetch the compatibility notices", { error });
      }
    };
    void fetchNotices();
    const owned = stack.move();
    return () => {
      owned.dispose();
    };
  },
});

export default plugin;
