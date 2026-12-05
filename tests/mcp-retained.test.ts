import { expect, test } from "bun:test";
import { cliVersion } from "./fixtures/cli-host.js";
import { runScenario } from "./fixtures/run-scenario.js";

test("OmO's explore keeps a host MCP server while OpenCode registers its saved tools before it connects", async () => {
  const result = await runScenario("./mcp-retained-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    runtime: cliVersion(),
    saved: "connected",
    retained: "registered-while-pending",
    marker: "late-allowed",
    afterBarrier: { fixture_ping: "allow", edit: "deny" },
    afterConnect: { fixture: "connected", fixture_ping: "allow", edit: "deny" },
  });
}, 110_000);
