import { plugin } from "bun";
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { omoPlugin } from "oh-my-opencode";
import { warnOnce } from "./drift.js";

/** What a wrapper package of OmO's runtime says near its top: it only re-exports the runtime. */
const wrapperExport = /^export\s+\*\s+from\s+["']oh-my-opencode["']/m;

function head(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(4096);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
  } finally {
    closeSync(fd);
  }
}

/** Resolve the runtime from the selected public package, including npm's wrapper layout. */
export function omoRuntime(): string {
  const entry = realpathSync(Bun.resolveSync("oh-my-opencode", import.meta.dir));
  return wrapperExport.test(head(entry))
    ? realpathSync(Bun.resolveSync("oh-my-opencode", dirname(entry)))
    : entry;
}

// OmO's poller ages a task out by the time since it was queued while it waits for a concurrency
// slot, and by the time since its last activity once it runs. A waiting task has no activity, so
// behind a full slot it fails after the task TTL with "Task timed out while queued". This one line
// is the only place the two differ; a waiting task now waits, and every other task ages as before.
const queuedAges = `const timestamp = task.status === "pending" ? task.queuedAt?.getTime() : lastActivity ?? task.startedAt?.getTime();`;
const waitingSkipped = `if (task.status === "pending") continue; const timestamp = lastActivity ?? task.startedAt?.getTime();`;

/** The property of OmO's plugin input that its tmux config passes through, when the input has it. */
export const tmuxConfigHook = "omsagoTmuxConfig";

// OmO's tmux pane manager opens a pane for each child session and later replaces it with
// `opencode attach <serverUrl>`. Given a server URL and its tmux integration on, OmO also marks that
// server as running in its own process and skips the health check that would stop the attach, so the
// panes would attach to omsago's `serverUrl`, a listener that answers 404 to everything. OmO builds
// the manager's config on this one line, which now passes the config through the input's hook, so
// omsago can turn the manager off. Nothing else of OmO's tmux code changes: its `interactive_bash`
// tool and its availability check read the config as the user wrote it.
const tmuxConfigBuilt = "const tmuxConfig = deps.createRuntimeTmuxConfig(pluginConfig);";
const tmuxConfigPassed = `const tmuxConfig = (input.${tmuxConfigHook} ?? ((config) => config))(deps.createRuntimeTmuxConfig(pluginConfig));`;

// OmO keeps its read-only agents from editing by switching the edit tools off in every child it
// starts or continues, and it looks those switches up by role. It registers an agent under a display
// name though, such as "Metis - Plan Consultant" or one from the user's config, and finds nothing
// under that. The agent's own denial does not make up for it: OpenCode places a user's rules after
// it, so one that allows everything let Metis, Momus and any renamed agent edit the project. The
// lookup now turns the name into its role: with OmO's own table, and for a name the user chose with
// a note taken where OmO registers it, since OmO keeps no record of its own.
const agentRestrictions = [
  {
    marker: "omsagoRestrictionsFollowRoles",
    line: "const agentRestrictions = AGENT_RESTRICTIONS[stripped] ?? Object.entries(AGENT_RESTRICTIONS).find(([key]) => key.toLowerCase() === stripped.toLowerCase())?.[1] ?? {};",
    replacement:
      "const role = getAgentConfigKey(stripped); const agentRestrictions = AGENT_RESTRICTIONS[getAgentToolRestrictions.omsagoRoles?.get(role) ?? role] ?? {};",
    missing: "its lookup of an agent's restrictions no longer has the expected line",
  },
  {
    marker: "omsagoRenamedRolesAreNoted",
    line: "registerAgentName(configKey);",
    replacement:
      "registerAgentName(configKey); (getAgentToolRestrictions.omsagoRoles ??= new Map()).set(getAgentConfigKey(displayName), configKey.toLowerCase());",
    missing: "its registration of renamed agents no longer has the expected line",
  },
] as const;

