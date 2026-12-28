import { expect, test } from "bun:test";
import { z } from "zod";
import { runScenario } from "./fixtures/run-scenario.js";

const receipt = z.strictObject({
  logins: z.strictObject({ sequential: z.number(), parallel: z.number(), elsewhere: z.number() }),
  runs: z.number(),
});
type Receipt = z.infer<typeof receipt>;

let scenario: Promise<Receipt> | undefined;
/** One run of the scenario answers every test here. */
const hooks = (): Promise<Receipt> =>
  (scenario ??= runScenario("./claude-hooks-scenario.ts").then((result) => {
    expect(result.exitCode, result.stderr).toBe(0);
    return receipt.parse(JSON.parse(result.stdout));
  }));

test("the Claude Code hooks of a directory share one start of the login shell", async () => {
  const { logins, runs } = await hooks();
  expect(logins).toEqual({ sequential: 1, parallel: 0, elsewhere: 1 });
  expect(runs).toBe(24);
}, 110_000);
