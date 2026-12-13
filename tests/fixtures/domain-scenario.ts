import assert from "node:assert/strict";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import {
  NativeAction,
  NativeTool,
  PartKind,
  PermissionEffect,
  RecordType,
  TodoStatus,
  ToolStateStatus,
} from "../../src/enums.js";
import { codeModeExample, codeModeGuidance } from "../../src/domains/code-mode.js";
import { cliHost } from "./cli-host.js";
import { DomainFixtureAgent, DomainFixturePatch } from "./identities.js";

const directory = z.string().min(1).parse(process.argv[2]);
await using host = await cliHost(directory, undefined, { experimental: { todo: true } });
const agents = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      system: z.string().optional(),
      permissions: z.array(
        z.object({ action: z.string(), resource: z.string().optional(), effect: z.string() }),
      ),
      request: z.json().optional(),
    }),
  ),
});
const sessionInfo = z.object({ data: z.object({ id: z.string() }) });
const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
      content: z
        .array(
          z.object({
            type: z.string(),
            text: z.string().optional(),
            state: z
              .object({
                status: z.string(),
                content: z.json().optional(),
                metadata: z.record(z.string(), z.json()).optional(),
                error: z.object({ message: z.string() }).optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});
const inventory = agents.parse(await host.request("/api/agent")).data;
const agent = inventory.find((item) => item.id === "bridge-fixture");
assert.equal(
  agent?.system,
  "Fixture instructions",
  JSON.stringify({
    agents: inventory,
    plugins: await host.request("/api/plugin"),
    config: await host.request("/api/config"),
  }),
);
assert.ok(
  agent.permissions.some(
    (rule) => rule.action === NativeAction.Edit && rule.effect === PermissionEffect.Deny,
  ),
);
// OmO's agent tuning stays off the native agent; the tuning registerDomains returns carries it.
assert.deepEqual(agent.request, { settings: {}, headers: {}, body: {} });
// A legacy `task` rule is the native `subagent` action.
assert.ok(
  agent.permissions.some(
    (rule) => rule.action === NativeAction.Subagent && rule.effect === PermissionEffect.Deny,
  ),
);

// Invalid global rules deny what they name instead of failing setup or widening access.
for (const rule of [
  { action: "bridge_valid", resource: "*", effect: PermissionEffect.Allow },
  { action: "bridge_global", resource: "*", effect: PermissionEffect.Deny },
  { action: "bridge_shape", resource: "*", effect: PermissionEffect.Deny },
  { action: "bridge_mixed", resource: "allowed/*", effect: PermissionEffect.Allow },
  { action: "bridge_mixed", resource: "odd/*", effect: PermissionEffect.Deny },
])
  assert.ok(
    agent.permissions.some(
      (entry) =>
        entry.action === rule.action &&
        entry.resource === rule.resource &&
        entry.effect === rule.effect,
    ),
    JSON.stringify({ rule, permissions: agent.permissions }),
  );

// Legacy media permissions use native action names without changing their scope or precedence.
const mediaActions = new Set([
  "experimental_image_generate",
  "experimental_video_generate",
  "generate_image",
  "generate_video",
]);
assert.deepEqual(
  agent.permissions.filter((rule) => mediaActions.has(rule.action)),
  [
    { action: "generate_image", resource: "*", effect: PermissionEffect.Deny },
    { action: "generate_video", resource: "clips/*", effect: PermissionEffect.Ask },
  ],
);

// A legacy `tools` toggle set to false denies that tool; an enabled toggle adds no rule.
assert.ok(
  agent.permissions.some(
    (rule) =>
      rule.action === "fixture_hidden" &&
      rule.resource === "*" &&
      rule.effect === PermissionEffect.Deny,
  ),
  JSON.stringify(agent.permissions),
);
assert.equal(
  agent.permissions.some((rule) => rule.action === "fixture_shown"),
  false,
  JSON.stringify(agent.permissions),
);

// A native agent's own ask and denial beat OmO's global allows for the same action, a global
// denial still narrows what the agent allows, and the global rules after them keep their order.
const matches = (pattern: string, value: string) =>
  pattern.endsWith("*") ? value.startsWith(pattern.slice(0, -1)) : pattern === value;
const seeded = inventory.find((item) => item.id === DomainFixtureAgent.Seeded.Control);
assert.ok(seeded !== undefined, JSON.stringify(inventory));
const decision = (action: string, resource: string) =>
  seeded.permissions.findLast(
    (rule) => matches(rule.action, action) && matches(rule.resource ?? "*", resource),
  )?.effect;
for (const [action, resource, effect] of [
  ["webfetch", "https://example.com/", PermissionEffect.Ask],
  ["webfetch", "https://fixture-blocked.invalid/page", PermissionEffect.Deny],
  ["external_directory", "/fixture/outside", PermissionEffect.Deny],
  ["fixture_hidden", "*", PermissionEffect.Deny],
] as const)
  assert.equal(
    decision(action, resource),
    effect,
    JSON.stringify({ action, resource, permissions: seeded.permissions }),
  );
const globalTail = [
  { action: "fixture_hidden", resource: "*", effect: PermissionEffect.Deny },
  { action: "bridge_valid", resource: "*", effect: PermissionEffect.Allow },
  { action: "bridge_global", resource: "*", effect: PermissionEffect.Deny },
  { action: "bridge_shape", resource: "*", effect: PermissionEffect.Deny },
  { action: "bridge_mixed", resource: "allowed/*", effect: PermissionEffect.Allow },
  { action: "bridge_mixed", resource: "odd/*", effect: PermissionEffect.Deny },
  { action: "generate_image", resource: "*", effect: PermissionEffect.Deny },
  {
    action: "webfetch",
    resource: "https://fixture-blocked.invalid/*",
    effect: PermissionEffect.Deny,
  },
];
const tailStart = seeded.permissions.findLastIndex(
  (rule) => rule.action === "fixture_hidden" && rule.effect === PermissionEffect.Deny,
);
assert.deepEqual(
  seeded.permissions.slice(tailStart, tailStart + globalTail.length),
  globalTail,
  JSON.stringify(seeded.permissions),
);

// Broken legacy overrides of native agents remove them instead of keeping their looser rules.
const agentIds = new Set(inventory.map((item) => item.id));
assert.ok(agentIds.has("bridge-seeded-control"), JSON.stringify(inventory));
for (const id of [
  "bridge-seeded-steps",
  "bridge-seeded-tuning",
  "bridge-seeded-permission",
  "bridge-seeded-disabled",
])
  assert.equal(agentIds.has(id), false, `${id} must be removed`);

// Malformed MCP entries are skipped, but a malformed toggle with enabled: false still disables.
const servers = z
  .object({
    data: z.array(z.object({ name: z.string(), status: z.object({ status: z.string() }) })),
  })
  .parse(await host.request("/api/mcp")).data;
const serverStatus = Object.fromEntries(servers.map((item) => [item.name, item.status.status]));
assert.equal(serverStatus["bridge-valid"], "disabled", JSON.stringify(servers));
assert.equal(serverStatus["bridge-configured"], "disabled", JSON.stringify(servers));
assert.equal(serverStatus["bridge-native"], "disabled", JSON.stringify(servers));
for (const name of ["bridge-extra-key", "bridge-unsupported", "bridge-no-definition"])
  assert.equal(serverStatus[name], undefined, JSON.stringify(servers));

async function session(effect: PermissionEffect, action = "bridge_echo") {
  return sessionInfo.parse(
    await host.request("/api/session", {
      location: { directory },
      model: { providerID: "omsago-test", id: "scripted" },
      agent: DomainFixtureAgent.Main,
      permissions: [{ action, resource: "*", effect }],
    }),
  ).data;
}
async function nativeToolsSession() {
  return sessionInfo.parse(
    await host.request("/api/session", {
      location: { directory },
      agent: DomainFixtureAgent.NativeTools,
    }),
  ).data;
}
const allowed = await session(PermissionEffect.Allow);
await host.request(`/api/session/${allowed.id}/prompt`, { text: "Call the echo tool." });
await host.request(`/api/session/${allowed.id}/command`, { name: "fixture-wait", text: "" });
const context = records.parse(await host.request(`/api/session/${allowed.id}/context`)).data;
const result = context
  .flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
  .find((part) => part.type === PartKind.Tool);
assert.equal(result?.type, PartKind.Tool);
assert.equal(result.state?.status, ToolStateStatus.Completed);
assert.deepEqual(result.state.content, [{ type: PartKind.Text, text: "hello before after" }]);
assert.equal(result.state.metadata?.["owner"], "legacy");
const observation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("metadata"), sessionID: z.string() }),
  z.object({ kind: z.literal("call"), sessionID: z.string(), args: z.json() }),
  z.object({ kind: z.literal("result"), sessionID: z.string(), output: z.string() }),
  z.object({ kind: z.literal("command"), sessionID: z.string(), name: z.string() }),
]);
const observed = async () =>
  (await Bun.file(join(directory, "observed.jsonl")).text())
    .trim()
    .split("\n")
    .map((line) => observation.parse(JSON.parse(line)));
