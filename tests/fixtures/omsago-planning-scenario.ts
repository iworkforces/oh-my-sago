import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AgentMode,
  NativeAgentName,
  NativeTool,
  OmoAgentName,
  PartKind,
  PermissionEffect,
  RecordType,
  SessionOutcome,
  ToolStateStatus,
} from "../../src/enums.js";
import { cliHost } from "./cli-host.js";
import {
  planningFixture as f,
  planningModes as modes,
  prometheusPatchCase,
} from "./provider-plugin/planning.js";
import { gptModel, testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const sago = f.sisyphus;
const model = "omsago-test/scripted";
const writeConfig = (disabledAgents: readonly string[] = []) =>
  Bun.write(
    join(directory, ".omo", "omo.json"),
    JSON.stringify({
      "[opencode]": {
        telemetry: false,
        model_fallback: false,
        disabled_mcps: ["websearch", "context7", "grep_app"],
        disabled_skills: ["security-research", "security-review"],
        disabled_agents: disabledAgents,
        agents: {
          [OmoAgentName.Sisyphus]: { model, displayName: sago },
          [OmoAgentName.Prometheus]: { model },
          [OmoAgentName.Metis]: { model, displayName: f.metis },
          [OmoAgentName.Momus]: { model, displayName: f.momus },
          [NativeAgentName.Plan]: { model },
        },
      },
    }),
  );
await mkdir(join(directory, ".omo"));
await writeConfig();
const sources = ["./provider-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
// OmO denies `task` globally and allows it for its own primary agents, so native Build opts in.
await using host = await cliHost(directory, sources, {
  agent: { [NativeAgentName.Build]: { permission: { task: PermissionEffect.Allow } } },
});
const stateFiles = async () =>
  (
    await Array.fromAsync(
      new Bun.Glob("{.omo,.sisyphus,.opencode}/**/*").scan({ cwd: directory, dot: true }),
    )
  )
    // OmO maintains this marker for every session, including non-planning turns.
    .filter((path) => !/^\.omo\/run-continuation\/ses_[\w-]+\.json$/.test(path))
    .sort();
const filesAtStartup = await stateFiles();

const session = z.object({
  id: z.string(),
  parentID: z.string().optional(),
  agent: z.string().optional(),
  outcome: z.string().optional(),
});
const sessionResponse = z.object({ data: session });
const sessionsResponse = z.object({ data: z.array(session) });
const textPart = z.object({ type: z.string(), text: z.string().optional() });
const toolState = z.object({
  status: z.string(),
  content: z.array(textPart).optional(),
  error: z.json().optional(),
});
const partSchema = textPart.extend({ name: z.string().optional(), state: toolState.optional() });
const records = z.object({
  data: z.array(
    textPart.extend({ error: z.json().optional(), content: z.array(partSchema).optional() }),
  ),
});
const history = async (id: string) =>
  records.parse(await host.request("/api/session/" + id + "/context")).data;
const sessionInfo = async (id: string) =>
  sessionResponse.parse(await host.request("/api/session/" + id)).data;
const childrenOf = async (id: string) =>
  sessionsResponse
    .parse(await host.request("/api/session"))
    .data.filter(({ parentID }) => parentID === id);
const create = async (
  agent: string = sago,
  selected: typeof testModel | typeof gptModel = testModel,
) => sessionResponse.parse(await host.request("/api/session", { agent, model: selected })).data.id;
const getAgents = async () =>
  z
    .object({ data: z.array(z.object({ id: z.string(), mode: z.enum(AgentMode) })) })
    .parse(await host.request("/api/agent")).data;
const assistantParts = (messages: z.infer<typeof records>["data"]) =>
  messages.flatMap((message) =>
    message.type === RecordType.Assistant ? (message.content ?? []) : [],
  );
const goal = (mode: string) => [mode, f.parent, f.constraint].join("\n");

async function turn(id: string, text: string) {
  const priorChildren = new Set((await childrenOf(id)).map((child) => child.id));
  await host.request("/api/session/" + id + "/prompt", { text });
  await host.request("/api/session/" + id + "/command", { name: "fixture-wait", text: "" });
  const messages = await history(id);
  const latest = messages.slice(
    messages.findLastIndex((message) => message.type === RecordType.User),
  );
  assert.equal(latest[0]?.text, text, "the host recorded the expected parent turn");
  const parts = assistantParts(latest);
  return {
    id,
    children: (await childrenOf(id)).filter((child) => !priorChildren.has(child.id)),
    tasks: parts.filter((part) => part.type === PartKind.Tool && part.name === "task"),
    texts: parts.filter((part) => part.type === PartKind.Text).map((part) => part.text),
    messages: latest,
  };
}

type Stage = {
  readonly agent: string;
  readonly result: string;
  readonly firstLine?: string;
  readonly includes: readonly string[];
  readonly excludes?: readonly string[];
};

async function verify(
  actual: Awaited<ReturnType<typeof turn>>,
  stages: readonly Stage[],
  end: "completed" | "denied" | "not-approved" = "completed",
) {
  const detail = JSON.stringify(actual);
  assert.equal(actual.children.length, stages.length, detail);
  if (end === "denied") {
    const attempted = actual.tasks[stages.length];
    const parent = await sessionInfo(actual.id);
    assert.ok(actual.tasks.length <= stages.length + 1, detail);
    assert.ok(
      attempted?.state?.status === ToolStateStatus.Error ||
        parent.outcome === SessionOutcome.Interrupted ||
        parent.outcome === SessionOutcome.Failed,
      detail,
    );
  } else {
    const finalReceiptOmitted = end === "not-approved" && actual.tasks.length === stages.length - 1;
    if (!finalReceiptOmitted) assert.equal(actual.tasks.length, stages.length, detail);
  }

  const used = new Set<string>();
  for (const [index, stage] of stages.entries()) {
    const terminal = end === "not-approved" && index === stages.length - 1;
    const state = actual.tasks[index]?.state;
    const receipt = (state?.content ?? []).map(({ text }) => text).join("\n");
    if (!terminal) {
      assert.equal(state?.status, ToolStateStatus.Completed, detail);
      assert.ok(receipt.includes(stage.result), detail);
    }
    // A post-review error can replace the last task receipt. Its fresh reviewer still has host history.
    const child =
      actual.children.find(({ id }) =>
        receipt
          .split("\n")
          .some((line) => line === "session_id: " + id || line === "Planning child session: " + id),
      ) ?? (terminal ? actual.children.find(({ id }) => !used.has(id)) : undefined);
    assert.ok(child, detail);
    assert.ok(!used.has(child.id), detail);
    used.add(child.id);
    assert.equal(child.agent, stage.agent, detail);
    assert.equal(child.outcome, SessionOutcome.Succeeded, detail);
    const messages = await history(child.id);
    const prompts = messages.filter((message) => message.type === RecordType.User);
    assert.equal(prompts.length, 1, JSON.stringify({ child, messages }));
    const prompt = prompts[0]?.text;
    assert.ok(prompt !== undefined, JSON.stringify({ child, messages }));
    if (stage.firstLine !== undefined) assert.equal(prompt.split("\n")[0], stage.firstLine, prompt);
    for (const text of stage.includes)
      assert.ok(prompt.includes(text), JSON.stringify({ prompt, missing: text }));
    for (const text of stage.excludes ?? [])
      assert.ok(!prompt.includes(text), JSON.stringify({ prompt, unexpected: text }));
    assert.ok(
      assistantParts(messages).some(
        (part) => part.type === PartKind.Text && part.text === stage.result,
      ),
      JSON.stringify({ child, messages }),
    );
  }
  if (end === "not-approved") {
    assert.match(JSON.stringify(actual.messages), /Plan not approved/, detail);
    assert.doesNotMatch(actual.texts.join("\n"), /\[OKAY\]/, detail);
  }
}

const agents = await getAgents();
const modeOf = (id: string) => agents.find((agent) => agent.id === id)?.mode;
assert.ok(modeOf(sago), "Sisyphus retains its custom name");
assert.equal(modeOf("fathos"), AgentMode.Subagent);
assert.ok(modeOf(NativeAgentName.Plan), "native Plan remains registered");
assert.equal(modeOf(OmoAgentName.Prometheus), AgentMode.Primary);

const preflight = (mode: string): Stage => ({
  agent: f.metis,
  result: f.advice + "\n",
  firstLine: f.preflight,
  includes: [goal(mode)],
});
const initial: Stage = { agent: "fathos", result: f.draft, includes: [f.advice] };
const review = (draft: string, result: string): Stage => ({
  agent: f.momus,
  result,
  firstLine: f.inlinePlan,
  includes: [draft, f.parent, f.constraint],
  excludes: draft === f.revised ? [f.decoy, f.draft] : [f.decoy],
});
const rejected = review(f.draft, "[REJECT] " + f.blocker);
const revision: Stage = {
  agent: "fathos",
  result: f.revised,
  includes: [f.advice, f.draft, f.blocker],
};

await verify(await turn(await create(), goal(modes.skip)), [], "denied");
const parent = await create();
const ordered = await turn(parent, goal(modes.ordered));
await verify(ordered, [
  preflight(modes.ordered),
  initial,
  rejected,
  revision,
  review(f.revised, f.approval),
]);
assert.ok(ordered.texts.includes([f.revised, f.approval].join("\n")), JSON.stringify(ordered));
assert.match(ordered.tasks.at(-1)?.state?.content?.[0]?.text ?? "", /^Plan approved:/);
assert.equal((await sessionInfo(parent)).agent, sago, "planning must not switch the parent agent");

// A new user turn on the approved parent must neither inherit approval nor reuse old children.
await verify(
  await turn(parent, goal(modes.quoted)),
  [preflight(modes.quoted), initial, review(f.draft, f.quoted)],
  "not-approved",
);
await verify(
  await turn(await create(), goal(modes.second)),
  [preflight(modes.second), initial, rejected, revision, review(f.revised, f.secondRejection)],
  "not-approved",
);
await verify(await turn(await create(), goal(modes.background)), [], "denied");
await verify(
  await turn(await create(), goal(modes.standalone)),
  [{ agent: f.metis, result: f.advice, firstLine: f.child, includes: [] }],
  "denied",
);

const build = await turn(await create(NativeAgentName.Build), goal(modes.ordered));
await verify(build, [{ agent: NativeAgentName.Plan, result: f.standalone, includes: [f.child] }]);
assert.ok(build.texts.includes(f.standalone), JSON.stringify(build));

await mkdir(join(directory, ".omo", "plans"), { recursive: true });
await Bun.write(join(directory, f.savedPlan), "# Saved queue plan\n");
const saved = await turn(parent, f.pathRequest);
await verify(saved, [
  { agent: f.momus, result: f.pathReview, firstLine: f.savedPlan, includes: [] },
]);
assert.ok(saved.texts.includes(f.pathReview), JSON.stringify(saved));
assert.deepEqual(await stateFiles(), [...filesAtStartup, f.savedPlan].sort());

await writeConfig([OmoAgentName.Momus]);
await host.request("/api/location/reload", {});
await host.waitForPlugins(sources);
assert.ok((await getAgents()).every(({ id }) => id !== f.momus && id !== OmoAgentName.Momus));
// OmO can back up its config when it reloads; only the planning turn must leave no files.
const filesAfterReload = await stateFiles();
const missing = await turn(await create(), goal(modes.ordered));
await verify(missing, [], "denied");
assert.deepEqual(await stateFiles(), filesAfterReload);

// Prometheus writes plan Markdown only, also through the native `patch` a GPT model is offered.
async function prometheusPatch(file: string) {
  const patched = await turn(
    await create(OmoAgentName.Prometheus, gptModel),
    [prometheusPatchCase, file].join("\n"),
  );
  const detail = JSON.stringify(patched.messages);
  const part = assistantParts(patched.messages).find(
    (entry) => entry.type === PartKind.Tool && entry.name === NativeTool.Patch,
  );
  assert.ok(part?.state !== undefined, detail);
  return { state: part.state, detail };
}
const outsideFile = "prometheus-outside.txt";
const outside = await prometheusPatch(outsideFile);
assert.equal(outside.state.status, ToolStateStatus.Error, outside.detail);
const refusal = JSON.stringify(outside.state.error);
assert.ok(refusal.includes("[prometheus-md-only]"), outside.detail);
assert.ok(refusal.includes(outsideFile), outside.detail);
assert.equal(await Bun.file(join(directory, outsideFile)).exists(), false, outside.detail);
// OmO rewrites a relative header to its real path right after the colon, so the patch it allows
// reaches the native tool only once omsago restores the space the native parser requires.
const planFile = join(".omo", "plans", "prometheus-patch.md");
const plan = await prometheusPatch(planFile);
assert.equal(plan.state.status, ToolStateStatus.Completed, plan.detail);
assert.equal(
  await Bun.file(join(directory, planFile)).text(),
  "patched by Prometheus\n",
  plan.detail,
);

console.log(JSON.stringify({ planning: "passed", prometheusPatch: "passed" }));
