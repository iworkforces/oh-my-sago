import { expect, test } from "bun:test";
import { runScenario } from "./fixtures/run-scenario.js";

test("one server entry activates both parts of the packed omsago plugin in OpenCode", async () => {
  const result = await runScenario("./packaged-plugin-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
}, 110_000);
