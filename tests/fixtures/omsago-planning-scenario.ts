import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AgentMode,
  NativeAgentName,
  OmoAgentName,
  PartKind,
  RecordType,
  SessionOutcome,
  ToolStateStatus,
} from "../../src/enums.js";
import { cliHost } from "./cli-host.js";
import { planningFixture } from "./provider-plugin/index.js";
import { testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const sago = "Sago";
await mkdir(join(directory, ".omo"));
await Bun.write(
  join(directory, ".omo", "omo.json"),
  JSON.stringify({
    "[opencode]": {
      telemetry: false,
      model_fallback: false,
      disabled_mcps: ["websearch", "context7", "grep_app"],
      disabled_skills: ["security-research", "security-review"],
      agents: {
        [OmoAgentName.Sisyphus]: { model: "omsago-test/scripted", displayName: sago },
        [OmoAgentName.Prometheus]: { model: "omsago-test/scripted" },
        [NativeAgentName.Plan]: { model: "omsago-test/scripted" },
      },
    },
  }),
);
const sources = ["./provider-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
await using host = await cliHost(directory, sources);

const session = z.object({
  id: z.string(),
  parentID: z.string().optional(),
  agent: z.string().optional(),
  outcome: z.string().optional(),
});
const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            type: z.string(),
            name: z.string().optional(),
            text: z.string().optional(),
            state: z
              .object({
                status: z.string(),
                content: z.json().optional(),
                error: z.json().optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});
const parts = async (id: string) =>
  records
    .parse(await host.request(`/api/session/${id}/context`))
    .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []));

const agents = z
  .object({ data: z.array(z.object({ id: z.string(), mode: z.enum(AgentMode) })) })
  .parse(await host.request("/api/agent")).data;
assert.ok(
  agents.some(({ id }) => id === sago),
  "OmO must register Sisyphus under its custom name",
);
const consult = async (agent: string) => {
  const parent = z
    .object({ data: session })
    .parse(await host.request("/api/session", { agent, model: testModel })).data;
  await host.request(`/api/session/${parent.id}/prompt`, { text: planningFixture.parent });
  await host.request(`/api/session/${parent.id}/command`, { name: "fixture-wait", text: "" });
  const children = z
    .object({ data: z.array(session) })
    .parse(await host.request("/api/session"))
    .data.filter((child) => child.parentID === parent.id);
  assert.equal(children.length, 1, JSON.stringify({ parent, children }));
  const child = children[0];
  assert.ok(child);
  return { parent, child };
};

const { parent, child } = await consult(sago);

const parentParts = await parts(parent.id);
const tasks = parentParts.filter((part) => part.type === PartKind.Tool && part.name === "task");
assert.equal(tasks.length, 1, JSON.stringify(parentParts));
assert.equal(child.agent, "fathos", "native plan delegation must select Fathos");
assert.equal(agents.find(({ id }) => id === child.agent)?.mode, AgentMode.Subagent);
assert.ok(
  agents.some(({ id }) => id === NativeAgentName.Plan),
  "native Plan remains registered",
);
assert.equal(
  agents.find(({ id }) => id === OmoAgentName.Prometheus)?.mode,
  AgentMode.Primary,
  "Prometheus remains a primary planner",
);
assert.equal(child.outcome, SessionOutcome.Succeeded);
const childParts = await parts(child.id);
assert.ok(
  childParts.some((part) => part.text === planningFixture.output),
  JSON.stringify(childParts),
);
assert.equal(tasks[0]?.state?.status, ToolStateStatus.Completed, JSON.stringify(tasks[0]));
assert.ok(
  JSON.stringify(tasks[0].state.content).includes(planningFixture.output),
  JSON.stringify(tasks[0]),
);
assert.ok(
  parentParts.some((part) => part.text === planningFixture.output),
  JSON.stringify(parentParts),
);

const current = z
  .object({ data: session })
  .parse(await host.request(`/api/session/${parent.id}`)).data;
assert.equal(current.agent, sago, "planning must not hand off the parent agent");
for await (const path of new Bun.Glob(
  "{.omo,.sisyphus,.opencode}/{plans/**/*.md,boulder.json}",
).scan({
  cwd: directory,
  dot: true,
}))
  assert.fail(`Planning must not persist lifecycle state: ${path}`);

const outsideSisyphus = await consult(NativeAgentName.Build);
assert.equal(
  outsideSisyphus.child.agent,
  NativeAgentName.Plan,
  "non-Sisyphus routing is unchanged",
);

console.log(JSON.stringify({ planning: "passed" }));