// Each valid agent's tuning comes back by name, its unknown fields over its options as in v1.
assert.deepEqual(
  z.record(z.string(), z.json()).parse(await Bun.file(join(directory, "tuning.json")).json()),
  {
    [DomainFixtureAgent.Main]: {
      fixtureAgentOption: true,
      reasoningEffort: "low",
      thinking: { type: "enabled", budgetTokens: 2048 },
      textVerbosity: "high",
      temperature: 0.4,
      topP: 0.6,
      maxTokens: 1234,
    },
  },
);
// The observer sees the echo's call with the arguments the legacy hook left it, its progress, and
// its output before the legacy hook changed it.
assert.deepEqual(
  (await observed()).filter((entry) => entry.sessionID === allowed.id),
  [
    { kind: "call", sessionID: allowed.id, args: { message: "hello before" } },
    { kind: "metadata", sessionID: allowed.id },
    { kind: "result", sessionID: allowed.id, output: "hello before" },
  ],
);

const denied = await session(PermissionEffect.Deny);
await host.request(`/api/session/${denied.id}/prompt`, { text: "Attempt the denied tool." });
await host.request(`/api/session/${denied.id}/command`, { name: "fixture-wait", text: "" });
const failures = records
  .parse(await host.request(`/api/session/${denied.id}/context`))
  .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []));
