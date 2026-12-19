import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cliHost } from "./cli-host.js";
import { testFiles } from "./mention-cases.js";
import { commandCases, commandTextCases, commandTextConfig } from "./mention-command-cases.js";
import { inlineControls, omoBlock, rejectedCommands } from "./mention-command-flow.js";
import { consumedTexts, goalRejectedCommands } from "./mention-command-goal.js";
import { testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const plugin = fileURLToPath(new URL("./domain-mention-plugin/", import.meta.url));
const paths = testFiles(directory);
await Promise.all(paths.map((file) => Bun.write(file.path, file.contents)));
await using host = await cliHost(
  directory,
  [plugin],
  { commands: commandTextConfig("native") },
  { notices: "domain-mentions" },
);
const created = z.object({ data: z.object({ id: z.string() }) });
const mention = z.object({ text: z.string(), start: z.number(), end: z.number() });
const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
      skills: z.array(z.object({ id: z.string(), mention: mention.optional() })).optional(),
    }),
  ),
});
const session = async () =>
  created.parse(await host.request("/api/session", { location: { directory }, model: testModel }))
    .data.id;
const users = async (id: string) =>
  records
    .parse(await host.request(`/api/session/${id}/context`))
    .data.filter((record) => record.type === "user");
const user = async (id: string) => {
  const stored = await users(id);
  const [record] = stored;
  assert.ok(stored.length === 1 && record?.text !== undefined, "expected one stored user turn");
  return record;
};

await host.request(`/api/session/${await session()}/command`, {
  name: "fixture-mention-sdk",
  text: "",
});

const native: Record<string, string | undefined> = {};
const bridged: Record<string, string | undefined> = {};
for (const [name, { text }] of Object.entries(commandTextCases)) {
  for (const [prefix, results] of [
    ["native", native],
    ["bridge", bridged],
  ] as const) {
    const id = await session();
    await host.request(`/api/session/${id}/command`, { name: `${prefix}-text-${name}`, text });
    results[name] = (await user(id)).text;
  }
}
assert.deepEqual(bridged, native, "bridged command text must match the native config command");

for (const scenario of commandCases(directory)) {
  const id = await session();
  const { text, files, agents, skills } = scenario.input;
  await host.request(`/api/session/${id}/command`, {
    name: scenario.name,
    text,
    files: [...files],
    agents: [...agents],
    ...(skills === undefined ? {} : { skills: [...skills] }),
  });
  await host.request(`/api/session/${id}/command`, {
    name: "fixture-mention-check",
    text: scenario.name,
  });
  if (scenario.skills !== undefined)
    assert.deepEqual((await user(id)).skills, scenario.skills, scenario.name);
}

const repeated = await session();
const repeat = () =>
  host.request(`/api/session/${repeated}/command`, { name: "bridge-omo-block", text: "again" });
await repeat();
await repeat();
await host.request(`/api/session/${repeated}/command`, { name: "fixture-command-wait", text: "" });
const again = omoBlock("bridge-omo-block", "again");
assert.deepEqual(
  (await users(repeated)).map((record) => record.text),
  [again, again],
  "the same command twice in one session is two dispatches",
);

// A refused command changes nothing: no turn, the same agent and model, and no hook run first.
const selection = z.object({
  data: z.object({ agent: z.string().optional(), model: z.json().optional() }),
});
const selected = async (id: string) =>
  selection.parse(await host.request(`/api/session/${id}`)).data;
const hookChecks = await session();
for (const [name, reason, hookRuns] of [
  ["bridge-reject-subtask", /subtask/, 0],
  ["bridge-reject-shell", /shell or file expansion/, 0],
  ["bridge-reject-file", /shell or file expansion/, 0],
  ...rejectedCommands,
  ...goalRejectedCommands,
] as const) {
  const id = await session();
  const before = await selected(id);
  await assert.rejects(host.request(`/api/session/${id}/command`, { name, text: "input" }), reason);
  assert.deepEqual(records.parse(await host.request(`/api/session/${id}/context`)).data, []);
  assert.deepEqual(await selected(id), before, `${name} changed the session`);
  await host.request(`/api/session/${hookChecks}/command`, {
    name: "fixture-hook-check",
    text: `${name}:${hookRuns}`,
  });
}
for (const [name, agent] of inlineControls) {
  const id = await session();
  await host.request(`/api/session/${id}/command`, { name, text: "input" });
  assert.equal((await user(id)).text, "Inline: input", name);
  assert.equal((await selected(id)).agent, agent, name);
  await host.request(`/api/session/${hookChecks}/command`, {
    name: "fixture-hook-check",
    text: `${name}:1`,
  });
}
for (const text of consumedTexts(directory)) {
  await host.request(`/api/session/${hookChecks}/command`, { name: "fixture-unsent-check", text });
}

console.log(JSON.stringify({ runtime: host.runtime, sdk: "passed", commands: "passed" }));
