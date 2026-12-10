import type { Plugin } from "@opencode/plugin/tui";
import type { BaseRenderable, ScrollBoxRenderable } from "@opentui/core";
import { useRenderer, useTerminalDimensions } from "@opentui/solid";
import { type Accessor, Index } from "solid-js";
import { z } from "zod";
import { ToastVariant } from "./enums.js";
import { element } from "./subagent-sidebar.js";
import {
  type CompatibilityStatus,
  type NoticeKind,
  type SetupPhase,
  compatibilityInspection,
  compatibilityStatus,
  inspectionProtocol,
  statusProtocol,
} from "./toast.js";

/** The prompt's status row, which the home route and every open session show. */
export const statusIndicatorSlot = "prompt.footer.status";

/** This TUI's own notice when the server runs another omsago or answer protocol. */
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
const answerHeader = z.looseObject({ protocol: z.number(), version: z.string() });

// The answers this TUI reads, each with the protocol that versions its shape.
const statusAnswer = { name: "status", protocol: statusProtocol } as const;
const inspectionAnswer = { name: "inspection", protocol: inspectionProtocol } as const;

/**
 * Reads an answer's header loosely, and its body only in the same protocol. The mismatch is this
 * TUI's own notice when the server runs another omsago version or protocol. The body is missing
 * for another protocol, and for another version whose body this build cannot read. Throws when the
 * answer is malformed.
 */
function readAnswer<Schema extends z.ZodType>(
  answer: unknown,
  version: string,
  { name, protocol }: typeof statusAnswer | typeof inspectionAnswer,
  schema: Schema,
): { readonly mismatch: readonly StatusNotice[]; readonly body: z.infer<Schema> | undefined } {
  const server = answerHeader.parse(answer);
  const mismatch: StatusNotice[] =
    server.protocol === protocol && server.version === version
      ? []
      : [
          {
            noticeID: mismatchNoticeID,
            kind: "mismatch",
            title: "TUI and server differ",
            variant: ToastVariant.Warning,
            message: `This TUI runs omsago ${version} with ${name} protocol ${protocol}, but the server runs omsago ${server.version} with ${name} protocol ${server.protocol}. Restart OpenCode so both load the same omsago.`,
          },
        ];
  if (server.protocol !== protocol) return { mismatch, body: undefined };
  const body = schema.safeParse(answer);
  if (body.success) return { mismatch, body: body.data };
  if (mismatch.length > 0) return { mismatch, body: undefined };
  throw body.error;
}

/**
 * The notices a `status` answer reports, after this TUI's mismatch notice when the server runs
 * another omsago version or status protocol. An answer in another protocol reports only the
 * mismatch, as does one from another version whose notices this build cannot read. Throws when
 * the answer is malformed.
 */
export function statusNotices(answer: unknown, version: string): readonly StatusNotice[] {
  const { mismatch, body } = readAnswer(answer, version, statusAnswer, compatibilityStatus);
  return body === undefined ? mismatch : [...mismatch, ...body.notices];
}

/** What the inspector learned of one server registration. */
export type Inspection = {
  /** The versions and hooks the server reported. Missing when only its header could be read. */
  readonly report: Omit<CompatibilityStatus, "protocol" | "notices"> | undefined;
  /** Missing when the server cannot say: it has no inspector, or answers in another protocol. */
  readonly phase: SetupPhase | undefined;
  /** This TUI's mismatch notice first, when it applies, then the server's. */
  readonly notices: readonly StatusNotice[];
};

/** What an open inspector shows, from the moment it opens. */
export type InspectorState =
  | { readonly outcome: "reading" }
  | { readonly outcome: "unloaded" }
  | { readonly outcome: "unavailable" }
  | { readonly outcome: "unsupported" }
  | { readonly outcome: "malformed" }
  | { readonly outcome: "answered"; readonly inspection: Inspection };

