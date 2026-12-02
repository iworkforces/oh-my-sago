import type { Plugin } from "@opencode/plugin/tui";
import type { BaseRenderable, ScrollBoxRenderable } from "@opentui/core";
import { useRenderer, useTerminalDimensions } from "@opentui/solid";
import { type Accessor, Index } from "solid-js";
import { z } from "zod";
import { ToastVariant } from "./enums.js";
import { element } from "./subagent-sidebar.js";
import { type NoticeKind, compatibilityStatus, statusProtocol } from "./toast.js";

/** The prompt's status row, which the home route and every open session show. */
export const statusIndicatorSlot = "prompt.footer.status";

/** This TUI's own notice when the server runs another omsago or status protocol. */
export const mismatchNoticeID = "omsago.tui.mismatch";

/** A notice the indicator summarizes and the dialog lists. */
export type StatusNotice = {
  readonly noticeID: string;
  readonly kind: NoticeKind | "mismatch";
  readonly title: string;
  readonly variant: ToastVariant;
  readonly message: string;
};

// Another protocol may change the rest of the answer, so only these two are read before it is known.
const statusHeader = z.looseObject({ protocol: z.number(), version: z.string() });

/**
 * The notices a `status` answer reports, after this TUI's mismatch notice when the server runs
 * another omsago version or status protocol. An answer in another protocol reports only the
 * mismatch, as does one from another version whose notices this build cannot read. Throws when
 * the answer is malformed.
 */
export function statusNotices(answer: unknown, version: string): readonly StatusNotice[] {
  const server = statusHeader.parse(answer);
  const mismatch: StatusNotice[] =
    server.protocol === statusProtocol && server.version === version
      ? []
      : [
          {
            noticeID: mismatchNoticeID,
            kind: "mismatch",
            title: "TUI and server differ",
            variant: ToastVariant.Warning,
            message: `This TUI runs omsago ${version} with status protocol ${statusProtocol}, but the server runs omsago ${server.version} with status protocol ${server.protocol}. Restart OpenCode so both load the same omsago.`,
          },
        ];
  if (server.protocol !== statusProtocol) return mismatch;
  const status = compatibilityStatus.safeParse(answer);
  if (status.success) return [...mismatch, ...status.data.notices];
  if (mismatch.length > 0) return mismatch;
  throw status.error;
}

const severity: Readonly<Record<ToastVariant, number>> = {
  [ToastVariant.Success]: 0,
  [ToastVariant.Info]: 1,
  [ToastVariant.Warning]: 2,
  [ToastVariant.Error]: 3,
};

const mostSevere = (notices: readonly StatusNotice[]): ToastVariant =>
  notices.reduce<ToastVariant>(
    (worst, { variant }) => (severity[variant] > severity[worst] ? variant : worst),
    ToastVariant.Success,
  );

/**
 * One line naming the only notice, or counting several, in the most severe notice's ink. Hidden
 * while there is none. Clicking it calls `open`. It gives up width before the host's footer hints
 * do, and truncates.
 */
export function statusIndicator(
  context: Plugin.Context,
  notices: Accessor<readonly StatusNotice[]>,
  open: () => void,
): BaseRenderable {
  return element("text", {
    flexShrink: 1,
    minWidth: 0,
    wrapMode: "none",
    truncate: true,
    onMouseUp: open,
    get visible() {
      return notices().length > 0;
    },
    get fg() {
      return context.theme.text.feedback[mostSevere(notices())].base;
    },
    get children() {
      const all = notices();
      const [only] = all;
      return `omsago: ${all.length === 1 && only !== undefined ? only.title : `${all.length} notices`}`;
    },
  });
}

// The host opens a dialog a quarter of the way down, padded by a row. This dialog then spends a
// row on its header, one on the gap under it and one on its bottom padding, and leaves one free.
const noticeListRows = (height: number): number => Math.max(3, height - Math.ceil(height / 4) - 5);

