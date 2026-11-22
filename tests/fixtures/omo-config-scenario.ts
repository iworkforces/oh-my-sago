import { plugin } from "bun";
import { z } from "zod";

// OmO's bundle keeps its config reader and its default task wait to itself, so the test exposes
// them as Bun loads the bundle.
plugin({
  name: "omo-config-reader",
  setup(build) {
    build.onLoad({ filter: /oh-my-openagent[\\/]dist[\\/]index\.js$/ }, async ({ path }) => ({
      contents: `${await Bun.file(path).text()}\nexport { validatePluginConfig as omsagoReadConfig, TASK_TTL_MS as omsagoTaskTtlMs };`,
      loader: "js",
    }));
  },
});

const cases = z
  .array(z.object({ directory: z.string(), env: z.record(z.string(), z.string()) }))
  .parse(JSON.parse(await Bun.stdin.text()));
const omo: unknown = await import("oh-my-openagent");
const read: unknown = Reflect.get(Object(omo), "omsagoReadConfig");
if (typeof read !== "function") throw new Error("OmO's bundle has no validatePluginConfig");
const taskTtlMs: unknown = Reflect.get(Object(omo), "omsagoTaskTtlMs");
if (typeof taskTtlMs !== "number") throw new Error("OmO's bundle has no TASK_TTL_MS");
const validated = z.object({
  config: z.object({
    disabled_hooks: z.array(z.string()).optional(),
    background_task: z.object({ taskTtlMs: z.number().optional() }).optional(),
  }),
});
const reads = cases.map(({ directory, env }) => {
  const { config } = validated.parse(Reflect.apply(read, undefined, [directory, env]));
  return {
    disabledHooks: [...new Set(config.disabled_hooks)].sort(),
    taskTtlMs: config.background_task?.taskTtlMs ?? null,
  };
});
console.log(JSON.stringify({ taskTtlMs, reads }));
