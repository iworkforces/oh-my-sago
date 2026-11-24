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
import { planningFixture } from "./provider-plugin/planning.js";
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
        [OmoAgentName.Metis]: { model: "omsago-test/scripted", displayName: planningFixture.metis },
        [OmoAgentName.Momus]: { model: "omsago-test/scripted", displayName: planningFixture.momus },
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
const consult = async (agent: string, text: string = planningFixture.parent) => {
  const parent = z
    .object({ data: session })
    .parse(await host.request("/api/session", { agent, model: testModel })).data;
  await host.request(`/api/session/${parent.id}/prompt`, { text });
  await host.request(`/api/session/${parent.id}/command`, { name: "fixture-wait", text: "" });
  const children = z
    .object({ data: z.array(session) })
    .parse(await host.request("/api/session"))
    .data.filter((child) => child.parentID === parent.id);
  return { parent, children };
};

const { parent, children } = await consult(sago);

const parentParts = await parts(parent.id);
const tasks = parentParts.filter((part) => part.type === PartKind.Tool && part.name === "task");
assert.equal(agents.find(({ id }) => id === "fathos")?.mode, AgentMode.Subagent);
assert.ok(
  agents.some(({ id }) => id === NativeAgentName.Plan),
  "native Plan remains registered",
);
assert.equal(
  agents.find(({ id }) => id === OmoAgentName.Prometheus)?.mode,
  AgentMode.Primary,
  "Prometheus remains a primary planner",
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
assert.deepEqual(
  outsideSisyphus.children.map(({ agent }) => agent),
  [NativeAgentName.Plan],
  "non-Sisyphus routing is unchanged",
);
const outsideParts = await parts(outsideSisyphus.parent.id);
assert.ok(
  outsideParts.some((part) => part.text === planningFixture.standalone),
  JSON.stringify(outsideParts),
);

const expected = [
  [planningFixture.metis, planningFixture.advice],
  ["fathos", planningFixture.draft],
  [planningFixture.momus, planningFixture.rejection],
  ["fathos", planningFixture.revised],
  [planningFixture.momus, planningFixture.approval],
] as const;
assert.deepEqual(
  children.map(({ agent }) => agent ?? "").toSorted((a, b) => a.localeCompare(b)),
  expected.map(([agent]) => agent).toSorted((a, b) => a.localeCompare(b)),
  `Sago planning must consult Metis, Fathos, and Momus: ${JSON.stringify(parentParts)}`,
);
assert.equal(tasks.length, expected.length, JSON.stringify(parentParts));
const childReplies = await Promise.all(
  children.map(async (child) => {
    assert.equal(child.outcome, SessionOutcome.Succeeded, JSON.stringify(child));
    return {
      agent: child.agent,
      texts: (await parts(child.id))
        .filter((part) => part.type === PartKind.Text)
        .map(({ text }) => text),
    };
  }),
);
for (const [index, [agent, text]] of expected.entries()) {
  assert.ok(
    childReplies.some((reply) => reply.agent === agent && reply.texts.includes(text)),
    JSON.stringify({ missing: { agent, text }, childReplies }),
  );
  const task = tasks[index];
  assert.equal(task?.state?.status, ToolStateStatus.Completed, JSON.stringify(task));
  assert.ok(JSON.stringify(task.state.content).includes(text), JSON.stringify(task));
}
assert.ok(
  parentParts.some(
    (part) =>
      part.text !== undefined &&
      part.text.includes(planningFixture.revised) &&
      part.text.includes(planningFixture.approval),
  ),
  JSON.stringify(parentParts),
);

await mkdir(join(directory, ".omo", "plans"));
await Bun.write(join(directory, planningFixture.savedPlan), "# Saved queue plan\n");
const savedReview = await consult(sago, planningFixture.pathRequest);
assert.deepEqual(
  savedReview.children.map(({ agent }) => agent),
  [planningFixture.momus],
);
const savedParts = await parts(savedReview.parent.id);
assert.ok(
  savedParts.some((part) => part.text === planningFixture.pathReview),
  JSON.stringify(savedParts),
);

console.log(JSON.stringify({ planning: "passed" }));
