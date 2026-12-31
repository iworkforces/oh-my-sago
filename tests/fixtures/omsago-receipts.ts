import { z } from "zod";

const passed = z.literal("passed");

/** What the host that starts with two legacy OmO entries reports its retained notices as. */
export const duplicateHostName = "omsago-duplicate";

// The JSON line each OmO scenario child prints on stdout. Producers check their literal against
// the inferred type; consumers parse the child's stdout with the schema.
export const queueReceipt = z.strictObject({ queuedStart: passed, locationIsolation: passed });
export const reloadReceipt = z.strictObject({ locationReload: passed });
export const fallbackReceipt = z.strictObject({
  brokenStream: passed,
  hardLimit: passed,
  pickedModel: passed,
  wholeChain: passed,
  keptEffort: passed,
  unsetModel: passed,
  laterFailure: passed,
});
export const planningReceipt = z.strictObject({
  children: passed,
  planning: passed,
  prometheusPatch: passed,
  review: passed,
  tdd: passed,
});
export const mainReceipt = z.strictObject({
  activation: passed,
  turn: passed,
  skill: passed,
  sessions: passed,
  agentModel: passed,
  agentTuning: passed,
  delegation: passed,
  background: passed,
  failure: passed,
  cancellation: passed,
  agentTasks: passed,
  waitingTask: passed,
  guard: passed,
  lifecycle: passed,
  duplicateStartup: passed,
  locations: passed,
});

export type QueueReceipt = z.infer<typeof queueReceipt>;
export type ReloadReceipt = z.infer<typeof reloadReceipt>;
export type FallbackReceipt = z.infer<typeof fallbackReceipt>;
export type PlanningReceipt = z.infer<typeof planningReceipt>;
export type MainReceipt = z.infer<typeof mainReceipt>;
