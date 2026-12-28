import { expect, test } from "bun:test";
import { z } from "zod";
import { runScenario } from "./fixtures/run-scenario.js";

const said = z.string().nullable();
const receipt = z.strictObject({
  zsh: z.boolean(),
  logins: z.strictObject({ sequential: z.number(), parallel: z.number(), elsewhere: z.number() }),
  runs: z.number(),
  refusals: z.record(z.string(), said),
  arguments: z.strictObject({ sent: z.array(z.string()), received: z.array(z.string()) }),
  stuckSeconds: z.number(),
  timeouts: z.record(z.string(), said),
  environments: z.record(
    z.string(),
    z.strictObject({ direct: z.array(z.string()), login: z.array(z.string()) }),
  ),
  profiles: z.record(z.string(), said),
  umask: z.number(),
  transcripts: z.strictObject({
    held: z.string(),
    left: z.array(z.string()),
    failures: z.number(),
  }),
  leaks: z.array(z.string()),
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
    // Bash expands no alias in a command it is given. The five after these two are zsh's own.
    alias: zsh ? "the alias refuses" : null,
    aliased: zsh ? "the alias of a program refuses" : null,
    autoload: zsh ? "the autoloaded function refuses" : null,
    typeset: zsh ? "the autoloaded function refuses" : null,
    registered: zsh ? "the registered program refuses" : null,
    again: zsh ? "the registered program refuses" : null,
    signed: zsh ? "the function with a sign in its name refuses" : null,
    replaced: "the function in place of a program refuses",
    builtin: "the function in place of a builtin refuses",
    escaped: "the function with an escaped sign in its name refuses",
    login: "the login shell refuses",
    source: "the other file refuses",
    dot: "the other file refuses",
    eval: "the other file refuses",
    host: "the host refuses",
    line: "the whole line refuses",
    short: zsh ? "the alias refuses" : null,
    spaced: "the program with a space refuses",
    moving: "the moved program refuses",
    moved: "the moved program refuses",
  });
}, 110_000);

test("a hook with args gets each of them as written", async () => {
  const { sent, received } = (await hooks()).arguments;
  expect(received).toEqual(sent);
}, 110_000);

test("a hook stops at its own timeout and at no value that is none", async () => {
  const { stuckSeconds, timeouts } = await hooks();
  // OmO's own limit is 30 s.
  expect(stuckSeconds).toBeLessThan(15);
  const refused = "the slow hook refuses";
  expect(timeouts).toEqual({ huge: refused, zero: refused, negative: refused, text: refused });
}, 110_000);

test("a hook has the login shell's variables, and a plugin's hook none of the host's", async () => {
  const { environments, leaks } = await hooks();
  const { settings, plugin } = environments;
  expect(settings?.direct).toEqual(settings?.login);
  expect(plugin?.direct).toEqual(plugin?.login);
  const named = (entries: readonly string[] = []) =>
    entries.filter((entry) => entry.startsWith("HOST_") || entry.startsWith("FROM_"));
  expect(named(settings?.direct)).toEqual([
    "FROM_PROFILE=omsago-profile-value",
    "HOST_KEPT=omsago-host-value",
  ]);
  expect(named(plugin?.direct)).toEqual(["FROM_PROFILE=omsago-profile-value"]);
  expect(leaks).toEqual([]);
}, 110_000);

test("no hook's result changes when a profile prints, exits, clears PATH, sets a umask or DYLD_, or exports a function", async () => {
  const { profiles, umask } = await hooks();
  expect(profiles).toEqual({
    noisy: "the JSON refuses",
    // This profile ends the login shell before it gets to the command.
    exits: null,
    pathless: "the exit code refuses",
    private: "the JSON refuses",
    libraries: "the program refuses",
    exports: "the function behind an exported one refuses",
  });
  expect(umask).toBe(0o077);
}, 110_000);

test("a hook keeps its transcript while another call of the session runs", async () => {
  const { transcripts } = await hooks();
  expect(transcripts).toEqual({ held: "readable", left: [], failures: 0 });
}, 110_000);
