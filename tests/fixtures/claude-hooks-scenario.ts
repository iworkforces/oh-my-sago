import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type OmoLocation, runOmo } from "./omo-location.js";

// Runs the Claude Code hooks of a user's settings through the installed OmO, with real shells and a
// login profile that counts how often a login shell starts.

// Only a login shell reads this.
const profile = `
echo "$PWD" >> "$HOME/logins"
export PATH="$HOME/bin:$HOME/$(cat "$HOME/current"):$PATH"
UNEXPORTED=yes
HOST=omsago-host HOSTNAME=omsago-host
profile_deny() { echo "the function refuses" >&2; exit 2; }
profile_check() { true; }
alias alias_deny='echo "the alias refuses" >&2; exit 2'
fpath=("$HOME/functions" $fpath)
hash -- registered-deny="$HOME/unlisted/deny" 2>/dev/null
`;
const zsh = ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh"].some((path) => existsSync(path));

await runOmo(async ({ open, home }) => {
  const inHome = (...path: readonly string[]): string => join(home, ...path);
  const lines = async (name: string): Promise<string[]> =>
    existsSync(inHome(name))
      ? (await readFile(inHome(name), "utf8")).split("\n").filter(Boolean)
      : [];
  const program = async (path: string, script: string): Promise<void> => {
    await writeFile(inHome(path), `#!/bin/sh\n${script}\n`);
    await chmod(inHome(path), 0o755);
  };
  const on = (matcher: string, command: string) => ({
    matcher,
    hooks: [{ type: "command", command }],
  });

  await Promise.all(
    ["bin", "before", "after", "functions", "unlisted", ".claude"].map((name) =>
      mkdir(inHome(name), { recursive: true }),
    ),
  );
  await Promise.all([".zprofile", ".bash_profile"].map((name) => writeFile(inHome(name), profile)));
  await writeFile(inHome("current"), "before");
  await writeFile(
    inHome("functions/autoloaded_deny"),
    `echo "the autoloaded function refuses" >&2; exit 2`,
  );
  await writeFile(
    inHome("guard.sh"),
    `if [ "$UNEXPORTED" = yes ]; then echo "the other file refuses" >&2; exit 2; fi; exit 0`,
  );
  await Promise.all([
    program("bin/count-hook", `cat > /dev/null; echo "$1" >> "$HOME/runs"`),
    program(
      "bin/json-hook",
      `cat > /dev/null
echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"the JSON refuses"}}'`,
    ),
    program("before/moving-hook", `echo "the moved program refuses" >&2; exit 2`),
    program("unlisted/deny", "exit 2"),
    writeFile(
      inHome(".claude/settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            on("Counted", "count-hook before"),
            on("Exit", `echo "the exit code refuses" >&2; exit 2`),
            on("Json", "json-hook"),
            on("Function", "profile_deny"),
            on("Condition", `if profile_check; then echo "the condition refuses" >&2; exit 2; fi`),
            on(
              "Variable",
              `if [ "$UNEXPORTED" = yes ]; then echo "the variable refuses" >&2; exit 2; fi`,
            ),
            on("Alias", "alias_deny"),
            on("Autoload", "autoload -Uz autoloaded_deny && autoloaded_deny"),
            on("Typeset", "typeset -fu autoloaded_deny && autoloaded_deny"),
            on(
              "Registered",
              `registered-deny; if [ $? = 2 ]; then echo "the registered program refuses" >&2; exit 2; fi`,
            ),
            on("Source", `source "$HOME/guard.sh"`),
            on("Dot", `if true; then . ~/guard.sh; fi`),
            on("Eval", `eval "$(cat "$HOME/guard.sh")"`),
            // Each shell sets this one for itself, and the profile sets it anew.
            on(
              "Host",
              `case "$${zsh ? "HOST" : "HOSTNAME"}" in omsago-*) echo "the host refuses" >&2; exit 2 ;; esac`,
            ),
            on("Moving", "moving-hook"),
          ],
          PostToolUse: [on("Counted", "count-hook after")],
        },
      }),
    ),
  ]);

  /** How many login shells `work` starts. */
  const logins = async (work: () => Promise<unknown>): Promise<number> => {
    const started = (await lines("logins")).length;
    await work();
    return (await lines("logins")).length - started;
  };
  const call = async (location: OmoLocation): Promise<void> => {
    assert.equal(await location.before("counted"), null);
    await location.after("counted");
  };
  const atOnce = (location: OmoLocation) =>
    Promise.all(Array.from({ length: 4 }, () => call(location)));

  const main = await open("main");
  const quoted = await open("it's here");
  const sequential = await logins(async () => {
    for (let turn = 0; turn < 4; turn += 1) await call(main);
  });
  const parallel = await logins(() => atOnce(main));
  const elsewhere = await logins(() => atOnce(quoted));
  const runs = (await lines("runs")).length;

  const refusals: Record<string, string | null> = {};
  for (const tool of [
    "exit",
    "json",
    "function",
    "condition",
    "variable",
    "alias",
    "autoload",
    "typeset",
    "registered",
    "source",
    "dot",
    "eval",
    "host",
    "moving",
  ])
    refusals[tool] = await main.before(tool);
  // The profile names another directory from now on, as after the upgrade of a tool on its PATH.
  await rename(inHome("before/moving-hook"), inHome("after/moving-hook"));
  await writeFile(inHome("current"), "after");
  refusals["moved"] = await main.before("moving");

  return {
    zsh,
    logins: { sequential, parallel, elsewhere },
    runs,
    refusals,
  };
});
