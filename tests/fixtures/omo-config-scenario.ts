import { plugin } from "bun";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { omoRuntime } from "./omo-install.js";

const runtime = omoRuntime();

// OmO's bundle keeps its config reader, its default task wait, its notice text and how long it
// ignores a new task's idle to itself, so the test exposes them as Bun loads the bundle.
plugin({
  name: "omo-config-reader",
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${RegExp.escape(runtime)}$`) }, async ({ path }) => ({
      contents: `${await Bun.file(path).text()}\nexport { validatePluginConfig as omsagoReadConfig, TASK_TTL_MS as omsagoTaskTtlMs, buildBackgroundTaskNotificationText as omsagoNoticeText, MIN_IDLE_TIME_MS as omsagoMinIdleMs, buildNativeAgentPrompt as omsagoNativePrompt };`,
      loader: "js",
    }));
  },
});

const cases = z
  .array(z.object({ directory: z.string(), env: z.record(z.string(), z.string()) }))
  .parse(JSON.parse(await Bun.stdin.text()));
const omo: unknown = await import(pathToFileURL(runtime).href);
const read: unknown = Reflect.get(Object(omo), "omsagoReadConfig");
if (typeof read !== "function") throw new Error("OmO's bundle has no validatePluginConfig");
const taskTtlMs: unknown = Reflect.get(Object(omo), "omsagoTaskTtlMs");
if (typeof taskTtlMs !== "number") throw new Error("OmO's bundle has no TASK_TTL_MS");
const noticeText: unknown = Reflect.get(Object(omo), "omsagoNoticeText");
if (typeof noticeText !== "function")
  throw new Error("OmO's bundle has no buildBackgroundTaskNotificationText");
const minIdleMs: unknown = Reflect.get(Object(omo), "omsagoMinIdleMs");
if (typeof minIdleMs !== "number") throw new Error("OmO's bundle has no MIN_IDLE_TIME_MS");
const nativePrompt: unknown = Reflect.get(Object(omo), "omsagoNativePrompt");
if (typeof nativePrompt !== "function")
  throw new Error("OmO's bundle has no buildNativeAgentPrompt");
const omoPlugin: unknown = Reflect.get(Object(omo), "omoPlugin");
if (typeof omoPlugin !== "function") throw new Error("OmO's bundle has no omoPlugin");
const toolSnippets = {
  patch: "Apply a patch.",
  edit: "Edit a file.",
  write: "Write a file.",
  grep: "Search content.",
};
const toolPrompt = z
  .string()
  .parse(
    Reflect.apply(nativePrompt, undefined, [
      "openai/gpt-5.4",
      "Fixture agent role.",
      Object.keys(toolSnippets),
      undefined,
      false,
      toolSnippets,
    ]),
  );
const validated = z.object({
  config: z.object({
    disabled_hooks: z.array(z.string()).optional(),
    background_task: z.object({ taskTtlMs: z.number().optional() }).optional(),
    sisyphus_agent: z.object({ tdd: z.boolean().optional() }).optional(),
  }),
});
const reads = cases.map(({ directory, env }) => {
  const { config } = validated.parse(Reflect.apply(read, undefined, [directory, env]));
  return {
    disabledHooks: [...new Set(config.disabled_hooks)].sort(),
    taskTtlMs: config.background_task?.taskTtlMs ?? null,
    tdd: config.sisyphus_agent?.tdd ?? null,
  };
});
// Every notice OmO builds for a task that ended: alone, as the last of its parent's tasks, and as
// the last when some failed, for each status OmO's notifier names.
const statusTexts = {
  completed: "COMPLETED",
  error: "ERROR",
  cancelled: "CANCELLED",
  interrupt: "INTERRUPTED",
} as const;
const statuses = ["completed", "error", "cancelled", "interrupt"] as const;
const task = (status: (typeof statuses)[number]) => ({
  id: `bg_${status}`,
  description: `omsago ${status} task`,
  status,
  ...(status === "completed" ? {} : { error: "omsago failure" }),
});
const notices = statuses.flatMap((status) => {
  const ended = task(status);
  const statusText = statusTexts[status];
  const build = (allComplete: boolean, completedTasks: unknown[]) =>
    z.string().parse(
      Reflect.apply(noticeText, undefined, [
        {
          task: ended,
          duration: "1s",
          statusText,
          allComplete,
          remainingCount: 0,
          completedTasks,
        },
      ]),
    );
  return [build(false, []), build(true, [ended]), build(true, [task("completed"), ended])];
});
// The hooks OmO's factory returns for its default config. A client that answers nothing is enough:
// setup shows one toast and reads no more of the host.
const silent = (): object =>
  new Proxy(() => undefined, {
    get: (_target, key) => (key === "then" ? undefined : silent()),
    apply: async () => ({ data: undefined }),
  });
const directory = mkdtempSync(join(tmpdir(), "omo-hooks-"));
const hooks = z.record(z.string(), z.unknown()).parse(
  await Reflect.apply(omoPlugin, undefined, [
    {
      client: silent(),
      project: {},
      directory,
      worktree: directory,
      serverUrl: new URL("http://127.0.0.1:1"),
      $: silent(),
      skills: { all: () => [], get: async () => undefined, dirs: () => [] },
    },
    {},
  ]),
);
const dispose = hooks["dispose"];
if (typeof dispose === "function") await Reflect.apply(dispose, undefined, []);
console.log(
  JSON.stringify({ taskTtlMs, reads, notices, minIdleMs, toolPrompt, hooks: Object.keys(hooks) }),
);
