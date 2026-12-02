import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { ignoredMetadata } from "../../../src/drift.js";
import { ToastVariant } from "../../../src/enums.js";
import { toastRpc } from "../../../src/toast.js";

const contractWarning = /^omsago: OmO's .+ does not match what this build expects$/;
const reported = z.object({ contract: z.string() });

/** The contract drift warnings the bridge logged since the fixture began recording, in order. */
export const contractWarnings: unknown[][] = [];

/**
 * Records the bridge's contract drift warnings from setup on, since the bridge says each once per
 * process, and still logs every other warning. Returns what restores the console.
 */
export function recordContractWarnings(): () => void {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === "string" && contractWarning.test(args[0])) contractWarnings.push(args);
    else warn(...args);
  };
  return () => {
    console.warn = warn;
  };
}

/**
 * A late subscriber's list holds one notice per contract that drifted, whichever sessions and
 * requests drifted it, and folds repeated session warnings.
 */
export async function verifyRetainedWarnings(context: Plugin.Context): Promise<"passed"> {
  const key = "fixture.bad-metadata";
  ignoredMetadata("fixture-session-one", key);
  ignoredMetadata("fixture-session-two", key);
  const { notices } = await context.rpc(toastRpc).notices({});
  assert.ok(contractWarnings.length > 0);
  for (const [message] of contractWarnings) {
    const found = notices.filter((notice) => notice.message === message);
    assert.equal(found.length, 1, String(message));
    assert.equal(found[0]?.variant, ToastVariant.Warning);
  }
  assert.deepEqual(
    notices.flatMap(({ noticeID }) => (noticeID.startsWith("contract\n") ? [noticeID] : [])),
    contractWarnings.map(([, details]) => `contract\n${reported.parse(details).contract}`),
  );
  assert.equal(notices.filter(({ noticeID }) => noticeID === `metadata\n${key}`).length, 1);
  return "passed";
}
