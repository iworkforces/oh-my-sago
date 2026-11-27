import type { ClientError } from "@opencode/client";
import type { Rpc } from "@opencode/plugin";
import type { Plugin } from "@opencode/plugin/tui";
import type { SlotMap } from "@opencode/plugin/tui/context";
import type { BaseRenderable } from "@opentui/core";
import { createElement, type JSX, spread } from "@opentui/solid";
import { type Accessor, createEffect, createSignal, Index, on, onCleanup } from "solid-js";
import { BackgroundWorkKind, DefaultModelVariant, RpcErrorKind, SubagentStatus } from "./enums.js";
import { type Subagent, subagentWatchMs, subagentsRpc } from "./subagents.js";

type Theme = Plugin.Context["theme"];

export const subagentSidebarSlot = "sidebar.content";

/** How long to wait between list polls or before retrying after a failure. */
const refreshMs = 1000;

/**
 * How long a watch may run. The server answers within its own bound, so a request still open a
 * little past it will not be answered, and is asked again.
 */
const watchDeadlineMs = subagentWatchMs + 5000;

// Running shares the native Todo's in-progress ink; a retry is a failing provider call.
const statuses: {
  readonly [Status in SubagentStatus]: {
    readonly label: string;
    readonly ink: (theme: Theme) => Theme["text"]["base"];
  };
} = {
  [SubagentStatus.Running]: { label: "Running", ink: (theme) => theme.text.feedback.warning.base },
  [SubagentStatus.Retrying]: { label: "Retrying", ink: (theme) => theme.text.feedback.error.base },
  [SubagentStatus.Waiting]: { label: "Waiting", ink: (theme) => theme.text.muted },
};
// Every status takes the longest label's cells, so the titles line up.
const statusWidth = Math.max(...Object.values(statuses).map(({ label }) => label.length));

const clientErrorName = "ClientError" satisfies ClientError["name"];
const transportErrorReason = "Transport" satisfies ClientError["reason"];

/**
 * Failures that pass on their own: the server has not registered the RPC yet or is reloading it,
 * runs an omsago without the method, or dropped the connection the client reconnects.
 */
const hasRpcType = (error: unknown, type: Rpc.SystemError["type"]): boolean =>
  typeof error === "object" && error !== null && "type" in error && error.type === type;

const isExpected = (error: unknown): boolean =>
  (error instanceof Error &&
    error.name === clientErrorName &&
    "reason" in error &&
    error.reason === transportErrorReason) ||
  hasRpcType(error, RpcErrorKind.Unavailable) ||
  hasRpcType(error, RpcErrorKind.MethodNotFound);

// Titles are user or model text: a line break or control character would break the one-line row.
const plain = (title: string): string => title.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();

// The deadline is an epoch millisecond, shown as the local wall-clock time it names rather than a
// countdown, so the row stays correct without a timer.
const retryDetail = ({ attempt, next }: NonNullable<Subagent["retry"]>): string => {
  const at = new Date(next);
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  return `Attempt ${attempt} at ${time}`;
};

const workLabels: { readonly [Kind in BackgroundWorkKind]: string } = {
  [BackgroundWorkKind.Shell]: "shell",
  [BackgroundWorkKind.CodeMode]: "Code Mode",
  [BackgroundWorkKind.Subagent]: "subagent",
  [BackgroundWorkKind.Image]: "image generation",
  [BackgroundWorkKind.Video]: "video generation",
};

// An older server sends neither detail, and its rows keep the bare status.
const details: { readonly [Status in SubagentStatus]: (row: Subagent) => string | undefined } = {
  [SubagentStatus.Running]: () => undefined,
  [SubagentStatus.Retrying]: ({ retry }) => (retry === undefined ? undefined : retryDetail(retry)),
  [SubagentStatus.Waiting]: ({ work }) =>
    work === undefined || work.length === 0
      ? undefined
      : `For ${work.map((kind) => workLabels[kind]).join(", ")}`,
};

const sameRows = (a: readonly Subagent[], b: readonly Subagent[]): boolean =>
  a.length === b.length &&
  a.every((row, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      row.id === other.id &&
      row.title === other.title &&
      row.status === other.status &&
      row.retry?.attempt === other.retry?.attempt &&
      row.retry?.next === other.retry?.next &&
      row.work?.join() === other.work?.join() &&
      row.model?.providerID === other.model?.providerID &&
      row.model?.id === other.model?.id &&
      row.model?.variant === other.model?.variant
    );
  });

function element<Tag extends string & keyof JSX.IntrinsicElements>(
  tag: Tag,
  props: JSX.IntrinsicElements[Tag],
): BaseRenderable {
  const node = createElement(tag);
  spread(node, props);
  return node;
}

