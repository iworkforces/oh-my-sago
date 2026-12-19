import { Plugin } from "@opencode/plugin/tui";
import type { ClientError } from "@opencode/client";
import { createEffect, createMemo, createSignal, on } from "solid-js";
import {
  type Inspection,
  type InspectorState,
  type StatusNotice,
  inspectionOf,
  legacyInspectionOf,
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

type InspectOptions = {
  readonly signal: AbortSignal;
  readonly location?: { readonly directory: string };
};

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
    // so one bad toast must not keep the next from showing. A fetched notice is skipped when it
    // was withdrawn after its fetch began, for the answer predates that withdrawal.
    const deliver = (data: unknown, withdrawn?: ReadonlySet<string>): void => {
      try {
        const notice = sessionToast.parse(data);
        const { noticeID, sessionID } = notice;
        if (sessionID !== undefined && !open(sessionID)) return;
        if (noticeID === undefined) {
          show(notice);
          return;
        }
        if (withdrawn?.has(noticeID) === true || shown.has(noticeID) || queued.has(noticeID))
          return;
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
    // What the open dialog shows, and the request that fills it in. Each opening starts afresh and
    // abandons the request of the opening before it, as navigating, closing and unmounting do.
    const [inspector, setInspector] = createSignal<InspectorState>({ outcome: "reading" });
    let inspecting: AbortController | undefined;
    const abandonInspection = (): void => {
      inspecting?.abort();
      inspecting = undefined;
    };
    const openDialog = (): void => {
      const opened = {};
      abandonInspection();
      const request = new AbortController();
      inspecting = request;
      setInspector({ outcome: "reading" });
      context.ui.dialog.show(
        () => statusDialog(context, inspector, closeDialog),
        () => {
          request.abort();
          if (inspecting === request) inspecting = undefined;
          if (dialog === opened) dialog = undefined;
        },
      );
      dialog = opened;
      void inspect(request);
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
    // The notices fetches in flight, each with the IDs withdrawn since it began.
    const fetches = new Set<Set<string>>();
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
        setActive(statusNotices(answer, ownVersion));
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
          return;
        }
        console.warn("omsago: Could not read the compatibility status", { error });
      } finally {
        if (statusRequest === request) statusRequest = undefined;
      }
    };
    // The open session's location holds that session's setup, and a session the host has not
    // loaded has no location to ask for yet. Without a session, the client's default location answers.
    const openLocation = (): { readonly directory: string } | "unloaded" | undefined => {
      const route = context.ui.router.current();
      if (route.type !== "session") return undefined;
      const directory = context.data.session.get(route.sessionID)?.location.directory;
      return directory === undefined ? "unloaded" : { directory };
    };
    // An older server has no inspector, but its status holds everything except the setup phase.
    const readInspection = async (options: InspectOptions): Promise<Inspection> => {
      try {
        return inspectionOf(await rpc.inspect({}, options), ownVersion);
      } catch (error) {
        if (rpcErrorType(error) !== RpcErrorKind.MethodNotFound || options.signal.aborted)
          throw error;
      }
      return legacyInspectionOf(await rpc.status({}, options), ownVersion);
    };
    // Asked once per opening. Nothing polls it or asks again: the dialog shows what the server said
    // when it opened, and a failure ends in a line that says so.
    const inspect = async (request: AbortController): Promise<void> => {
      try {
        const location = openLocation();
        if (location === "unloaded") {
          setInspector({ outcome: "unloaded" });
          return;
        }
        const inspection = await readInspection({
          signal: request.signal,
          ...(location === undefined ? {} : { location }),
        });
        if (request.signal.aborted) return;
        setInspector({ outcome: "answered", inspection });
      } catch (error) {
        if (request.signal.aborted) return;
        const type = rpcErrorType(error);
        if (type === RpcErrorKind.Unavailable || isTransportError(error)) {
          setInspector({ outcome: "unavailable" });
        } else if (type === RpcErrorKind.MethodNotFound) {
          // The older server has no status either.
          setInspector({ outcome: "unsupported" });
        } else {
          console.warn("omsago: Could not read the compatibility inspection", { error });
          setInspector({ outcome: "malformed" });
        }
      } finally {
        if (inspecting === request) inspecting = undefined;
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
          for (const withdrawn of fetches) withdrawn.add(withdrawal.data.noticeID);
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
                title: "Inspect omsago compatibility",
                group: "omsago",
                palette: true,
                run: openDialog,
              },
            ],
          }));
          // An answer belongs to the route it was asked on. The host changes its route in place, so
          // this reads it as text, in the claim's own reactive scope.
          const route = createMemo(() => {
            const current = context.ui.router.current();
            if (current.type === "session") return `session ${current.sessionID}`;
            return current.type === "plugin" ? `plugin ${current.id}` : current.type;
          });
          createEffect(
            on(
              route,
              () => {
                abandonInspection();
                closeDialog();
              },
              { defer: true },
            ),
          );
          return null;
        },
      }),
    );
    stack.defer(closeDialog);
    stack.defer(abandonInspection);
    void refreshStatus();
    // The server keeps the notices raised before this TUI subscribed. Fetching only once subscribed
    // means a notice raised in between arrives live, and its fetched copy is dropped.
    const fetchNotices = async (): Promise<void> => {
      const withdrawn = new Set<string>();
      fetches.add(withdrawn);
      try {
        const { notices } = await rpc.notices({}, { signal: fetching.signal });
        if (fetching.signal.aborted) return;
        owed.notices = false;
        for (const notice of notices) deliver(notice, withdrawn);
        void refreshStatus();
      } catch (error) {
        // Unmounting drops the answer.
        if (fetching.signal.aborted) return;
        const type = rpcErrorType(error);
        owed.notices = type === RpcErrorKind.Unavailable || isTransportError(error);
        askAgain();
        if (owed.notices || type === RpcErrorKind.MethodNotFound) return;
        console.warn("omsago: Could not fetch the compatibility notices", { error });
      } finally {
        fetches.delete(withdrawn);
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
