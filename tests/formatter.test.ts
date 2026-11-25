import { expect, test } from "bun:test";
import { z } from "zod";
import { runScenario } from "./fixtures/run-scenario.js";

test("native edits keep host authorization and format once even when OmO hashline is enabled", async () => {
  const result = await runScenario("./formatter-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stderr.match(/^omsago:.*hashline_edit.*$/gm)).toHaveLength(1);
  const receipt = z.object({
    tool: z.literal("edit"),
    status: z.enum(["completed", "error"]),
    file: z.string(),
    runs: z.string(),
  });
  const { native, noop, optedIn } = z
    .object({ native: receipt, noop: receipt, optedIn: receipt })
    .parse(JSON.parse(result.stdout));
  expect(native.file).toBe("after\nformatted\n");
  expect(native.runs).toBe("formatted\n");
  expect(noop.file).toBe("before\n");
  expect(noop.runs).toBe("");
  expect(optedIn.file).toBe("after\nformatted\n");
  expect(optedIn.runs).toBe("formatted\n");
}, 110_000);
