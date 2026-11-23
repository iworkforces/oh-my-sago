import { expect, test } from "bun:test";
import { runScenario } from "./fixtures/run-scenario.js";

test("packed omsago activates server and TUI and lets a project skill override the same bundled ID", async () => {
  const result = await runScenario("./packaged-plugin-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
}, 110_000);