function subagentRow(theme: Theme, row: Accessor<Subagent>): BaseRenderable {
  return element("box", {
    minWidth: 0,
    children: [
      element("box", {
        flexDirection: "row",
        gap: 1,
        minWidth: 0,
        children: [
          element("text", {
            width: statusWidth,
            flexShrink: 0,
            wrapMode: "none",
            get fg() {
              return statuses[row().status].ink(theme);
            },
            get children() {
              return statuses[row().status].label;
            },
          }),
          element("text", {
            flexGrow: 1,
            flexShrink: 1,
            minWidth: 0,
            wrapMode: "none",
            truncate: true,
            get fg() {
              return theme.text.base;
            },
            get children() {
              return plain(row().title) || "Subagent";
            },
          }),
        ],
      }),
      // The detail explains the status, so it takes the status ink, not the model's.
      element("text", {
        minWidth: 0,
        wrapMode: "word",
        get visible() {
          return details[row().status](row()) !== undefined;
        },
        get fg() {
          return statuses[row().status].ink(theme);
        },
        get children() {
          return details[row().status](row()) ?? "";
        },
      }),
      element("text", {
        minWidth: 0,
        wrapMode: "char",
        get fg() {
          return theme.text.muted;
        },
        get children() {
          const model = row().model;
          return model === undefined
            ? "Model pending"
            : plain(`${model.providerID}/${model.id} · ${model.variant ?? DefaultModelVariant}`);
        },
      }),
    ],
  });
}

/**
 * The routed session's active subagents, a section of the native sidebar shown only while one is.
 * It takes a snapshot, then waits for changes. A watch that outlasts `deadlineMs` or runs on a
 * replaced client is abandoned and asked again at once, with no warning. A session change or
 * unmount aborts the request in flight and drops its answer.
 */
export function subagentSidebar(
  context: Plugin.Context,
  slot: SlotMap[typeof subagentSidebarSlot],
  deadlineMs: number = watchDeadlineMs,
): BaseRenderable {
  const theme = context.theme;
  const [rows, setRows] = createSignal<readonly Subagent[]>([], { equals: sameRows });
  createEffect(
    on(
      () => slot.sessionID,
      (sessionID) => {
        const controller = new AbortController();
        const { signal } = controller;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let client: Plugin.Context["client"] | undefined;
        let cursor: string | undefined;
        let listOnly = false;
        // The request in flight. Abandoning it hands the watch to a new run, which the old one yields to.
        let request: AbortController | undefined;
        // One warning per failure streak, so a broken server does not log every second.
        let warned = false;
        onCleanup(() => {
          controller.abort();
          clearTimeout(timer);
        });
        setRows([]);
        // A reply that will not come, or one from a replaced client, is not a failure: ask again.
        const abandon = (attempt: AbortController | undefined): void => {
          if (attempt === undefined || attempt !== request || attempt.signal.aborted) return;
          attempt.abort();
          cursor = undefined;
          void refresh();
        };
        const refresh = async (): Promise<void> => {
          while (!signal.aborted) {
            const attempt = new AbortController();
            request = attempt;
            const stop = AbortSignal.any([signal, attempt.signal]);
            try {
              const current = context.client;
              if (client !== current) {
                client = current;
                cursor = undefined;
                listOnly = false;
              }
              const subagents = current.rpc(subagentsRpc);
              if (listOnly) {
                const next = await subagents.list({ sessionID }, { signal: stop });
                if (stop.aborted) return;
                setRows(next);
                warned = false;
                break;
              }
              const deadline = setTimeout(() => {
                abandon(attempt);
              }, deadlineMs);
              stop.addEventListener(
                "abort",
                () => {
                  clearTimeout(deadline);
                },
                { once: true },
              );
              const next = await subagents.watch(
                cursor === undefined ? { sessionID } : { sessionID, cursor },
                { signal: stop },
              );
              if (stop.aborted) return;
              cursor = next.cursor;
              setRows(next.rows);
              warned = false;
            } catch (error) {
              if (stop.aborted) return;
              if (!listOnly && hasRpcType(error, RpcErrorKind.MethodNotFound)) {
                listOnly = true;
                continue;
              }
              // A failed request does not mean the subagents stopped. Retry with a fresh snapshot.
              cursor = undefined;
              listOnly = false;
              if (!warned && !isExpected(error)) {
                warned = true;
                console.warn("omsago: Could not refresh the session's subagents", {
                  sessionID,
                  error,
                });
              }
              break;
            } finally {
              // Release the request's listeners and its deadline, whichever way it ended.
              attempt.abort();
              if (request === attempt) request = undefined;
            }
          }
          if (signal.aborted) return;
          timer = setTimeout(() => {
            void refresh();
          }, refreshMs);
        };
        // A replaced client reaches another server, so a request on the old one is stale.
        createEffect(
          on(
            () => context.client,
            () => {
              abandon(request);
            },
            { defer: true },
          ),
        );
        void refresh();
      },
    ),
  );
  return element("box", {
    get visible() {
      return rows().length > 0;
    },
    children: [
      element("text", {
        get fg() {
          return theme.text.base;
        },
        children: element("b", { children: "Subagents" }),
      }),
      Index({
        get each() {
          return rows();
        },
        children: (row) => subagentRow(theme, row),
      }),
    ],
  });
}