function inspectionFrom(
  read: {
    readonly mismatch: readonly StatusNotice[];
    readonly body: CompatibilityStatus | undefined;
  },
  phase: SetupPhase | undefined,
): Inspection {
  const { mismatch, body } = read;
  if (body === undefined) return { report: undefined, phase: undefined, notices: mismatch };
  const { version, host, omo, qualified, unrouted } = body;
  return {
    report: { version, host, omo, qualified, unrouted },
    phase,
    notices: [...mismatch, ...body.notices],
  };
}

/**
 * What an `inspect` answer reports, with this TUI's mismatch notice first when the server runs
 * another omsago version or inspection protocol. An answer in another protocol reports only the
 * mismatch, as does one from another version whose body this build cannot read. Throws when the
 * answer is malformed.
 */
export function inspectionOf(answer: unknown, version: string): Inspection {
  const read = readAnswer(answer, version, inspectionAnswer, compatibilityInspection);
  return inspectionFrom(read, read.body?.phase);
}

/**
 * What a `status` answer gives the inspector when its server has no `inspect`: everything but the
 * setup phase, which stays unknown. Throws when the answer is malformed.
 */
export function legacyInspectionOf(answer: unknown, version: string): Inspection {
  return inspectionFrom(readAnswer(answer, version, statusAnswer, compatibilityStatus), undefined);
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

type Fact = { readonly label: string; readonly value: string };

const fact = (label: string, value: string): Fact => ({ label, value });

export const factLabels = {
  setup: "Setup",
  omsago: "omsago",
  host: "OpenCode",
  omo: "OmO",
  unrouted: "Unrouted hooks",
} as const;
/** The inspector's own lines, where the server's answer gives no row of its own. */
export const inspectorTexts = {
  unknownPhase: "Unknown. This server did not report it.",
  unroutedNone: "none",
  unroutedPending: "Not known until setup finishes",
  unroutedUnreported: "None reported",
  noNotices: "No active notices",
  noticesHeading: "Notices from all locations on this server",
} as const;
// Every row gives its label the longest one's cells, so the values line up.
const factLabelWidth = Math.max(...Object.values(factLabels).map((label) => label.length));

export const phaseTexts: Readonly<Record<SetupPhase, string>> = {
  starting: "Starting. Setup is still running.",
  started: "Started",
  "no-hooks": "Started without OmO hooks. OmO did not start.",
};

// What an empty list of unrouted hooks says. It is a fact only once setup has finished: a
// registration still setting up has found no hooks yet, and an older server never says whether it
// has finished.
const emptyUnrouted: Readonly<Record<SetupPhase | "unknown", string>> = {
  starting: inspectorTexts.unroutedPending,
  started: inspectorTexts.unroutedNone,
  "no-hooks": inspectorTexts.unroutedNone,
  unknown: inspectorTexts.unroutedUnreported,
};

function versionFact(
  label: string,
  version: string | null,
  qualified: boolean,
  listed: readonly string[],
): Fact {
  const named = version ?? "not found";
  if (qualified) return fact(label, `${named}, qualified`);
  const lists = listed.length === 0 ? "no versions" : listed.join(", ");
  return fact(label, `${named}, not qualified. This omsago qualifies ${lists}.`);
}

// What a server's own identity and phase read as, apart from its notices.
function factsOf({ report, phase }: Inspection): readonly Fact[] {
  const setup = fact(
    factLabels.setup,
    phase === undefined ? inspectorTexts.unknownPhase : phaseTexts[phase],
  );
  if (report === undefined) return [setup];
  const { version, host, omo, qualified, unrouted } = report;
  return [
    setup,
    fact(factLabels.omsago, version),
    versionFact(factLabels.host, host.version, host.qualified, qualified.hosts),
    versionFact(factLabels.omo, omo.version, omo.qualified, qualified.omo),
    fact(
      factLabels.unrouted,
      unrouted.length === 0 ? emptyUnrouted[phase ?? "unknown"] : unrouted.join(", "),
    ),
  ];
}

export const outcomeTexts: Readonly<
  Record<Exclude<InspectorState["outcome"], "answered">, string>
> = {
  reading: "Reading this location's compatibility snapshot.",
  unloaded: "This session's location has not loaded yet. Close this and open the inspector again.",
  unavailable:
    "omsago did not answer for this location. Its server plugin may be reloading or may have failed to start, or the connection dropped. Open the inspector again to retry.",
  unsupported:
    "This server's omsago is too old to report its compatibility. Restart OpenCode so this TUI and the server load the same omsago.",
  malformed: "The server answered, but this TUI could not read the answer.",
};

// The host opens a dialog a quarter of the way down, padded by a row. This dialog then spends a
// row on its header, one on the gap under it and one on its bottom padding, and leaves one free.
const noticeListRows = (height: number): number => Math.max(3, height - Math.ceil(height / 4) - 5);

function factRow(context: Plugin.Context, row: Accessor<Fact>, choose: () => void): BaseRenderable {
  return element("box", {
    flexDirection: "row",
    gap: 2,
    onMouseUp: choose,
    children: [
      element("text", {
        width: factLabelWidth,
        flexShrink: 0,
        wrapMode: "none",
        get fg() {
          return context.theme.surface("dialog").text.base;
        },
        get children() {
          return element("b", {
            get children() {
              return row().label;
            },
          });
        },
      }),
      element("text", {
        flexGrow: 1,
        flexShrink: 1,
        minWidth: 0,
        wrapMode: "word",
        get fg() {
          return context.theme.surface("dialog").text.base;
        },
        get children() {
          return row().value;
        },
      }),
    ],
  });
}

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
 * The host dialog's content: what the inspector shows. An answer gives the server's identity and
 * setup phase, then each notice's title and full message, most severe first, in one list that
 * scrolls once it runs past the terminal. Before an answer, or without one, a line says why. It is
 * read-only, so clicking a row or pressing return calls `close`, as the host's escape does.
 * Releasing a drag that selected text keeps it open for copying.
 */
export function statusDialog(
  context: Plugin.Context,
  inspector: Accessor<InspectorState>,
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
  const answered = (): Inspection | undefined => {
    const state = inspector();
    return state.outcome === "answered" ? state.inspection : undefined;
  };
  const unanswered = () => {
    const state = inspector();
    return state.outcome === "answered" ? undefined : outcomeTexts[state.outcome];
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
      // The scrollbar shows while the rows run past the list's height.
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
          children: [
            element("text", {
              wrapMode: "word",
              onMouseUp: choose,
              get visible() {
                return unanswered() !== undefined;
              },
              get fg() {
                return context.theme.surface("dialog").text.base;
              },
              get children() {
                return unanswered() ?? "";
              },
            }),
            element("box", {
              get visible() {
                return answered() !== undefined;
              },
              children: Index({
                get each() {
                  const inspection = answered();
                  return inspection === undefined ? [] : factsOf(inspection);
                },
                children: (row) => factRow(context, row, choose),
              }),
            }),
            element("text", {
              onMouseUp: choose,
              get visible() {
                return answered()?.notices.length === 0;
              },
              get fg() {
                return context.theme.surface("dialog").text.base;
              },
              children: inspectorTexts.noNotices,
            }),
            element("box", {
              // The heading sits close to the notices it names and apart from the rows before it.
              marginTop: 1,
              get visible() {
                return (answered()?.notices.length ?? 0) > 0;
              },
              children: [
                // The rows above are this location's. The notices are the server's, from every location.
                element("text", {
                  onMouseUp: choose,
                  get fg() {
                    return context.theme.surface("dialog").text.base;
                  },
                  children: element("b", { children: inspectorTexts.noticesHeading }),
                }),
                element("box", {
                  gap: 1,
                  children: Index({
                    // The sort is stable, so notices of one severity keep the server's order.
                    get each() {
                      return (answered()?.notices ?? []).toSorted(
                        (a, b) => severity[b.variant] - severity[a.variant],
                      );
                    },
                    children: (notice) => noticeRow(context, notice, choose),
                  }),
                }),
              ],
            }),
          ],
        }),
      }),
    ],
  });
}
