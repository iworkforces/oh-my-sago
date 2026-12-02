import { ToastVariant } from "./enums.js";
import { retainNotice } from "./toast.js";

const warned = new Set<string>();

/**
 * Logs a warning once per key and keeps a notice for the TUI. Several log keys can share one
 * notice ID, for example when different sessions hit the same drift.
 */
export function warnOnce(
  key: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  noticeID: string = key,
): void {
  if (warned.has(key)) return;
  warned.add(key);
  try {
    const first = retainNotice({ noticeID, message, variant: ToastVariant.Warning });
    if (!first && noticeID === key) return;
    if (details === undefined) console.warn(message);
    else console.warn(message, details);
  } catch {
    // Reporting is best effort and cannot change the bridge's behavior.
  }
}

/** Says once per session and key that a stored metadata value of the wrong shape counts as absent. */
export function ignoredMetadata(sessionID: string, key: string): void {
  warnOnce(
    `metadata\n${sessionID}\n${key}`,
    "omsago: Ignoring stored metadata of an unexpected shape",
    { sessionID, key },
    `metadata\n${key}`,
  );
}

/** What the bridge reads of OmO's text, registry and files that an OmO release may change. */
type OmoContract =
  | "background task notice header"
  | "background task registry"
  | "continuation marker"
  | "todowrite description"
  | "tool inventory"
  | "skill header"
  | "task footer"
  | "task metadata"
  | "call_omo_agent result"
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
    `contract\n${contract}`,
    `omsago: OmO's ${contract} does not match what this build expects`,
    { contract, ...details },
  );
}

type NativeVariant = "record type" | "assistant content" | "tool status";

/**
 * Says once per session and variant that a native record, content or tool state this build does not
 * know is left out. Taking `never` keeps each caller's switch exhaustive over the pinned union.
 */
export function skippedVariant(sessionID: string, variant: NativeVariant, value: never): void {
  const found: unknown = value;
  const field = variant === "tool status" ? "status" : "type";
  let name: unknown;
  try {
    name = typeof found === "object" && found !== null ? Reflect.get(found, field) : undefined;
  } catch {
    name = undefined;
  }
  const type = typeof name === "string" ? name : typeof name;
  warnOnce(
    `variant\n${sessionID}\n${variant}\n${type}`,
    `omsago: Skipping a native ${variant} this build does not know`,
    { sessionID, [field]: type },
    `variant\n${variant}\n${type}`,
  );
}
