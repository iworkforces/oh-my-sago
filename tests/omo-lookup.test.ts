import { expect, test } from "bun:test";
import { runScenario } from "./fixtures/run-scenario.js";

test("OmO reads the version of the OpenCode CLI under test, not one on PATH or in an inherited OPENCODE_BIN_PATH", async () => {
  const result = await runScenario("./omo-lookup-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
}, 110_000);
