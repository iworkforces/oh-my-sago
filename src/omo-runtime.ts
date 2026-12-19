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

/** One line of OmO's runtime that omsago replaces in memory. */
interface Change {
  /** The line as OmO writes it, which has to be there exactly once. */
  readonly line: string;
  readonly replacement: string;
  /** Exported by the runtime only once it carries the change, which the import below checks. */
  readonly marker: string;
  /** What `drifted` says when the line is not there. */
  readonly missing: string;
  /** Says once that OmO does not match what this build expects, and why. */
  readonly drifted: (why: string) => void;
}

const changes: readonly Change[] = [
  {
    line: queuedAges,
    replacement: waitingSkipped,
    marker: "omsagoWaitingTasksKeepWaiting",
    missing: "its poller no longer has the expected line",
    drifted: (why) => {
      warnOnce(
        "drift",
        "contract\nbackground task queue",
        `omsago: OmO's background task queue does not match what this build expects (${why}). A task waiting for a concurrency slot can time out after the task TTL, 30 minutes by default.`,
      );
    },
  },
  {
    line: tmuxConfigBuilt,
    replacement: tmuxConfigPassed,
    marker: "omsagoTmuxConfigPassesThrough",
    missing: "its tmux setup no longer has the expected line",
    drifted: (why) => {
      warnOnce(
        "drift",
        "contract\ntmux panes",
        `omsago: OmO's tmux panes do not match what this build expects (${why}). With tmux enabled, OmO can open and replace panes that attach to an address omsago cannot serve.`,
      );
    },
  },
];

/**
 * Imports OmO and returns its plugin factory with waiting tasks exempt from its poller's timeout and
 * its tmux config open to omsago. Bun hands the runtime's source to a loader that edits one line
 * each, so nothing outside the runtime file changes: not the TTL, the clock, the registry,
 * cancellation or the slot count. The loader is registered once per runtime path across every setup
 * and reload, since Bun's plugins and module cache are process-wide, and it holds no source
 * afterwards.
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
            markers += `\nexport const ${change.marker} = true;`;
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
