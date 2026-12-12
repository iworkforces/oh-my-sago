import { expect, test } from "bun:test";
import { compatNoticesSnapshots } from "./fixtures/compat-notices.js";
import {
  mainReceipt,
  planningReceipt,
  queueReceipt,
  reloadReceipt,
} from "./fixtures/omsago-receipts.js";
import { runScenario } from "./fixtures/run-scenario.js";

// Each started CLI host reports once, and the pinned OmO has no drift report among its notices.
function expectNoDriftPerHost(stderr: string): void {
  const started = stderr.split("\n").filter((line) => line.startsWith('{"executable":')).length;
  const snapshots = compatNoticesSnapshots(stderr);
  const reported = snapshots.map(({ host }) => host);
  const unread = snapshots.filter((snapshot) => "error" in snapshot);
  const drifted = snapshots
    .flatMap((snapshot) => ("notices" in snapshot ? snapshot.notices : []))
    .filter(({ noticeID }) => noticeID.startsWith("contract\n"));
  expect(reported, stderr).toEqual([...Array(started).keys()]);
  expect(unread, stderr).toEqual([]);
  expect(drifted, stderr).toEqual([]);
}

test("the real OmO factory runs its agent and skill tool on the pinned OpenCode CLI", async () => {
  const result = await runScenario("./omsago-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(mainReceipt.parse(JSON.parse(result.stdout))).toEqual({
    activation: "passed",
    turn: "passed",
    skill: "passed",
    sessions: "passed",
    agentModel: "passed",
    agentTuning: "passed",
    delegation: "passed",
    background: "passed",
    failure: "passed",
    cancellation: "passed",
    agentTasks: "passed",
    waitingTask: "passed",
    guard: "passed",
    lifecycle: "passed",
    locations: "passed",
  });
  expectNoDriftPerHost(result.stderr);
}, 110_000);

test("a queued OmO task wakes its idle parent to update native Todo before it finishes", async () => {
  const result = await runScenario("./omsago-queue-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(queueReceipt.parse(JSON.parse(result.stdout))).toEqual({ queuedStart: "passed" });
  expectNoDriftPerHost(result.stderr);
}, 110_000);

test("a host-wide reload keeps OmO background child reports scoped to their own parent", async () => {
  const result = await runScenario("./omsago-reload-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(reloadReceipt.parse(JSON.parse(result.stdout))).toEqual({ locationReload: "passed" });
  expectNoDriftPerHost(result.stderr);
}, 110_000);

test("Sisyphus plans through Metis, a plan file and Momus; it and Junior get the tdd policy; Prometheus patches only plans", async () => {
  const result = await runScenario("./omsago-planning-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(planningReceipt.parse(JSON.parse(result.stdout))).toEqual({
    planning: "passed",
    prometheusPatch: "passed",
    tdd: "passed",
  });
  expectNoDriftPerHost(result.stderr);
}, 110_000);
