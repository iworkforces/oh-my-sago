import { plugin } from "bun";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { z } from "zod";
import { BridgeError, errorResponse } from "../../src/client/errors.js";
import { omoClient } from "../../src/omo-client.js";
import { omoRuntime } from "./omo-install.js";

const runtime = omoRuntime();

// OmO's bundle keeps its config reader, its default task wait, its notice text, how long it
// ignores a new task's idle to itself, its idle dispatcher and its check for stale tasks, so the
// test exposes them as Bun loads the bundle.
plugin({
  name: "omo-config-reader",
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${RegExp.escape(runtime)}$`) }, async ({ path }) => ({
      contents: `${await Bun.file(path).text()}\nexport { validatePluginConfig as omsagoReadConfig, TASK_TTL_MS as omsagoTaskTtlMs, buildBackgroundTaskNotificationText as omsagoNoticeText, MIN_IDLE_TIME_MS as omsagoMinIdleMs, buildNativeAgentPrompt as omsagoNativePrompt, dispatchInternalPrompt as omsagoDispatch, checkAndInterruptStaleTasks as omsagoStaleTasks };`,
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
const dispatchPrompt: unknown = Reflect.get(Object(omo), "omsagoDispatch");
if (typeof dispatchPrompt !== "function")
  throw new Error("OmO's bundle has no dispatchInternalPrompt");
const staleTasks: unknown = Reflect.get(Object(omo), "omsagoStaleTasks");
if (typeof staleTasks !== "function")
  throw new Error("OmO's bundle has no checkAndInterruptStaleTasks");
const omoPlugin: unknown = Reflect.get(Object(omo), "omoPlugin");
if (typeof omoPlugin !== "function") throw new Error("OmO's bundle has no omoPlugin");
const nativeFrame = (toolSnippets: Readonly<Record<string, string>>) =>
  z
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
const toolPrompt = nativeFrame({
  patch: "Apply a patch.",
  edit: "Edit a file.",
  write: "Write a file.",
  grep: "Search content.",
});
// OmO routes edits to `apply_patch` when it has the tool, and adds its inspection, search and
// re-read advice for `read`, `grep` and a patch.
const patchPrompt = nativeFrame({
  apply_patch: "Apply a patch.",
  read: "Read a file.",
  grep: "Search content.",
});
const validated = z.object({
  config: z.object({
    disabled_hooks: z.array(z.string()).optional(),
    background_task: z.object({ taskTtlMs: z.number().optional() }).optional(),
    sisyphus_agent: z.object({ tdd: z.boolean().optional() }).optional(),
    agents: z
      .record(
        z.string(),
        z.object({
          tools: z.record(z.string(), z.boolean()).optional(),
          permission: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .optional(),
  }),
});
const reads = cases.map(({ directory, env }) => {
  const { config } = validated.parse(Reflect.apply(read, undefined, [directory, env]));
  return {
    disabledHooks: [...new Set(config.disabled_hooks)].sort(),
    taskTtlMs: config.background_task?.taskTtlMs ?? null,
    tdd: config.sisyphus_agent?.tdd ?? null,
    // OmO turns an agent's `tools` into permissions, which its own `permission` then overrides.
    agents: Object.fromEntries(
      Object.entries(config.agents ?? {}).map(([name, { tools = {}, permission }]) => [
        name,
        {
          ...Object.fromEntries(
            Object.entries(tools).map(([tool, enabled]) => [tool, enabled ? "allow" : "deny"]),
          ),
          ...permission,
        },
      ]),
    ),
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
// How OmO's idle dispatcher reads what a bridge answers a prompt, sent through the SDK as the
// bridge builds it and through the client omsago hands OmO. A stand-in bridge answers and counts
// what reaches it, and each case runs in a session of its own, so no dispatch coalesces with
// another.
interface BridgeAnswer {
  readonly mode: "async" | "sync";
  readonly answer: () => Response;
}
const refusal = (status: number, message: string) => () =>
  errorResponse(new BridgeError(status, message));
const bridgeAnswers: Readonly<Record<string, BridgeAnswer>> = {
  malformed: { mode: "async", answer: refusal(400, "Invalid prompt body") },
  "unknown model": { mode: "async", answer: refusal(404, "Unknown model omsago-test/missing") },
  admitted: { mode: "async", answer: () => new Response(null, { status: 204 }) },
  completed: {
    mode: "sync",
    answer: () => Response.json({ info: { id: "msg_reply" }, parts: [] }),
  },
  "refused reply": { mode: "sync", answer: refusal(404, "Unknown model omsago-test/missing") },
};
const dispatchResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("dispatched"),
    response: z.object({
      response: z.object({ status: z.number() }),
      data: z.object({ info: z.object({ id: z.string() }).optional() }).optional(),
    }),
  }),
  z.object({ status: z.literal("failed"), error: z.instanceof(Error) }),
]);
const failureCause = z.object({ status: z.number() });
const dispatches: Record<string, Record<string, unknown>> = {};
for (const kind of ["ordinary", "omo"] as const) {
  const outcomes: Record<string, unknown> = {};
  dispatches[kind] = outcomes;
  for (const [name, { mode, answer }] of Object.entries(bridgeAnswers)) {
    let sent = 0;
    const sdk = createOpencodeClient({
      baseUrl: "http://omsago.invalid",
      fetch: () => {
        sent += 1;
        return Promise.resolve(answer());
      },
    });
    const sessionID = `ses_${kind}_${name.replaceAll(" ", "_")}`;
    const result = dispatchResult.parse(
      await Reflect.apply(dispatchPrompt, undefined, [
        {
          mode,
          client: kind === "omo" ? omoClient(sdk) : sdk,
          sessionID,
          input: { path: { id: sessionID }, body: { parts: [{ type: "text", text: name }] } },
          source: "omsago-dispatch-probe",
          settleMs: 0,
          queueBehavior: "defer",
          checkStatus: false,
          checkToolState: false,
          postDispatchHoldMs: 0,
          semanticDedupeHoldMs: 0,
        },
      ]),
    );
    outcomes[name] =
      result.status === "failed"
        ? {
            status: result.status,
            sent,
            failure: {
              message: result.error.message,
              status: failureCause.safeParse(result.error.cause).data?.status ?? null,
            },
          }
        : {
            status: result.status,
            sent,
            http: result.response.response.status,
            reply: result.response.data?.info?.id,
          };
  }
}
// What OmO's check for stale background tasks does with a task that reported nothing for an hour
// while its session is busy, by when the bridge says the session last changed.
const staleChecks: Record<string, Record<string, unknown>> = {};
const now = Date.now();
const hourAgo = now - 60 * 60_000;
for (const kind of ["ordinary", "omo"] as const) {
  const outcomes: Record<string, unknown> = {};
  staleChecks[kind] = outcomes;
  for (const [name, updated] of Object.entries({ silent: hourAgo, active: now })) {
    const sessionID = `ses_${kind}_${name}`;
    const requests: string[] = [];
    const sdk = createOpencodeClient({
      baseUrl: "http://omsago.invalid",
      fetch: (request: Request) => {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return Promise.resolve(
          Response.json(request.method === "GET" ? { id: sessionID, time: { updated } } : false),
        );
      },
    });
    const running = {
      id: `bg_${name}`,
      status: "running",
      sessionId: sessionID,
      startedAt: new Date(hourAgo),
      progress: { toolCalls: 1, lastUpdate: new Date(hourAgo) },
      concurrencyKey: "fixture",
    };
    let [released, notified] = [0, 0];
    await Reflect.apply(staleTasks, undefined, [
      {
        tasks: [running],
        client: kind === "omo" ? omoClient(sdk) : sdk,
        directory: "/omsago",
        concurrencyManager: { release: () => (released += 1) },
        notifyParentSession: async () => (notified += 1),
        sessionStatuses: { [sessionID]: { type: "busy" } },
        onTaskInterrupted: () => undefined,
      },
    ]);
    outcomes[name] = { status: running.status, requests, released, notified };
  }
}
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
  JSON.stringify({
    taskTtlMs,
    reads,
    notices,
    minIdleMs,
    toolPrompt,
    patchPrompt,
    dispatches,
    staleChecks,
    hooks: Object.keys(hooks),
  }),
);