assert.ok(
  failures.some(
    (part) => part.type === PartKind.Tool && part.state?.status === ToolStateStatus.Error,
  ),
);

// A failing or invalid legacy hook keeps the native outcome, and unrepresentable metadata degrades.
async function probe(mode: string) {
  const probing = await session(PermissionEffect.Allow, "bridge_probe");
  await host.request(`/api/session/${probing.id}/prompt`, { text: `Probe ${mode}.` });
  await host.request(`/api/session/${probing.id}/command`, { name: "fixture-wait", text: "" });
  const part = records
    .parse(await host.request(`/api/session/${probing.id}/context`))
    .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
    .find((entry) => entry.type === PartKind.Tool);
  assert.equal(part?.state?.status, ToolStateStatus.Completed, JSON.stringify(part));
  return part.state;
}
for (const mode of ["throw-permission", "invalid-status"]) {
  const state = await probe(mode);
  assert.deepEqual(state.content, [{ type: PartKind.Text, text: `probe ${mode} asked` }]);
}
const unchanged = await probe("throw-after");
assert.deepEqual(unchanged.content, [{ type: PartKind.Text, text: "probe throw-after asked" }]);
assert.equal(unchanged.metadata?.["owner"], "probe");
assert.equal(unchanged.metadata["mutated"], undefined);
const degraded = await probe("cyclic");
assert.deepEqual(degraded.content, [{ type: PartKind.Text, text: "probe cyclic asked" }]);
assert.equal(degraded.metadata?.["owner"], "probe");
assert.equal(degraded.metadata["title"], "probe result");
assert.equal(degraded.metadata["cycle"], undefined);
assert.equal(degraded.metadata["big"], undefined);