// OmO's ultrawork text tells Sisyphus to have larger work reviewed, and a user's
// `default_mode.ultrawork` puts that text in every request. OmO words this reviewer gate once per
// model family: the default one spells out a `task` call with a category, which runs
// Sisyphus-Junior, and the others name nobody. Sisyphus's own prompt sends the review of finished
// work to Oracle, so which of the two ran depended on the text the model followed. Each gate now
// names Oracle, and keeps the category for a setup without it. Everything else of a gate, such as
// what triggers it and what the reviewer is handed, stays as OmO words it. These lines are template
// source, hence the escaped backticks.
const oracleTask = String.raw`\`task(subagent_type="oracle", ...)\``;
const oracleOnly = String.raw`Do not send the review to a \`category\`, which runs Sisyphus-Junior; only if the oracle agent is unavailable, use \`category="deep"\` instead of \`subagent_type\`.`;
const reviewerGates = [
  {
    family: "default",
    marker: "omsagoDefaultGateNamesOracle",
    line: String.raw`1. Spawn a reviewer via \`task(category="deep", load_skills=[...], run_in_background=false, prompt="<goal + scenarios + evidence + diff + notepad path>")\` or choose a reviewer by \`subagent_type\` instead of \`category\`.`,
    replacement: String.raw`1. Spawn Oracle as the reviewer via \`task(subagent_type="oracle", load_skills=[...], run_in_background=false, prompt="<goal + scenarios + evidence + diff + notepad path>")\`. ${oracleOnly}`,
  },
  {
    family: "GPT",
    marker: "omsagoGptGateNamesOracle",
    line: String.raw`Spawn a high-rigor reviewer via \`task\` with goal + scenarios + evidence + diff.`,
    replacement: `Spawn Oracle as the reviewer via ${oracleTask} with goal + scenarios + evidence + diff. ${oracleOnly}`,
  },
  {
    family: "Gemini",
    marker: "omsagoGeminiGateNamesOracle",
    line: String.raw`Spawn a high-rigor reviewer via \`task\` with: goal, scenarios, evidence paths, full diff, notepad path.`,
    replacement: `Spawn Oracle as the reviewer via ${oracleTask} with: goal, scenarios, evidence paths, full diff, notepad path. ${oracleOnly}`,
  },
  {
    family: "GLM",
    marker: "omsagoGlmGateNamesOracle",
    line: "Use a high-rigor reviewer when the task touches 3+ files,",
    replacement: `The reviewer is Oracle, via ${oracleTask}. ${oracleOnly} Use it when the task touches 3+ files,`,
  },
] as const;

// OmO runs each Claude Code hook in a login shell of its own and drops the hook's `args` and
// `timeout`. All five of its hook events hand a command to its runner on the first of these lines,
// which now hands it to `runClaudeHook`. The runner picks the hook's environment on the second: when
// it is given one, it now takes that and leaves out the startup files. Both happen there, so the
// files are never left out without the environment that stands in for them. The shell stays a login
// shell, which a hook can ask for. It also keeps bash from reading `~/.bashrc`, as any other bash does
// for a command whose input is a socket, and a hook's is one.
const claudeHooks = [
  {
    marker: "omsagoRunsClaudeHooks",
    line: "return executeHookCommand(hook.command, stdinJson, cwd, options);",
    replacement: "return omsagoRunClaudeHook(executeHookCommand, hook, stdinJson, cwd, options);",
    imports: `import { runClaudeHook as omsagoRunClaudeHook } from ${JSON.stringify(Bun.resolveSync("./claude-hooks.js", import.meta.dir))};`,
    missing: "its dispatch of a hook command no longer has the expected line",
  },
  {
    marker: "omsagoHooksTakeAnEnvironment",
    line: "if (options?.allowedEnvVars) {",
    replacement: String.raw`if (options?.omsagoEnvironment) { env = { ...options.omsagoEnvironment }; finalCommand = finalCommand.replace(/^(\S+\/zsh) -lc /, "$1 -flc ").replace(/^(\S+\/bash) -lc /, "$1 --noprofile -lc "); } else if (options?.allowedEnvVars) {`,
    missing: "its choice of a hook's environment no longer has the expected line",
  },
] as const;

// OmO writes a session's transcript to a file for the hooks after a tool call and deletes it once
// they are done. On this line it also notes the file with the session, and the session's next call
// deletes the noted file first, so of two calls at once the later one took away the transcript that
// the other's hook was reading. Each call still deletes its own file.
const transcriptNoted = "cacheEntry.tempPath = tempPath;";
const transcriptLeft = "cacheEntry.tempPath = null;";

// OmO looks for a user's skills in fixed folders, such as `~/.config/opencode/skills`, and shows an
// error for each one that is not there, on every start. Nobody has to have them, so only a folder that
// is there and cannot be read is an error, a dangling link included. OmO's own skills, the folders a
// config names and a project's come through here too, and a missing one of those is still reported.
const skillFolderFailed = "reportSkillLoadError(error, discovered, options.onDiagnostic);";
const absentFolderIgnored = `if (error?.code !== "ENOENT" || !["user", "opencode"].includes(options.scope) || omsagoLstat(discovered, { throwIfNoEntry: false })) ${skillFolderFailed}`;

// OmO tells the model to correct its JSON and send a call again when the call's result reads like a
// JSON error. OpenCode never runs a call whose arguments it cannot parse and tells the model so
// itself, so OmO only sees results of calls that did run, such as a script that prints a log. This
// set holds the tools whose results OmO leaves alone, which now is every tool.
const jsonReminderSkips = "var JSON_ERROR_EXCLUDED_TOOLS = new Set(JSON_ERROR_TOOL_EXCLUDE_LIST);";
const jsonReminderOff = "var JSON_ERROR_EXCLUDED_TOOLS = { has: () => true };";

/** One line of OmO's runtime that omsago replaces in memory. */
interface Change {
  /** The line as OmO writes it, which has to be there exactly once. */
  readonly line: string;
  readonly replacement: string;
  /** The import statement the replacement needs. */
  readonly imports?: string;
  /** Exported by the runtime only once it carries the change, which the import below checks. */
  readonly marker: string;
  /** What `drifted` says when the line is not there. */
  readonly missing: string;
  /** Says once that OmO does not match what this build expects, and why. */
  readonly drifted: (why: string) => void;
}

