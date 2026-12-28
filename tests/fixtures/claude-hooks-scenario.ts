import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OmoLocation, runOmo } from "./omo-location.js";

// Runs the Claude Code hooks of a user's settings and of a Claude Code plugin through the installed
// OmO, with real shells and a login profile that counts how often a login shell starts.

// Only a login shell reads this. The directory it starts in picks the odd profiles.
const profile = `
echo "$PWD" >> "$HOME/logins"
export PATH="$HOME/bin:$HOME/$(cat "$HOME/current"):$PATH"
export FROM_PROFILE=omsago-profile-value
# The name of the probe's own variable.
export OMSAGO_PROBE=1
unset HOST_REMOVED
UNEXPORTED=yes
HOST=omsago-host HOSTNAME=omsago-host
profile_deny() { echo "the function refuses" >&2; exit 2; }
profile_check() { true; }
alias alias_deny='echo "the alias refuses" >&2; exit 2'
fpath=("$HOME/functions" $fpath)
hash -- registered-deny="$HOME/unlisted/deny" registered-again="$HOME/unlisted/deny" 2>/dev/null
# A program or a builtin has the same name as each of these three.
alias aliased-program='echo "the alias of a program refuses" >&2; exit 2'
replaced-program() { echo "the function in place of a program refuses" >&2; exit 2; }
kill() { echo "the function in place of a builtin refuses" >&2; exit 2; }
function escaped=name { echo "the function with an escaped sign in its name refuses" >&2; exit 2; }
# Only zsh takes this name.
[ -z "$ZSH_VERSION" ] ||
  eval 'function "=signed" { echo "the function with a sign in its name refuses" >&2; exit 2; }'
case "$PWD" in
  */noisy) echo "Welcome back" ;;
  */exits) exit 0 ;;
  */pathless) export PATH=/omsago-nothing-here ;;
  */private) umask 077 ;;
  */libraries) export DYLD_LIBRARY_PATH=/omsago-nothing-here ;;
  */exports)
    # Bash hands the second of these on to the shells it starts, but not the first.
    kept_deny() { echo "the function behind an exported one refuses" >&2; exit 2; }
    exported_deny() { kept_deny; }
    export -f exported_deny >/dev/null 2>&1
    ;;
esac
`;
const zsh = ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh"].some((path) => existsSync(path));
/** Arguments a shell would change: spaces, quotes, expansions, a line break, nothing, tildes. */
const plainArguments = ["two words", `"it's"`, "$HOME $(id)", "a\nb", "", "~/a ~/b", "\\"];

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
  const entries = async (name: string): Promise<string[]> =>
    (await readFile(inHome(name), "utf8")).split("\0").slice(0, -1);
  /** The variables a hook saw, without the two every shell counts and sets for itself. */
  const variables = async (name: string): Promise<string[]> =>
    (await entries(name)).filter((entry) => !/^(?:_|SHLVL)=/.test(entry)).sort();
  const on = (matcher: string, command: string, more: object = {}) => ({
    matcher,
    hooks: [{ type: "command", command, ...more }],
  });

  await Promise.all(
    ["bin", "before", "after", "functions", "unlisted", ".claude/plugins", "plugin/hooks"].map(
      (name) => mkdir(inHome(name), { recursive: true }),
    ),
  );
  await Promise.all([".zprofile", ".bash_profile"].map((name) => writeFile(inHome(name), profile)));
  // No login shell reads this, but `bash -c` can when its input is a socket, as a hook's is.
  await writeFile(inHome(".bashrc"), `echo "An interactive shell says hello"`);
  await writeFile(inHome("current"), "before");
  await writeFile(
    inHome("functions/autoloaded_deny"),
    `echo "the autoloaded function refuses" >&2; exit 2`,
  );
  await writeFile(
    inHome("guard.sh"),
    `if [ "$UNEXPORTED" = yes ]; then echo "the other file refuses" >&2; exit 2; fi; exit 0`,
  );
  // macOS takes such a variable from the programs it protects, but not from this one.
  await writeFile(
    inHome("libraries.js"),
    `if (process.env.DYLD_LIBRARY_PATH) { console.error("the program refuses"); process.exit(2); }`,
  );
  execFileSync("mkfifo", [inHome("ready"), inHome("release")]);
  await Promise.all([
    program("bin/count-hook", `cat > /dev/null; echo "$1" >> "$HOME/runs"`),
    program(
      "bin/json-hook",
      `cat > /dev/null
echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"the JSON refuses"}}'`,
    ),
    program("bin/args-hook", `cat > /dev/null; printf '%s\\0' "$@" > "$HOME/args"`),
    program("bin/env-hook", `cat > /dev/null; env -0 > "$HOME/$1"`),
    program(
      "bin/slow-hook",
      `cat > /dev/null; sleep 0.2; echo "the slow hook refuses" >&2; exit 2`,
    ),
    program("before/moving-hook", `echo "the moved program refuses" >&2; exit 2`),
    program("bin/spaced hook", `echo "the program with a space refuses" >&2; exit 2`),
    program("unlisted/deny", `echo "the registered program refuses" >&2; exit 2`),
    ...["aliased-program", "replaced-program", "registered-again"].map((name) =>
      program(`bin/${name}`, "exit 0"),
    ),
    // Announces itself, waits to be released and only then looks at the transcript it was given.
    program(
      "bin/held-hook",
      `transcript=$(sed -n 's/.*"transcript_path":"\\([^"]*\\)".*/\\1/p')
echo ready > "$HOME/ready"
read -r released < "$HOME/release"
if [ -r "$transcript" ]; then echo readable; else echo missing; fi > "$HOME/transcript"`,
    ),
    writeFile(
      inHome("plugin/hooks/hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            on("Plugin", "env-hook plugin-direct"),
            on("Plugin", "profile_check && env-hook plugin-login"),
          ],
        },
      }),
    ),
    writeFile(
      inHome(".claude/plugins/installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "fixture@omsago": [{ scope: "user", installPath: inHome("plugin"), version: "1.0.0" }],
        },
      }),
    ),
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
            on("Registered", "registered-deny; if [ $? = 2 ]; then exit 2; fi"),
            on("Again", "registered-again"),
            on("Aliased", "aliased-program"),
            on("Replaced", "replaced-program"),
            on("Builtin", "kill -0 $$"),
            on("Escaped", String.raw`escaped\=name; exit 0`),
            on("Signed", `"=signed"; exit 0`),
            on("Exported", "exported_deny; exit 0"),
            on(
              "Login",
              `if ${zsh ? "[[ -o login ]]" : "shopt -q login_shell"}; then echo "the login shell refuses" >&2; exit 2; fi`,
            ),
            on("Source", `source "$HOME/guard.sh"`),
            on("Dot", `if true; then . ~/guard.sh; fi`),
            on("Eval", `eval "$(cat "$HOME/guard.sh")"`),
            // Each shell sets this one for itself, and the profile sets it anew.
            on(
              "Host",
              `case "$${zsh ? "HOST" : "HOSTNAME"}" in omsago-*) echo "the host refuses" >&2; exit 2 ;; esac`,
            ),
            on("Line", `echo "the whole line refuses" >&2; exit 2`, { args: [] }),
            on("Short", "alias_deny", { args: [] }),
            on("Spaced", "~/bin/spaced hook", { args: [] }),
            on("Libraries", `"${process.execPath}" "$HOME/libraries.js"`),
            on("Moving", "moving-hook"),
            on("Args", "~/bin/args-hook", {
              args: [...plainArguments, "in ${CLAUDE_PROJECT_DIR}/src"],
            }),
            on("Stuck", "sleep 60", { timeout: 1 }),
            on("Huge", "slow-hook", { timeout: 3_000_000 }),
            on("Zero", "slow-hook", { timeout: 0 }),
            on("Negative", "slow-hook", { timeout: -1 }),
            on("Text", "slow-hook", { timeout: "1" }),
            // The second command names a function of the profile, so it runs in the login shell.
            on("Settings", "env-hook settings-direct"),
            on("Settings", "profile_check && env-hook settings-login"),
            on("Umask", `umask > "$HOME/umask"`),
          ],
          PostToolUse: [on("Counted", "count-hook after"), on("Held", "held-hook")],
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

  process.env["HOST_REMOVED"] = "omsago-host-value";
  process.env["HOST_KEPT"] = "omsago-host-value";
  const main = await open("main");
  const quoted = await open("it's here");
  const sequential = await logins(async () => {
    for (let turn = 0; turn < 4; turn += 1) await call(main);
  });
  const parallel = await logins(() => atOnce(main));
  const elsewhere = await logins(() => atOnce(quoted));
  const runs = (await lines("runs")).length;

  const environments: Record<string, { direct: string[]; login: string[] }> = {};
  for (const source of ["settings", "plugin"]) {
    assert.equal(await main.before(source), null);
    const [direct = [], login = []] = await Promise.all(
      [`${source}-direct`, `${source}-login`].map((name) => variables(name)),
    );
    environments[source] = { direct, login };
  }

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
    "again",
    "aliased",
    "replaced",
    "builtin",
    "escaped",
    "signed",
    "login",
    "source",
    "dot",
    "eval",
    "host",
    "line",
    "short",
    "spaced",
    "moving",
  ])
    refusals[tool] = await main.before(tool);
  // The profile names another directory from now on, as after the upgrade of a tool on its PATH.
  await rename(inHome("before/moving-hook"), inHome("after/moving-hook"));
  await writeFile(inHome("current"), "after");
  refusals["moved"] = await main.before("moving");

  assert.equal(await quoted.before("args"), null);
  const since = performance.now();
  assert.equal(await main.before("stuck"), null);
  const stuckSeconds = (performance.now() - since) / 1000;
  const timeouts: Record<string, string | null> = {};
  for (const tool of ["huge", "zero", "negative", "text"]) timeouts[tool] = await main.before(tool);

  const profiles: Record<string, string | null> = {};
  for (const [name, tool] of [
    ["noisy", "json"],
    ["exits", "exit"],
    ["pathless", "exit"],
    ["private", "json"],
    ["libraries", "libraries"],
    ["exports", "exported"],
  ] as const) {
    const odd = await open(name);
    profiles[name] = await odd.before(tool);
    if (name === "private") assert.equal(await odd.before("umask"), null);
  }

  // Another call of the session comes and goes while the first one's hook still runs.
  const held = main.after("held");
  await readFile(inHome("ready"));
  await main.after("counted");
  await writeFile(inHome("release"), "go\n");
  await held;

  const log = await readFile(join(tmpdir(), "oh-my-opencode.log"), "utf8");
  return {
    zsh,
    logins: { sequential, parallel, elsewhere },
    runs,
    refusals,
    arguments: {
      sent: [...plainArguments, `in ${quoted.directory}/src`],
      received: await entries("args"),
    },
    stuckSeconds,
    timeouts,
    environments,
    profiles,
    umask: Number.parseInt((await lines("umask")).join(""), 8),
    transcripts: {
      held: (await lines("transcript")).join(""),
      left: (await readdir(tmpdir())).filter((name) => name.startsWith("opencode-transcript")),
      failures: log.split("[transcript] failed").length - 1,
    },
    leaks: ["omsago-profile-value", "omsago-host-value"].filter((value) => log.includes(value)),
  };
});