// The native list still publishes; the persisted result and next model request get the same text.
for (const content of ["fixture todo", "throw-after", "invalid-after"]) {
  const todo = await session(PermissionEffect.Allow, NativeTool.TodoWrite);
  await host.request(`/api/session/${todo.id}/prompt`, { text: `Write the todos: ${content}.` });
  await host.request(`/api/session/${todo.id}/command`, { name: "fixture-wait", text: "" });
  const parts = records
    .parse(await host.request(`/api/session/${todo.id}/context`))
    .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []));
  const written = parts.find((entry) => entry.type === PartKind.Tool);
  assert.equal(written?.state?.status, ToolStateStatus.Completed, JSON.stringify(written));
  assert.deepEqual(written.state.metadata?.["todos"], [{ content, status: TodoStatus.Pending }]);
  const successful = content === "fixture todo";
  const summary = `Todos updated: 0/1 completed, 1 pending${successful ? " after" : ""}`;
  assert.deepEqual(written.state.content, [{ type: PartKind.Text, text: summary }]);
  assert.equal(written.state.metadata?.["title"], successful ? "fixture todo after" : undefined);
  assert.equal(written.state.metadata?.["owner"], successful ? "legacy" : undefined);
  assert.equal(
    parts.findLast((part) => part.type === PartKind.Text)?.text,
    JSON.stringify({ type: PartKind.Text, value: summary }),
  );
}

const shelled = await session(PermissionEffect.Allow);
await host.request(`/api/session/${shelled.id}/shell`, {
  command: 'printf %s "${OMSAGO_FIXTURE_ENV:-native}"',
});
await host.request(`/api/session/${shelled.id}/command`, { name: "fixture-wait", text: "" });
const shell = z
  .object({
    data: z.array(
      z.object({
        type: z.string(),
        status: z.string().optional(),
        output: z.object({ output: z.string() }).optional(),
      }),
    ),
  })
  .parse(await host.request(`/api/session/${shelled.id}/context`))
  .data.find((record) => record.type === RecordType.Shell);
assert.equal(shell?.status, "exited", JSON.stringify(shell));
assert.equal(shell.output?.output, "native");

async function listTools(sessionID: string) {
  await host.request(`/api/session/${sessionID}/prompt`, { text: "List the tools." });
  await host.request(`/api/session/${sessionID}/command`, { name: "fixture-wait", text: "" });
  const listed = z
    .object({
      data: z.array(
        z.object({ content: z.array(z.object({ text: z.string().optional() })).optional() }),
      ),
    })
    .parse(await host.request(`/api/session/${sessionID}/context`))
    .data.flatMap((record) => record.content ?? [])
    .flatMap((part) => (part.text?.startsWith("TOOLS ") === true ? [part.text.slice(6)] : []))[0];
  assert.ok(listed !== undefined, "The scripted provider did not report its tools");
  return z.record(z.string(), z.string()).parse(JSON.parse(listed));
}
const toolDescriptions = await listTools((await session(PermissionEffect.Allow)).id);
const listed = JSON.stringify(toolDescriptions);
assert.ok("bridge_echo" in toolDescriptions, listed);
assert.equal("bridge_unrepresentable" in toolDescriptions, false, listed);
assert.ok("question" in toolDescriptions, listed);
assert.notEqual(toolDescriptions["question"], "reshaped before the hook failed");
// omsago adds its Code Mode guidance to the `execute` tool each request offers, once.
assert.equal(toolDescriptions[NativeTool.Execute]?.split(codeModeGuidance).length, 2, listed);

