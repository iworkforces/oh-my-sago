import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import type { JsonRecord } from "../../src/domains/value.js";
import {
  AgentMode,
  LegacyTool,
  NativeAgentName,
  NativeTool,
  OmoAgentName,
  PartKind,
  PermissionEffect,
  ReasoningEffort,
  RecordType,
  SessionOutcome,
  ToolStateStatus,
} from "../../src/enums.js";
import { cliHost } from "./cli-host.js";
import type { PlanningReceipt } from "./omsago-receipts.js";
import {
  childStartFixture,
  childStartPrompt,
  childStartReport,
} from "./provider-plugin/children.js";
import {
  planningFixture as f,
  planningModes as modes,
  prometheusPatchCase,
} from "./provider-plugin/planning.js";
import { reviewFixture, reviewModels } from "./provider-plugin/review.js";
import { tddFixture, tddReport } from "./provider-plugin/tdd.js";
import { effortModel, gptModel, testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const sago = f.sisyphus;
const model = "omsago-test/scripted";
const plannerModel = `${effortModel.providerID}/${effortModel.id}`;
const writeConfig = (overrides: JsonRecord = {}) =>
  Bun.write(
    join(directory, ".omo", "omo.json"),
    JSON.stringify({
      "[opencode]": {
        telemetry: false,
        model_fallback: false,
        disabled_mcps: ["websearch", "context7", "grep_app"],
        disabled_skills: ["security-research", "security-review"],
        agents: {
          [OmoAgentName.Sisyphus]: { model, displayName: sago },
          [OmoAgentName.Prometheus]: { model: plannerModel, reasoning: ReasoningEffort.ExtraHigh },
          [OmoAgentName.Metis]: { model, displayName: f.metis },
          [OmoAgentName.Momus]: { model, displayName: f.momus },
          [OmoAgentName.SisyphusJunior]: { model },
          [OmoAgentName.Explore]: { model },
          [OmoAgentName.Oracle]: { model },
          [NativeAgentName.Plan]: { model: plannerModel },
        },
        categories: { quick: { model }, "unspecified-high": { model } },
        ...overrides,
      },
    }),
  );
await mkdir(join(directory, ".omo"));
await writeConfig();
const sources = ["./provider-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
// OmO denies `task` globally and allows it for its own primary agents, so native Build opts in.
await using host = await cliHost(
  directory,
  sources,
  {
    agent: { [NativeAgentName.Build]: { permission: { task: PermissionEffect.Allow } } },
    agents: { reviewer: { mode: AgentMode.Subagent, model: `${plannerModel}#high` } },
    // Code Mode's `agent()` exists only behind this flag.
    experimental: { codemode_agents: true },
  },
  { notices: "omsago-planning" },
);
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
const opencode = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });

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
const create = async (agent: string = sago, selected: (typeof reviewModels)[number] = testModel) =>
  sessionResponse.parse(await host.request("/api/session", { agent, model: selected })).data.id;
const getAgents = async () =>
  z
    .object({
      data: z.array(
        z.object({
          id: z.string(),
          mode: z.enum(AgentMode),
          model: z.object({ variant: z.string().optional() }).optional(),
        }),
      ),
    })
    .parse(await host.request("/api/agent")).data;
const assistantParts = (messages: z.infer<typeof records>["data"]) =>
  messages.flatMap((message) =>
    message.type === RecordType.Assistant ? (message.content ?? []) : [],
  );
const completedTool = (messages: z.infer<typeof records>["data"], name: string) =>
  assistantParts(messages).some(
    (part) =>
      part.type === PartKind.Tool &&
      part.name === name &&
      part.state?.status === ToolStateStatus.Completed,
  );
const goal = (mode: string) => [mode, f.parent, f.constraint].join("\n");

// Answers the turn's one question form, if `choice` is given, with the option labelled `choice`.
async function send(id: string, text: string, choice: string | undefined) {
  if (choice === undefined) {
    await host.request("/api/session/" + id + "/prompt", { text });
    return;
  }
  const subscription = new AbortController();
  const stream = opencode.event.subscribe({
    types: ["form.created"],
    signal: subscription.signal,
  });
  const forms = stream[Symbol.asyncIterator]();
  try {
    const connected = await forms.next();
    assert.ok(connected.done !== true && connected.value.type === "server.connected");
    const pending = forms.next();
    await host.request("/api/session/" + id + "/prompt", { text });
    const timer = setTimeout(() => {
      subscription.abort(new Error("No question form reached the scenario"));
    }, 20_000);
    const created = await pending.finally(() => {
      clearTimeout(timer);
    });
    assert.ok(created.done !== true && created.value.type === "form.created");
    const { form } = created.value.data;
    const [field] = form.fields;
    const options = field !== undefined && "options" in field ? (field.options ?? []) : [];
    const option = options.find(({ label }) => label === choice);
    assert.ok(form.sessionID === id && field !== undefined && option, JSON.stringify(form));
    await opencode.session.form.reply({
      sessionID: id,
      formID: form.id,
      answer: { [field.key]: field.type === "multiselect" ? [option.value] : option.value },
    });
  } finally {
    subscription.abort();
    await forms.return?.();
  }
}

