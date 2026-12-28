import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// OmO runs every Claude Code hook in a login shell of its own, one after another, so each tool call
// waits for the user's profile once per hook. Claude Code reads no startup file for a hook: it hands
// on the environment it was started with. Here the first hook of a directory reads what the login
// shell sets up, and the hooks after it get that environment from a shell that reads no startup file.
// Exported variables are all that carries over, so a hook that could tell the difference, or that
// does not run this way, keeps its login shell.

type Environment = Readonly<Record<string, string>>;

/** The options of OmO's `executeHookCommand`. */
interface HookOptions {
  /** Runs the command in a login shell; OmO sets it everywhere but on Windows. */
  readonly forceZsh?: boolean;
  readonly allowedEnvVars?: readonly string[];
  readonly pluginRoot?: string;
  readonly timeoutMs?: number | undefined;
  /** Added by omsago's edit of the runner: the shell gets this environment and no startup file. */
  readonly omsagoEnvironment?: Environment;
}

interface HookResult {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

/** OmO's `executeHookCommand`, which owns the process, its output and its timeout. */
type RunCommand = (
  command: string,
  stdin: string,
  cwd: string,
  options: HookOptions,
) => Promise<HookResult>;

/** A hook as the user or a plugin wrote it. OmO passes on what it does not know, unchecked. */
interface CommandHook {
  readonly command: string;
  readonly args?: unknown;
  readonly timeout?: unknown;
}

/** What OmO gives a hook command, in milliseconds. */
const omoTimeoutMs = 30_000;
/** JavaScript's longest timer; a longer one would fire at once. */
const longestTimeoutMs = 2 ** 31 - 1;

/** The hook's own timeout, which Claude Code reads in seconds. */
function timeLimit(timeout: unknown): number | undefined {
  return typeof timeout === "number" && timeout > 0
    ? Math.min(timeout * 1000, longestTimeoutMs)
    : undefined;
}

/**
 * One word of a shell command that stands for `text` as it is. OmO still replaces a `~/` after a
 * space anywhere in the command, so the tilde gets quotes of its own.
 */
function word(text: string): string {
  return `'${text.replaceAll("'", `'"'"'`).replaceAll(/(?<=\s)~/g, `'"~"'`)}'`;
}

/**
 * The command of a hook with `args`, which Claude Code starts without a shell: each argument arrives
 * as written. OmO's placeholders are filled in before the quoting, so a quote in a path ends nothing.
 * A `command` that names no program is a whole shell line, and OmO has always run it as one.
 */
function withArguments(
  command: string,
  args: readonly string[],
  cwd: string,
  pluginRoot: string | undefined,
): string {
  const [line = "", ...rest] = [command, ...args].map((text) =>
    text
      .replaceAll(/\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})/g, () => cwd)
      .replaceAll(
        /\$(?:CLAUDE_PLUGIN_ROOT|\{CLAUDE_PLUGIN_ROOT\})/g,
        (placeholder) => pluginRoot ?? placeholder,
      ),
  );
  // Quotes would keep a plain name from being an alias of the profile.
  const program = /^[\w./-]+$/.test(line) ? line : word(line).replace(/^'~\//, `"$HOME"'/`);
  const start = [program, ...rest.map(word)].join(" ");
  return `if \\command -v ${program} >/dev/null; then ${start}; else eval ${word(line)}; fi`;
}

/** What `OMSAGO_PROBE` is in the shell without startup files, and in no environment of a user's. */
const plainShell = randomUUID();
// Prints what a command of this shell can see: its environment, the names it knows, and then what
// acts without being named, which is only ever compared. A name comes with its kind, because a
// function of the profile can have the name of a program, and with its value or path if the shell
// lists one. The backslashes keep aliases out of it. Bash hands on a function that the profile
// exports, but not what that function uses, so the shell without startup files lists no functions.
const probe = `
\\printf omsago-shell:
\\command env -0 | \\command base64
\\printf .
if [ -n "$ZSH_VERSION" ]; then
  eval '\\builtin print -rl -- function:\${(k)^functions} alias:\${(k)^aliases} alias:\${(k)^galiases} alias:\${(k)^saliases} directory:\${(k)^nameddirs} builtin:\${(k)^builtins} variable:\${(k)^parameters} program:\${(f)^"$(\\builtin hash -f; \\builtin hash)"}'
  \\builtin set
else
  [ "$OMSAGO_PROBE" = ${plainShell} ] || compgen -P function: -A function
  compgen -P alias: -a; compgen -P builtin: -A enabled; compgen -P variable: -v
  (set -o posix; \\builtin set)
fi | \\command base64
\\printf .
set -o
if [ -n "$BASH_VERSION" ]; then shopt; fi
umask; ulimit -a; trap; pwd; \\printf '%s\\n' "$IFS" "$CDPATH"
\\printf omsago-shell.
`;
const probed = /omsago-shell:([^.]*)\.([^.]*)\.(.*)omsago-shell\./s;
/**
 * The name in a listed line, but none for the value of the shell's own `$`, `-` and the like. It ends
 * in front of an `=`, where a program's path begins. A function's name can go on behind one, but a
 * command can write `a=b` as `a\=b` as well. Only an `=` at the start belongs to the name.
 */
const listed = /^(?:[a-z]+:(?<name>=*[^=]*)|(?<name>\w+)=)/;
/** The option that keeps zsh from reading startup files. */
const startOption = /^norcs\s.*$/m;
/** What every shell sets for itself. */
const ownVariables = new Set(["_", "SHLVL", "PPID", "RANDOM", "SECONDS"]);
/**
 * Builtins that bring in what the command does not show, such as a file whose text calls a function
 * of the profile. The same word inside a path or an option is none of them.
 */
const bringsMore = /(?<![\w./-])(?:\.|source|eval|autoload|functions|typeset|declare)(?![\w./-])/;
/**
 * What only a login shell can give a hook. zsh calls these functions by itself, on `cd` and on exit.
 * macOS takes these variables from every shell and from `env`, so none can be read or handed on.
 */
const loginOnly = /^(?:(?:chpwd|zshexit)(?:_functions)?|DYLD_.*)$/;

interface Shell {
  readonly environment: Environment;
  /** What a command can name: `kind:name`, `program:name=path`, and a variable's `name=value`. */
  readonly names: ReadonlySet<string>;
  readonly state: string;
}

function decode(base64: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(base64, "base64"));
}

/** What the probe finds, or undefined when the shell did not get through all of it. */
async function inspect(
  run: RunCommand,
  cwd: string,
  options: HookOptions,
): Promise<Shell | undefined> {
  const { stdout = "" } = await run(probe, "", cwd, options);
  const [, variables = "", names = "", state] = probed.exec(stdout) ?? [];
  const entries = decode(variables);
  // A shell that finds no `env` or `base64` leaves the lists empty.
  if (state === undefined || names === "" || !entries.endsWith("\0")) return undefined;
  const environment: Record<string, string> = {};
  for (const entry of entries.slice(0, -1).split("\0")) {
    const end = entry.indexOf("=");
    const name = entry.slice(0, end);
    if (!ownVariables.has(name)) environment[name] = entry.slice(end + 1);
  }
  return {
    environment,
    names: new Set(decode(names).split("\n").filter(Boolean)),
    state,
  };
}

/** What a hook needs from the login shell in order to run without one. */
interface LoginShell {
  readonly environment: Environment;
  /** Finds in a command what is not the same in both shells, or may not be. */
  readonly differing: RegExp;
  /** The commands that turned out to need the login shell. */
  readonly needed: Set<string>;
}

/**
 * Reads the login shell, then a shell without startup files in the same environment, and compares
 * them. Undefined when the login shell cannot be read or does more than a hook's command can name,
 * such as setting a umask or a trap: every hook then keeps its login shell.
 */
async function readLoginShell(
  run: RunCommand,
  cwd: string,
  options: HookOptions,
): Promise<LoginShell | undefined> {
  const login = await inspect(run, cwd, options);
  if (login === undefined) return undefined;
  // Tells the probe which shell this is. Only a runner that knows of `omsagoEnvironment` hands it on.
  const given = { ...login.environment, OMSAGO_PROBE: plainShell };
  const plain = await inspect(run, cwd, { ...options, omsagoEnvironment: given });
  if (
    plain === undefined ||
    plain.state.replace(startOption, "") !== login.state.replace(startOption, "") ||
    !isDeepStrictEqual(plain.environment, given)
  )
    return undefined;
  const differing = [...login.names.symmetricDifference(plain.names)]
    .map((line) => listed.exec(line)?.groups?.["name"] ?? "")
    .filter((name) => name !== "" && !ownVariables.has(name));
  if (differing.some((name) => loginOnly.test(name))) return undefined;
  const named = differing.map((name) => String.raw`(?<!\w)${RegExp.escape(name)}(?!\w)`);
  return {
    environment: login.environment,
    differing: new RegExp([bringsMore.source, ...named].join("|")),
    needed: new Set(),
  };
}

/** An edit of the profile, or of a file it reads, reaches hooks within this time. */
const lifetimeMs = 10 * 60_000;
const mostShells = 64;
// This module is imported by OmO's runtime, which every location of the process shares.
const shells = new Map<
  string,
  { readonly until: number; readonly shell: Promise<LoginShell | undefined> }
>();

/** The login shell for all it is given, read once for the hooks that ask at the same time. */
function loginShell(
  run: RunCommand,
  cwd: string,
  options: HookOptions,
): Promise<LoginShell | undefined> {
  const key = JSON.stringify([cwd, options, process.env]);
  const known = shells.get(key);
  if (known !== undefined && Date.now() < known.until) return known.shell;
  // What keeps a probe from starting is reported by the hook that then runs without its result.
  const shell = readLoginShell(run, cwd, options).catch(() => undefined);
  shells.delete(key);
  shells.set(key, { until: Date.now() + lifetimeMs, shell });
  const [oldest] = shells.keys();
  if (shells.size > mostShells && oldest !== undefined) shells.delete(oldest);
  return shell;
}

/**
 * Runs one Claude Code hook through OmO's own runner. omsago's edit of `dispatchHook` calls it in
 * place of that runner, with the hook's `args` and `timeout`, which OmO drops.
 */
export async function runClaudeHook(
  run: RunCommand,
  hook: CommandHook,
  stdin: string,
  cwd: string,
  options: HookOptions,
): Promise<HookResult> {
  const timeoutMs = timeLimit(hook.timeout);
  if (options.forceZsh !== true) return run(hook.command, stdin, cwd, { ...options, timeoutMs });
  const args = Array.isArray(hook.args) ? hook.args.map(String) : undefined;
  const command =
    args === undefined ? hook.command : withArguments(hook.command, args, cwd, options.pluginRoot);
  const shell = await loginShell(run, cwd, options);
  if (shell !== undefined && !shell.needed.has(command) && !shell.differing.test(hook.command)) {
    const result = await run(command, stdin, cwd, {
      ...options,
      omsagoEnvironment: shell.environment,
      timeoutMs,
    });
    // The shell could not find or start something. The login shell may know better by now, as when a
    // tool moved with its upgrade, and a hook that is there to refuse a call must not go missing.
    if (result.exitCode !== 126 && result.exitCode !== 127) return result;
    shell.needed.add(command);
  }
  // The login shell's own start counts against this limit, so it is never below OmO's.
  return run(command, stdin, cwd, {
    ...options,
    timeoutMs: timeoutMs === undefined ? undefined : Math.max(timeoutMs, omoTimeoutMs),
  });
}