// A legacy `task` denial hides the legacy task tool as it hides the native `subagent` one.
assert.equal("task" in toolDescriptions, false, listed);
assert.equal(NativeAction.Subagent in toolDescriptions, false, listed);
const control = await listTools(
  sessionInfo.parse(
    await host.request("/api/session", {
      location: { directory },
      agent: DomainFixtureAgent.ExplicitVariant,
    }),
  ).data.id,
);
assert.ok("task" in control, JSON.stringify(control));
assert.ok(NativeAction.Subagent in control, JSON.stringify(control));

// A native shell call reaches legacy hooks as `bash`, runs their edit, and asks as `bash`.
const shelling = await session(PermissionEffect.Allow, NativeAction.Shell);
await host.request(`/api/session/${shelling.id}/prompt`, { text: "Run the shell tool." });
await host.request(`/api/session/${shelling.id}/command`, { name: "fixture-wait", text: "" });
const ran = records
  .parse(await host.request(`/api/session/${shelling.id}/context`))
  .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
  .find((part) => part.type === PartKind.Tool);
assert.equal(ran?.state?.status, ToolStateStatus.Completed, JSON.stringify(ran));
assert.ok(JSON.stringify(ran.state.content).includes("shell-edited"), JSON.stringify(ran));
assert.deepEqual(
  (await observed()).filter((entry) => entry.sessionID === shelling.id),
  [
    {
      kind: "call",
      sessionID: shelling.id,
      args: { command: "printf shell-edited", timeout: 5000 },
    },
  ],
);
// The input block the guidance shows reaches the program verbatim, also without `full_codemode`.
const scripting = await session(PermissionEffect.Allow, NativeAction.Execute);
await host.request(`/api/session/${scripting.id}/prompt`, { text: "Run the input block." });
await host.request(`/api/session/${scripting.id}/command`, { name: "fixture-wait", text: "" });
const scripted = records
  .parse(await host.request(`/api/session/${scripting.id}/context`))
  .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
  .find((part) => part.type === PartKind.Tool);
assert.equal(scripted?.state?.status, ToolStateStatus.Completed, JSON.stringify(scripted));
assert.deepEqual(
  scripted.state.content,
  [{ type: PartKind.Text, text: codeModeExample.text }],
  JSON.stringify(scripted),
);
// A native patch call reaches legacy hooks as `apply_patch` with its patchText, and adds the file.
const patching = await nativeToolsSession();
await host.request(`/api/session/${patching.id}/prompt`, { text: "Run the patch tool." });
await host.request(`/api/session/${patching.id}/command`, { name: "fixture-wait", text: "" });
const patched = records
  .parse(await host.request(`/api/session/${patching.id}/context`))
  .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
  .find((part) => part.type === PartKind.Tool);
assert.equal(patched?.state?.status, ToolStateStatus.Completed, JSON.stringify(patched));
assert.equal(
  await Bun.file(join(directory, DomainFixturePatch.file)).text(),
  "patched natively\n",
  JSON.stringify(patched),
);
assert.deepEqual(
  (await observed()).filter((entry) => entry.sessionID === patching.id),
  [{ kind: "call", sessionID: patching.id, args: { patchText: DomainFixturePatch.text } }],
);

const childrenOf = async (parentID: string) =>
  z
    .object({
      data: z.array(
        z.object({ id: z.string(), parentID: z.string().optional(), agent: z.string().optional() }),
      ),
    })
    .parse(await host.request("/api/session"))
    .data.filter((child) => child.parentID === parentID);