async function turn(id: string, text: string, choice?: string) {
  const priorChildren = new Set((await childrenOf(id)).map((child) => child.id));
  await send(id, text, choice);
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
  readonly prompt: { readonly firstLine: string } | { readonly includes: string };
  // Momus reads the plan file from disk before it rules.
  readonly reads?: true;
};

// Each task the parent ran must have launched its own fresh child, in the order of the stages.
async function verify(actual: Awaited<ReturnType<typeof turn>>, stages: readonly Stage[]) {
  const detail = JSON.stringify(actual);
  assert.equal(actual.children.length, stages.length, detail);
  assert.equal(actual.tasks.length, stages.length, detail);
  const used = new Set<string>();
  for (const [index, stage] of stages.entries()) {
    const state = actual.tasks[index]?.state;
    assert.equal(state?.status, ToolStateStatus.Completed, detail);
    const receipt = (state?.content ?? []).map(({ text }) => text).join("\n");
    assert.ok(receipt.includes(stage.result), detail);
    const child = actual.children.find(({ id }) =>
      receipt.split("\n").includes("session_id: " + id),
    );
    assert.ok(child !== undefined && !used.has(child.id), detail);
    used.add(child.id);
    assert.equal(child.agent, stage.agent, detail);
    assert.equal(child.outcome, SessionOutcome.Succeeded, detail);
    const messages = await history(child.id);
    const prompts = messages.filter((message) => message.type === RecordType.User);
    assert.equal(prompts.length, 1, JSON.stringify({ child, messages }));
    const prompt = prompts[0]?.text ?? "";
    if ("firstLine" in stage.prompt)
      assert.equal(prompt.split("\n")[0], stage.prompt.firstLine, prompt);
    else assert.ok(prompt.includes(stage.prompt.includes), JSON.stringify({ prompt, child }));
    assert.ok(
      assistantParts(messages).some(
        (part) => part.type === PartKind.Text && part.text === stage.result,
      ),
      JSON.stringify({ child, messages }),
    );
    if (stage.reads !== undefined)
      assert.ok(completedTool(messages, NativeTool.Read), JSON.stringify({ child, messages }));
  }
}

const agents = await getAgents();
const modeOf = (id: string) => agents.find((agent) => agent.id === id)?.mode;
assert.ok(modeOf(sago), "Sisyphus retains its custom name");
assert.equal(modeOf(f.metis), AgentMode.Subagent);
assert.equal(modeOf(f.momus), AgentMode.Subagent);
assert.ok(modeOf(NativeAgentName.Plan), "native Plan remains registered");
assert.equal(modeOf(OmoAgentName.Prometheus), AgentMode.Primary);
assert.equal(agents.find((agent) => agent.id === "reviewer")?.model?.variant, ReasoningEffort.High);
for (const id of [OmoAgentName.Prometheus, NativeAgentName.Plan]) {
  assert.equal(
    agents.find((agent) => agent.id === id)?.model?.variant,
    ReasoningEffort.ExtraHigh,
    id,
  );
}

const consult = (mode: string): Stage => ({
  agent: f.metis,
  result: f.advice,
  prompt: { includes: goal(mode) },
});
const review = (plan: string, result: string): Stage => ({
  agent: f.momus,
  result,
  prompt: { firstLine: plan },
  reads: true,
});
const planText = (plan: string) => Bun.file(join(directory, plan)).text();
const lastReport = (texts: readonly (string | undefined)[]) =>
  tddReport.parse(JSON.parse(texts.at(-1) ?? "null"));
// The parent's report, and that of each child its turn started.
async function tddTurn(agent: string) {
  const ran = await turn(await create(agent), tddFixture.parent);
  const children = await Promise.all(
    ran.children.map(async ({ id }) =>
      lastReport(
        assistantParts(await history(id))
          .filter((part) => part.type === PartKind.Text)
          .map((part) => part.text),
      ),
    ),
  );
  return { parent: lastReport(ran.texts), children };
}
const tddTurns = (policy: boolean) => ({
  parent: { agent: sago, policy },
  children: [{ agent: tddFixture.junior, policy }],
});

