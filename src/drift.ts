import { ToastVariant } from "./enums.js";
import { type NoticeKind, claimNotice, noticeTitles, retainNotice } from "./toast.js";

const warned = new Set<string>();

/** Where a warning keeps its notice and which location's claim keeps it there. */
export type WarningNotice = {
  /** Lets several log keys share one notice, as when different sessions hit the same drift. */
  readonly noticeID?: string;
  /** The location that meets the cause. The notice stays until no location claims it. */
  readonly claim?: string;
};

/**
 * Logs a warning once per key and keeps a notice of its kind, with the kind's title, for the TUI.
 * A repeat with a claim still claims the notice, and raises it again once it was withdrawn.
 */
export function warnOnce(
  kind: NoticeKind,
  key: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  { noticeID = key, claim }: WarningNotice = {},
): void {
  try {
    // A plugin instance other than this one may have withdrawn the notice since this one warned.
    if (warned.has(key) && (claim === undefined || claimNotice(noticeID, claim))) return;
    warned.add(key);
    const title = noticeTitles[kind];
    const notice = { noticeID, message, variant: ToastVariant.Warning, kind, title };
    const first = retainNotice(notice, claim);
    if (!first && noticeID === key) return;
    if (details === undefined) console.warn(message);
    else console.warn(message, details);
  } catch {
    // Reporting is best effort and cannot change the bridge's behavior.
  }
}

/** Lets the next warning under the key log and raise its notice again, as after a withdrawal. */
export function forgetWarning(key: string): void {
  warned.delete(key);
}

/** Says once per session and key that a stored metadata value of the wrong shape counts as absent. */
export function ignoredMetadata(sessionID: string, key: string): void {
  warnOnce(
    "metadata",
    `metadata\n${sessionID}\n${key}`,
    "omsago: Ignoring stored metadata of an unexpected shape",
    { sessionID, key },
    { noticeID: `metadata\n${key}` },
  );
}

/** What the bridge reads of OmO's text, registry and files that an OmO release may change. */
type OmoContract =
  | "background task notice header"
  | "background task registry"
  | "background task registry layout"
  | "continuation marker"
  | "todowrite description"
  | "tool inventory"
  | "tool inventory group"
  | "skill header"
  | "task metadata"
  | "call_omo_agent result"
  | "hook set"
  | "legacy request";

/**
 * Says once per contract that OmO no longer matches what this build expects of it. The caller goes
 * on as it would without the drifted value, so reporting changes nothing else.
 */
export function driftedContract(
  contract: OmoContract,
  details: Readonly<Record<string, unknown>>,
): void {
  warnOnce(
    "drift",
    `contract\n${contract}`,
    `omsago: OmO's ${contract} does not match what this build expects`,
    { contract, ...details },
  );
}

type NativeVariant = "record type" | "assistant content" | "tool status";
type KeptVariant = "message role" | "content kind" | "tool result kind" | "media source";

/** The string a value outside the pinned types carries in `field`, or the type of what it carries. */
function unknownName(value: unknown, field: string): string {
  let name: unknown;
  try {
    name = typeof value === "object" && value !== null ? Reflect.get(value, field) : undefined;
  } catch {
    name = undefined;
  }
  return typeof name === "string" ? name : typeof name;
}

/**
 * Says once per session and variant that a native record, content or tool state this build does not
 * know is left out. Taking `never` keeps each caller's switch exhaustive over the pinned union.
 */
export function skippedVariant(sessionID: string, variant: NativeVariant, value: never): void {
  const field = variant === "tool status" ? "status" : "type";
  const type = unknownName(value, field);
  warnOnce(
    "variant",
    `variant\n${sessionID}\n${variant}\n${type}`,
    `omsago: Skipping a native ${variant} this build does not know`,
    { sessionID, [field]: type },
    { noticeID: `variant\n${variant}\n${type}` },
  );
}

/**
 * Says once per variant and type that a native request message, part, tool result or media source
 * this build does not know is kept as the host sent it, outside what OmO's hooks can edit. The
 * report names the type string and nothing of the request. Taking `never` keeps each caller's
 * switch exhaustive over the pinned union.
 */
export function keptVariant(variant: KeptVariant, value: never): void {
  const field = variant === "message role" ? "role" : "type";
  const type = unknownName(value, field);
  warnOnce(
    "variant",
    `kept\n${variant}\n${type}`,
    `omsago: Keeping a native request ${variant} this build does not know (${type})`,
    { [field]: type },
  );
}