async function delegate(text: string) {
  const delegating = await nativeToolsSession();
  await host.request(`/api/session/${delegating.id}/prompt`, { text });
  await host.request(`/api/session/${delegating.id}/command`, { name: "fixture-wait", text: "" });
  const part = records
    .parse(await host.request(`/api/session/${delegating.id}/context`))
    .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
    .find((entry) => entry.type === PartKind.Tool);
  return { id: delegating.id, part };
}
// A native subagent ask reaches the legacy permission.ask hook as `task`; its denial starts no child.
const delegating = await delegate("Run the subagent tool.");
const delegated = delegating.part;
assert.equal(delegated?.state?.status, ToolStateStatus.Error, JSON.stringify(delegated));
assert.equal(
  delegated.state.error?.message,
  `Permission denied: ${NativeAction.Subagent}`,
  JSON.stringify(delegated),
);
assert.deepEqual(await childrenOf(delegating.id), []);

// The hook allowing the same ask turns it into a run: the child starts under the calling session.
const allowing = await delegate("Run the allowed subagent tool.");
assert.equal(
  allowing.part?.state?.status,
  ToolStateStatus.Completed,
  JSON.stringify(allowing.part),
);
const started = await childrenOf(allowing.id);
assert.deepEqual(
  started.map((entry) => [entry.parentID, entry.agent]),
  [[allowing.id, DomainFixtureAgent.Seeded.Unsupported]],
  JSON.stringify({ started, part: allowing.part }),
);
const [child] = started;
assert.ok(child !== undefined, JSON.stringify(allowing.part));
const childText = records
  .parse(await host.request(`/api/session/${child.id}/context`))
  .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
  .find((part) => part.type === PartKind.Text)?.text;
assert.equal(childText, "child done", JSON.stringify(allowing.part));

const reporting = await session(PermissionEffect.Allow);
await host.request(`/api/session/${reporting.id}/prompt`, {
  text: "Report the asked permission types.",
});
await host.request(`/api/session/${reporting.id}/command`, { name: "fixture-wait", text: "" });
const askedText = records
  .parse(await host.request(`/api/session/${reporting.id}/context`))
  .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
  .find((part) => part.type === PartKind.Text)?.text;
assert.ok(askedText?.startsWith("ASKED ") === true, String(askedText));
const askedTypes = z.array(z.string()).parse(JSON.parse(askedText.slice(6)));
assert.ok(askedTypes.includes("bash"), askedText);
assert.equal(askedTypes.includes(NativeAction.Shell), false, askedText);
assert.ok(askedTypes.includes("task"), askedText);
assert.equal(askedTypes.includes(NativeAction.Subagent), false, askedText);
assert.ok(askedTypes.includes(NativeAction.Edit), askedText);

const subscription = new AbortController();
const opencode = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
const stream = opencode.event.subscribe({ types: ["form.created"], signal: subscription.signal });
const events = stream[Symbol.asyncIterator]();
try {
  const connected = await events.next();
  assert.ok(connected.done !== true && connected.value.type === "server.connected");
  const pending = events.next();
  const asking = sessionInfo.parse(
    await host.request("/api/session", {
      location: { directory },
      model: { providerID: "omsago-test", id: "scripted" },
    }),
  ).data;
  await host.request(`/api/session/${asking.id}/prompt`, { text: "Ask a question." });
  const timer = setTimeout(() => {
    subscription.abort(new Error("No form.created event reached the subscriber"));
  }, 10_000);
  const created = await pending.finally(() => {
    clearTimeout(timer);
  });
  assert.ok(created.done !== true && created.value.type === "form.created");
  assert.equal(
    created.value.location?.directory,
    directory,
    "The native TUI only shows forms whose event carries a location.",
  );
  await opencode.session.form.cancel({
    sessionID: asking.id,
    formID: created.value.data.form.id,
    message: "fixture",
  });
  await host.request(`/api/session/${asking.id}/command`, { name: "fixture-wait", text: "" });
} finally {
  subscription.abort();
  await events.return?.();
}