// Metis consults, Sisyphus interviews the user through the question tool and writes the plan
// file, and Momus reads that file.
const parent = await create();
const interviewed = await turn(parent, goal(modes.interview), f.choice);
await verify(interviewed, [consult(modes.interview), review(f.plans.interview, f.approval)]);
assert.ok(completedTool(interviewed.messages, "question"), JSON.stringify(interviewed.messages));
assert.ok(completedTool(interviewed.messages, NativeTool.Write), JSON.stringify(interviewed));
assert.ok(interviewed.texts.includes(f.approved), JSON.stringify(interviewed));
assert.ok((await planText(f.plans.interview)).includes(f.choice), "the plan records the answer");
assert.equal((await sessionInfo(parent)).agent, sago, "planning must not switch the parent agent");

// A rejection sends Sisyphus back to the same file, and the next review is a fresh session.
const revised = await turn(await create(), goal(modes.revision));
await verify(revised, [
  consult(modes.revision),
  review(f.plans.revision, f.rejection),
  review(f.plans.revision, f.approval),
]);
assert.equal(await planText(f.plans.revision), f.revised);
assert.ok(revised.texts.includes(f.approved), JSON.stringify(revised));
assert.deepEqual(await stateFiles(), [...filesAtStartup, ...Object.values(f.plans)].sort());

// Only Sisyphus gets the workflow, though Build is allowed the task tool too.
const build = await turn(await create(NativeAgentName.Build), goal(modes.build));
assert.deepEqual(build.texts, [f.unguided], JSON.stringify(build));
assert.equal(build.children.length, 0, JSON.stringify(build));

// With no `sisyphus_agent.tdd` set, OmO's default turns it on: Sisyphus, under its custom name, and
// the Sisyphus-Junior its category task runs get the test-first policy, and Build does not.
assert.deepEqual(await tddTurn(sago), tddTurns(true));
assert.deepEqual(await tddTurn(NativeAgentName.Build), {
  parent: { agent: NativeAgentName.Build, policy: false },
  children: [],
});

// Sisyphus starts a child only as OmO does: a category, which runs Sisyphus-Junior, or an agent
// OmO's `task` names. OpenCode's General is refused on each path that can start it, also as Code
// Mode's default role, and Sisyphus-Junior is refused without a category.
async function startChild(id: string, tool: string, input: JsonRecord) {
  const ran = await turn(id, childStartPrompt(tool, input));
  return {
    children: ran.children.map(({ agent }) => agent),
    detail: JSON.stringify(ran),
    ids: ran.children.map((child) => child.id),
    report: childStartReport.parse(JSON.parse(ran.texts.at(-1) ?? "null")),
    result: JSON.stringify(
      assistantParts(ran.messages).find((part) => part.type === PartKind.Tool && part.name === tool)
        ?.state,
    ),
  };
}
const { child: childPrompt, answer: childAnswer } = childStartFixture;
const codeModeAgent = (options: JsonRecord): JsonRecord => ({
  code: `return await agent(${JSON.stringify(childPrompt)}, ${JSON.stringify(options)})`,
});
const codeModeWorker: JsonRecord = {
  code: `const w = await agent.start(); return await w.ask(${JSON.stringify(childPrompt)})`,
};
const nativeCall = (agent: string, sessionID?: string): JsonRecord => ({
  agent,
  description: "Child start check",
  prompt: childPrompt,
  ...(sessionID === undefined ? {} : { sessionID }),
});
const taskCall = (target: JsonRecord): JsonRecord => ({
  ...target,
  description: "Child start check",
  prompt: childPrompt,
  run_in_background: false,
  load_skills: [],
});
const { General } = NativeAgentName;
const { junior } = tddFixture;
for (const [tool, input] of [
  [NativeTool.Execute, codeModeAgent({})],
  [NativeTool.Execute, codeModeWorker],
  [NativeTool.Execute, codeModeAgent({ agent: junior })],
  [NativeTool.Subagent, nativeCall(General)],
  [NativeTool.Subagent, nativeCall(junior)],
  [LegacyTool.Task, taskCall({ subagent_type: "General" })],
  // OmO strips the prefix that sorts its agent list twice, but once in its own Junior refusal, and
  // it drops a `task_id` that is no session ID.
  [LegacyTool.Task, taskCall({ subagent_type: "1|1|general" })],
  [LegacyTool.Task, taskCall({ subagent_type: `1|1|${junior}` })],
  [LegacyTool.Task, taskCall({ subagent_type: General, task_id: "bg_unknown" })],
] as const) {
  const refused = await startChild(await create(), tool, input);
  assert.deepEqual(refused.children, [], refused.detail);
  assert.match(refused.result, /category/, refused.detail);
  assert.deepEqual(refused.report, { agent: sago, general: false }, refused.detail);
}
// OmO's own agents still start from Code Mode, and a category still runs Sisyphus-Junior.
const explored = await startChild(
  await create(),
  NativeTool.Execute,
  codeModeAgent({ agent: OmoAgentName.Explore }),
);
assert.deepEqual(explored.children, [OmoAgentName.Explore], explored.detail);
assert.ok(explored.result.includes(childAnswer), explored.detail);
const delegating = await create();
const categorized = await startChild(
  delegating,
  LegacyTool.Task,
  taskCall({ category: "quick", subagent_type: General }),
);
assert.deepEqual(categorized.children, [junior], categorized.detail);
// A follow-up reaches that child under its own agent, and never turns it into General.
const [followed] = categorized.ids;
assert.ok(followed !== undefined, categorized.detail);
const prompts = async () =>
  (await history(followed)).filter((message) => message.type === RecordType.User).length;
