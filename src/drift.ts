const warned = new Set<string>();

/**
 * Logs `message` the first time this module instance sees `key`, so drift that every read, retry or
 * batch meets again shows once. A reload imports the module again and may say it once more.
 */
export function warnOnce(
  key: string,
  message: string,
  details: Readonly<Record<string, unknown>>,
): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message, details);
}

/** Says once per session and key that a stored metadata value of the wrong shape counts as absent. */
export function ignoredMetadata(sessionID: string, key: string): void {
  warnOnce(
    `metadata\n${sessionID}\n${key}`,
    "omsago: Ignoring stored metadata of an unexpected shape",
    { sessionID, key },
  );
}

/** What the bridge reads of OmO's text, registry and files that an OmO release may change. */
type OmoContract =
  | "background task notice header"
  | "background task registry"
  | "continuation marker"
  | "todowrite description";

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
  const name: unknown =
    typeof found === "object" && found !== null ? Reflect.get(found, field) : undefined;
  const type = typeof name === "string" ? name : (JSON.stringify(name) ?? "undefined");
  warnOnce(
    `variant\n${sessionID}\n${variant}\n${type}`,
    `omsago: Skipping a native ${variant} this build does not know`,
    { sessionID, [field]: type },
  );
}