/** Says once that a part of OmO is not what this build expects, and what can happen because of it. */
function drift(
  part: string,
  mismatch: "does not match" | "do not match",
  effect: string,
): (why: string) => void {
  return (why) => {
    warnOnce(
      "drift",
      `contract\n${part}`,
      `omsago: OmO's ${part} ${mismatch} what this build expects (${why}). ${effect}`,
    );
  };
}

const changes: readonly Change[] = [
  {
    line: queuedAges,
    replacement: waitingSkipped,
    marker: "omsagoWaitingTasksKeepWaiting",
    missing: "its poller no longer has the expected line",
    drifted: drift(
      "background task queue",
      "does not match",
      "A task waiting for a concurrency slot can time out after the task TTL, 30 minutes by default.",
    ),
  },
  {
    line: tmuxConfigBuilt,
    replacement: tmuxConfigPassed,
    marker: "omsagoTmuxConfigPassesThrough",
    missing: "its tmux setup no longer has the expected line",
    drifted: drift(
      "tmux panes",
      "do not match",
      "With tmux enabled, OmO can open and replace panes that attach to an address omsago cannot serve.",
    ),
  },
  ...agentRestrictions.map((change) => ({
    ...change,
    drifted: drift(
      "agent restrictions",
      "do not match",
      "With a rule that allows every edit, Metis, Momus or a renamed read-only agent can change project files.",
    ),
  })),
  ...reviewerGates.map(({ family, marker, line, replacement }) => ({
    line,
    replacement,
    marker,
    missing: `its ${family} ultrawork text no longer has the expected line`,
    drifted: drift(
      "reviewer gate",
      "does not match",
      "Sisyphus can send a review to a category, which runs Sisyphus-Junior, instead of Oracle.",
    ),
  })),
  {
    line: transcriptNoted,
    replacement: transcriptLeft,
    marker: "omsagoTranscriptsStay",
    missing: "its transcript cache no longer has the expected line",
    drifted: drift(
      "hook transcripts",
      "do not match",
      "Of two tool calls at once, one can delete the transcript that the other's PostToolUse hook is reading.",
    ),
  },
  {
    line: skillFolderFailed,
    replacement: absentFolderIgnored,
    imports: 'import { lstatSync as omsagoLstat } from "node:fs";',
    marker: "omsagoAbsentSkillFoldersAreFine",
    missing: "its report of a skill folder no longer has the expected line",
    drifted: drift(
      "skill folders",
      "do not match",
      "OmO can show an error for an optional skill folder that does not exist.",
    ),
  },
  {
    line: jsonReminderSkips,
    replacement: jsonReminderOff,
    marker: "omsagoNoJsonReminder",
    missing: "its list of tools without a reminder no longer has the expected line",
    drifted: drift(
      "JSON reminder",
      "does not match",
      "OmO can tell the model to send a call again because its result mentions invalid JSON.",
    ),
  },
  ...claudeHooks.map((change) => ({
    ...change,
    drifted: drift(
      "Claude Code hooks",
      "do not match",
      "Every hook starts a login shell, which slows each tool call, and can lose its args and timeout.",
    ),
  })),
];

/**
 * Imports OmO with each of `changes` made to it and returns its plugin factory. Bun hands the
 * runtime's source to a loader that edits one line each, so nothing else of OmO changes: not the TTL,
 * the clock, the registry, cancellation or the slot count. The loader is registered once per runtime
 * path across every setup and reload, since Bun's plugins and module cache are process-wide, and it
 * holds no source afterwards.
 */
export async function loadOmo(): Promise<typeof omoPlugin> {
  const runtime = omoRuntime();
  const registered = Symbol.for(`omsago.omo-runtime.changes.v1\n${runtime}`);
  if (Reflect.get(globalThis, registered) !== true) {
    plugin({
      name: "omsago-omo-runtime",
      setup(build) {
        build.onLoad({ filter: new RegExp(`^${RegExp.escape(runtime)}$`) }, async ({ path }) => {
          let source = await Bun.file(path).text();
          let markers = "";
          for (const change of changes) {
            const at = source.indexOf(change.line);
            // Bun requires a result, so a runtime that changed is handed back as it was read.
            if (at < 0 || source.lastIndexOf(change.line) !== at) {
              change.drifted(change.missing);
              continue;
            }
            source = `${source.slice(0, at)}${change.replacement}${source.slice(at + change.line.length)}`;
            markers += `\n${change.imports ?? ""}\nexport const ${change.marker} = true;`;
          }
          return { contents: `${source}${markers}`, loader: "js" };
        });
      },
    });
    Reflect.set(globalThis, registered, true);
  }
  const omo = await import("oh-my-opencode");
  for (const change of changes) {
    const marked: unknown = Reflect.get(omo, change.marker);
    if (marked !== true) change.drifted("OmO was loaded before omsago could adapt it");
  }
  return omo.omoPlugin;
}
