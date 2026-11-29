import { expect, test } from "bun:test";
import { cliVersion } from "./fixtures/cli-host.js";
import { runScenario } from "./fixtures/run-scenario.js";

test("native domains execute legacy tools, hooks, commands and permission rules", async () => {
  const result = await runScenario("./domain-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout), result.stderr).toEqual({
    tools: "passed",
    permissions: "passed",
    commands: "passed",
    rejectedCommands: "passed",
    hookFailures: "passed",
    todoHooks: "passed",
    metadataFallback: "passed",
    globalPermissions: "passed",
    toolDenials: "passed",
    nativePrecedence: "passed",
    isolatedAgents: "passed",
    agentVariants: {
      "bridge-seeded-control": "high",
      "bridge-explicit-variant": "low",
      "bridge-seeded-unsupported": "low",
    },
    isolatedMcp: "passed",
    isolatedTools: "passed",
    nativeToolNames: "passed",
    nativePatch: "passed",
    nativeSubagentPermission: "passed",
    cleanup: "passed",
    runtime: cliVersion(),
  });
}, 50_000);

test("the pinned CLI keeps file and agent mentions through SDK prompts and commands", async () => {
  const result = await runScenario("./domain-mentions-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    runtime: cliVersion(),
    sdk: "passed",
    commands: "passed",
  });
}, 50_000);