function noticeRow(
  context: Plugin.Context,
  notice: Accessor<StatusNotice>,
  choose: () => void,
): BaseRenderable {
  return element("box", {
    onMouseUp: choose,
    children: [
      element("text", {
        get fg() {
          return context.theme.surface("dialog").text.feedback[notice().variant].base;
        },
        get children() {
          return element("b", {
            get children() {
              return notice().title;
            },
          });
        },
      }),
      element("text", {
        wrapMode: "word",
        get fg() {
          return context.theme.surface("dialog").text.base;
        },
        get children() {
          return notice().message;
        },
      }),
    ],
  });
}

/**
 * The host dialog's content: each notice's title and full message, most severe first, in a list
 * that scrolls once it runs past the terminal. It is read-only, so clicking a notice or pressing return calls `close`,
 * as the host's escape does. Releasing a drag that selected text keeps it open for copying.
 */
export function statusDialog(
  context: Plugin.Context,
  notices: Accessor<readonly StatusNotice[]>,
  close: () => void,
): BaseRenderable {
  const renderer = useRenderer();
  const terminal = useTerminalDimensions();
  const rows = (): number => noticeListRows(terminal().height);
  let list: ScrollBoxRenderable | undefined;
  const scrollBy = (delta: number): void => {
    list?.scrollBy(delta);
  };
  const scrollTo = (position: number): void => {
    list?.scrollTo(position);
  };
  const choose = (): void => {
    if ((renderer.getSelection()?.getSelectedText() ?? "") !== "") return;
    close();
  };
  context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Close", group: "Dialog", run: close },
      ...["up", "k"].map((bind) => ({
        bind,
        title: "Scroll up",
        group: "Dialog",
        run: () => {
          scrollBy(-1);
        },
      })),
      ...["down", "j"].map((bind) => ({
        bind,
        title: "Scroll down",
        group: "Dialog",
        run: () => {
          scrollBy(1);
        },
      })),
      {
        bind: "pageup",
        title: "Previous page",
        group: "Dialog",
        run: () => {
          scrollBy(-rows());
        },
      },
      {
        bind: "pagedown",
        title: "Next page",
        group: "Dialog",
        run: () => {
          scrollBy(rows());
        },
      },
      {
        bind: "home",
        title: "Scroll to top",
        group: "Dialog",
        run: () => {
          scrollTo(0);
        },
      },
      {
        bind: "end",
        title: "Scroll to bottom",
        group: "Dialog",
        run: () => {
          scrollTo(Number.POSITIVE_INFINITY);
        },
      },
    ],
  }));
  return element("box", {
    paddingLeft: 2,
    paddingRight: 2,
    paddingBottom: 1,
    gap: 1,
    children: [
      element("box", {
        flexDirection: "row",
        justifyContent: "space-between",
        gap: 2,
        children: [
          element("text", {
            get fg() {
              return context.theme.surface("dialog").text.base;
            },
            children: element("b", { children: "omsago compatibility" }),
          }),
          element("text", {
            onMouseUp: close,
            get fg() {
              return context.theme.surface("dialog").text.muted;
            },
            children: "esc",
          }),
        ],
      }),
      // The scrollbar shows while the notices run past the list's height.
      element("scrollbox", {
        ref: (node: ScrollBoxRenderable) => {
          list = node;
        },
        get maxHeight() {
          return rows();
        },
        get verticalScrollbarOptions() {
          const dialog = context.theme.surface("dialog");
          return {
            trackOptions: {
              foregroundColor: dialog.scrollbar.base,
              backgroundColor: dialog.background.base,
            },
          };
        },
        children: element("box", {
          gap: 1,
          children: Index({
            // The first screen holds the notice the indicator's ink names. The sort is stable, so
            // notices of one severity keep the server's order.
            get each() {
              return notices().toSorted((a, b) => severity[b.variant] - severity[a.variant]);
            },
            children: (notice) => noticeRow(context, notice, choose),
          }),
        }),
      }),
    ],
  });
}
