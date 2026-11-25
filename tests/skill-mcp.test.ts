import { expect, test } from "bun:test";
import { cliVersion } from "./fixtures/cli-host.js";
import { runScenario } from "./fixtures/run-scenario.js";

test("OmO skill_mcp calls a native config-only skill without discovering unlisted siblings", async () => {
  const result = await runScenario("./skill-mcp-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    runtime: cliVersion(),
    selected: "called",
    base: "called",
    sibling: "unavailable",
  });
}, 110_000);
