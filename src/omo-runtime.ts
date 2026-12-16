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
/** Exported by the runtime only once it carries the change, which the import below checks. */
const adapted = "omsagoWaitingTasksKeepWaiting";

function stillAges(why: string): void {
  warnOnce(
    "drift",
    "contract\nbackground task queue",
    `omsago: OmO's background task queue does not match what this build expects (${why}). A task waiting for a concurrency slot can time out after the task TTL, 30 minutes by default.`,
  );
}

/**
 * Imports OmO and returns its plugin factory with waiting tasks exempt from its poller's timeout.
 * Bun hands the runtime's source to a loader that edits the one line, so nothing outside the
 * runtime file changes: not the TTL, the clock, the registry, cancellation or the slot count. The
 * loader is registered once per runtime path across every setup and reload, since Bun's plugins
 * and module cache are process-wide, and it holds no source afterwards.
 */
export async function loadOmo(): Promise<typeof omoPlugin> {
  const runtime = omoRuntime();
  const registered = Symbol.for(`omsago.omo-runtime.waiting-tasks.v1\n${runtime}`);
  if (Reflect.get(globalThis, registered) !== true) {
    plugin({
      name: "omsago-omo-waiting-tasks",
      setup(build) {
        build.onLoad({ filter: new RegExp(`^${RegExp.escape(runtime)}$`) }, async ({ path }) => {
          const source = await Bun.file(path).text();
          const at = source.indexOf(queuedAges);
          // Bun requires a result, so a runtime that changed is handed back as it was read.
          if (at < 0 || source.lastIndexOf(queuedAges) !== at) {
            stillAges("its poller no longer has the expected line");
            return { contents: source, loader: "js" };
          }
          return {
            contents: `${source.slice(0, at)}${waitingSkipped}${source.slice(at + queuedAges.length)}\nexport const ${adapted} = true;`,
            loader: "js",
          };
        });
      },
    });
    Reflect.set(globalThis, registered, true);
  }
  const omo = await import("oh-my-opencode");
  const marked: unknown = Reflect.get(omo, adapted);
  if (marked !== true) stillAges("OmO was loaded before omsago could adapt it");
  return omo.omoPlugin;
}