const command = sessionInfo.parse(
  await host.request("/api/session", {
    location: { directory },
    model: { providerID: "omsago-test", id: "scripted" },
  }),
).data;
await host.request(`/api/session/${command.id}/command`, {
  name: "bridge-command",
  text: "example",
});
await host.request(`/api/session/${command.id}/command`, { name: "fixture-wait", text: "" });
const commandMessages = records.parse(
  await host.request(`/api/session/${command.id}/context`),
).data;
assert.ok(
  commandMessages.some(
    (message) =>
      message.type === RecordType.User && message.text === "Argument: example command hook",
  ),
);
// A command or tool call whose legacy hook fails still reaches the observer.
await assert.rejects(
  host.request(`/api/session/${command.id}/command`, { name: "bridge-failing", text: "" }),
  /fixture command hook failure/,
);
assert.deepEqual(
  (await observed()).filter((entry) => entry.kind === "command"),
  [
    { kind: "command", sessionID: command.id, name: "bridge-command" },
    { kind: "command", sessionID: command.id, name: "bridge-failing" },
  ],
);
const refused = await session(PermissionEffect.Allow, "bridge_probe");
await host.request(`/api/session/${refused.id}/prompt`, { text: "Probe throw-before." });
await host.request(`/api/session/${refused.id}/command`, { name: "fixture-wait", text: "" });
assert.deepEqual(
  (await observed()).filter((entry) => entry.sessionID === refused.id),
  [{ kind: "call", sessionID: refused.id, args: { mode: "throw-before" } }],
);

// A command whose agent or model is rejected changes nothing and sends no prompt.
const selection = z.object({
  data: z.object({ agent: z.string().optional(), model: z.json().optional() }),
});
const guarded = sessionInfo.parse(
  await host.request("/api/session", {
    location: { directory },
    model: { providerID: "omsago-test", id: "scripted" },
  }),
).data;
const snapshot = async () => ({
  selection: selection.parse(await host.request(`/api/session/${guarded.id}`)).data,
  records: records.parse(await host.request(`/api/session/${guarded.id}/context`)).data.length,
});
const before = await snapshot();
for (const [name, reason] of [
  ["bridge-unlisted-model", /Unknown model omsago-test\/missing/],
  ["bridge-invalid-model", /model not-a-model/],
  ["bridge-missing-agent", /Unknown agent bridge-missing/],
] as const)
  await assert.rejects(
    host.request(`/api/session/${guarded.id}/command`, { name, text: "example" }),
    reason,
  );
assert.deepEqual(await snapshot(), before);

const agentVariants: Record<string, string | undefined> = {};
for (const name of [
  DomainFixtureAgent.Seeded.Control,
  DomainFixtureAgent.ExplicitVariant,
  DomainFixtureAgent.Seeded.Unsupported,
]) {
  const variantSession = sessionInfo.parse(
    await host.request("/api/session", { location: { directory }, agent: name }),
  ).data;
  await host.request(`/api/session/${variantSession.id}/prompt`, {
    text: "Report the active variant.",
  });
  await host.request(`/api/session/${variantSession.id}/command`, {
    name: "fixture-wait",
    text: "",
  });
  agentVariants[name] = records
    .parse(await host.request(`/api/session/${variantSession.id}/context`))
    .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []))
    .find((part) => part.type === PartKind.Text)?.text;
}

await host.request(`/api/session/${command.id}/command`, { name: "fixture-dispose", text: "" });
assert.equal(
  agents.parse(await host.request("/api/agent")).data.some((item) => item.id === "bridge-fixture"),
  false,
);

console.log(
  JSON.stringify({
    tools: "passed",
    permissions: "passed",
    commands: "passed",
    rejectedCommands: "passed",
    hookFailures: "passed",
    todoHooks: "passed",
    metadataFallback: "passed",
    globalPermissions: "passed",
    toolDenials: "passed",
    nativePrecedence: "passed",
    isolatedAgents: "passed",
    agentVariants,
    isolatedMcp: "passed",
    isolatedTools: "passed",
    nativeToolNames: "passed",
    nativePatch: "passed",
    nativeSubagentPermission: "passed",
    cleanup: "passed",
    runtime: host.runtime,
  }),
);
