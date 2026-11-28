import { expect, test } from "bun:test";
import { mainReceipt, planningReceipt, queueReceipt } from "./fixtures/omsago-receipts.js";
import { runScenario } from "./fixtures/run-scenario.js";

test("the real OmO factory runs its agent and skill tool on the pinned OpenCode CLI", async () => {
  const result = await runScenario("./omsago-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(mainReceipt.parse(JSON.parse(result.stdout))).toEqual({
    activation: "passed",
    turn: "passed",
    skill: "passed",
    sessions: "passed",
    agentModel: "passed",
    delegation: "passed",
    background: "passed",
    failure: "passed",
    cancellation: "passed",
    agentTasks: "passed",
    guard: "passed",
    lifecycle: "passed",
  });
}, 110_000);

test("a queued OmO task wakes its idle parent to update native Todo before it finishes", async () => {
  const result = await runScenario("./omsago-queue-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(queueReceipt.parse(JSON.parse(result.stdout))).toEqual({ queuedStart: "passed" });
}, 110_000);

test("Sisyphus consults Metis and Momus around read-only Fathos planning, and Prometheus patches only plans", async () => {
  const result = await runScenario("./omsago-planning-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(planningReceipt.parse(JSON.parse(result.stdout))).toEqual({
    planning: "passed",
    prometheusPatch: "passed",
  });
}, 110_000);
