import { Plugin } from "@opencode/plugin/tui";
import type { ClientError } from "@opencode/client";
import { RpcErrorKind, SessionEventType, ToastVariant } from "./enums.js";
import { pluginID } from "./plugin-id.js";
import { subagentSidebar, subagentSidebarSlot } from "./subagent-sidebar.js";
import { type Toast, sessionToast, toastEvent, toastRpc } from "./toast.js";

// The notice IDs each TUI has shown, by its renderer, which outlives a plugin reload in that TUI.
// A reload imports this module again, so the registry belongs to the process.
const shownKey = Symbol.for("omsago.tui.shown-notices.v1");
const noticeDurationMs = 5_000;
const noticeRetryMs = 1_000;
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
    // A registration that throws unwinds the listeners before it, and the host sees the error.
    using stack = new DisposableStack();
    stack.defer(() => {
      clearTimeout(advancing);
      queued.clear();
    });
    stack.defer(context.data.on(SessionEventType.Created, toast));
    stack.defer(context.data.on(SessionEventType.ExecutionSucceeded, toast));
    const rpc = context.client.rpc(toastRpc);
    stack.defer(
      rpc.events.on(toastEvent, (event) => {
        deliver(event.data);
      }),
    );
    stack.defer(
      context.ui.slot({
        append: subagentSidebarSlot,
        render: (input) => subagentSidebar(context, input),
      }),
    );
    // The server keeps the notices raised before this TUI subscribed. Fetching only once subscribed
    // means a notice raised in between arrives live, and its fetched copy is dropped.
    const fetching = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    stack.defer(() => {
      fetching.abort();
      clearTimeout(retry);
    });
    const fetchNotices = async (): Promise<void> => {
      try {
        const { notices } = await rpc.notices({}, { signal: fetching.signal });
        if (fetching.signal.aborted) return;
        for (const notice of notices) deliver(notice);
      } catch (error) {
        // Unmounting drops the answer.
        const type = rpcErrorType(error);
        if (fetching.signal.aborted || type === RpcErrorKind.MethodNotFound) return;
        if (type === RpcErrorKind.Unavailable || isTransportError(error)) {
          retry = setTimeout(() => {
            void fetchNotices();
          }, noticeRetryMs);
          return;
        }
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