const relabelled = await startChild(delegating, NativeTool.Subagent, nativeCall(General, followed));
assert.match(relabelled.result, /category/, relabelled.detail);
assert.equal(await prompts(), 1, relabelled.detail);
const continued = await startChild(delegating, NativeTool.Subagent, nativeCall(junior, followed));
assert.deepEqual(continued.children, [], continued.detail);
await host.request("/api/session/" + delegating + "/command", {
  name: "fixture-wait-reports",
  text: "1",
});
assert.equal(await prompts(), 2, continued.detail);
assert.equal((await sessionInfo(followed)).agent, junior, continued.detail);
// OmO continues a child by its `task_id` under that child's agent, whatever `subagent_type` says.
// The call reaches OmO, whose gate may still hold the child from the prompt it sent there before.
const resumed = await startChild(
  delegating,
  LegacyTool.Task,
  taskCall({ task_id: followed, subagent_type: General }),
);
assert.deepEqual(resumed.children, [], resumed.detail);
assert.match(resumed.result, /"status":"completed"/, resumed.detail);
assert.equal((await sessionInfo(followed)).agent, junior, resumed.detail);
// Build keeps OpenCode's own delegation.
const native = await startChild(
  await create(NativeAgentName.Build),
  NativeTool.Execute,
  codeModeAgent({}),
);
assert.deepEqual(native.children, [General], native.detail);
assert.deepEqual(native.report, { agent: NativeAgentName.Build, general: true }, native.detail);
await writeConfig({
  disabled_agents: [OmoAgentName.Momus],
  sisyphus_agent: { tdd: false },
  default_mode: { ultrawork: true },
});
await host.request("/api/location/reload", {});
await host.waitForPlugins(sources);
assert.ok((await getAgents()).every(({ id }) => id !== f.momus && id !== OmoAgentName.Momus));
// OmO can back up its config when it reloads; only the planning turn must leave no files.
const filesAfterReload = await stateFiles();
const missing = await turn(await create(), goal(modes.unavailable));
assert.deepEqual(missing.texts, [f.unavailable], JSON.stringify(missing));
assert.equal(missing.children.length, 0, JSON.stringify(missing));
assert.deepEqual(await stateFiles(), filesAfterReload);
// `sisyphus_agent.tdd: false` takes the policy away from both.
assert.deepEqual(await tddTurn(sago), tddTurns(false));

// With ultrawork on by default, OmO adds a reviewer gate to each request, worded by model family.
// Whichever Sisyphus reads, the review it asks for runs as Oracle and not as a category's child.
for (const selected of reviewModels) {
  const reviewed = await turn(await create(sago, selected), reviewFixture.parent);
  assert.deepEqual(
    reviewed.children.map(({ agent }) => agent),
    [OmoAgentName.Oracle],
    JSON.stringify({ model: selected.id, reviewed }),
  );
}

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

console.log(
  JSON.stringify({
    children: "passed",
    planning: "passed",
    prometheusPatch: "passed",
    review: "passed",
    tdd: "passed",
  } satisfies PlanningReceipt),
);
