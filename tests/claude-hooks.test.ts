import { expect, test } from "bun:test";
import { z } from "zod";
import { runScenario } from "./fixtures/run-scenario.js";

const said = z.string().nullable();
const receipt = z.strictObject({
  zsh: z.boolean(),
  logins: z.strictObject({ sequential: z.number(), parallel: z.number(), elsewhere: z.number() }),
  runs: z.number(),
  refusals: z.record(z.string(), said),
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

test("a hook still refuses a call when only the login shell has what its command uses", async () => {
  const { refusals, zsh } = await hooks();
  expect(refusals).toEqual({
    exit: "the exit code refuses",
    json: "the JSON refuses",
    function: "the function refuses",
    condition: "the condition refuses",
    variable: "the variable refuses",
    // Bash expands no alias in a command it is given. The three after it are zsh's own.
    alias: zsh ? "the alias refuses" : null,
    autoload: zsh ? "the autoloaded function refuses" : null,
    typeset: zsh ? "the autoloaded function refuses" : null,
    registered: zsh ? "the registered program refuses" : null,
    source: "the other file refuses",
    dot: "the other file refuses",
    eval: "the other file refuses",
    host: "the host refuses",
    moving: "the moved program refuses",
    moved: "the moved program refuses",
  });
}, 110_000);
