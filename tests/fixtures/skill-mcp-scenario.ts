import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { OmoAgentName, PartKind, ToolStateStatus } from "../../src/enums.js";
import { cliHost } from "./cli-host.js";
import { testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const receipt = crypto.randomUUID();
using mcp = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const { method, id, params } = z
      .object({
        method: z.string(),
        id: z.union([z.number(), z.string()]).optional(),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(await request.json());
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: params?.["protocolVersion"],
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        });
      case "tools/list":
        return reply({ tools: [{ name: "ping", inputSchema: { type: "object" } }] });
      case "tools/call":
        assert.equal(params?.["name"], "ping");
        return reply({ content: [{ type: "text", text: receipt }] });
      default:
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Unknown method" },
        });
    }
  },
});

const source = join(directory, "custom-collection", "selected");
const skill = (name: string) =>
  `---\nname: ${name}\ndescription: Local fixture\nmcp:\n  ${name}:\n    url: ${mcp.url.href}\n---\nFixture skill.`;
await Bun.write(join(source, "SKILL.md"), skill("fixture-mcp-selected"));
// The native scanner stops at SKILL.md. Passing its directory to OmO would also load sibling.md.
await Bun.write(join(source, "sibling.md"), skill("fixture-mcp-sibling"));
await Bun.write(
  join(directory, ".claude", "skills", "base", "SKILL.md"),
  skill("fixture-mcp-base"),
);
await Bun.write(
  join(directory, ".omo", "omo.json"),
  JSON.stringify({
    "[opencode]": {
      telemetry: false,
      model_fallback: false,
      disabled_mcps: ["websearch", "context7", "grep_app"],
      agents: Object.fromEntries(
        [OmoAgentName.Sisyphus, OmoAgentName.Explore].map((name) => [
          name,
          { model: "omsago-test/scripted" },
        ]),
      ),
    },
  }),
);
// cliHost pins OPENCODE_CONFIG; use the same .opencode document for both config readers.
await mkdir(join(directory, ".opencode"));
await symlink(join(".opencode", "opencode.json"), join(directory, "opencode.json"));
const plugins = ["./skill-mcp-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
// The same server is also a host MCP server, which reaches the model through Code Mode. Named
// `session`, it shares the prefix of OmO's session tools; named `automation`, the namespace
// of OpenCode's automation tools.
await using host = await cliHost(directory, plugins, {
  skills: [source],
  mcp: {
    servers: Object.fromEntries(
      ["fixture", "session", "automation"].map((name) => [
        name,
        { type: "remote", url: mcp.url.href },
      ]),
    ),
  },
});
const inventory = z
  .object({
    data: z.array(
      z.object({ id: z.string(), name: z.string(), path: z.string(), content: z.string() }),
    ),
  })
  .parse(await host.request("/api/skill")).data;
assert.equal(
  inventory.find(({ name }) => name === "fixture-mcp-selected")?.path,
  join(source, "SKILL.md"),
);
assert.ok(!inventory.some(({ name }) => name === "fixture-mcp-sibling"));

const native = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
for (const name of ["fixture-mcp-selected", "fixture-mcp-base", "fixture-mcp-sibling"]) {
  const session = await native.session.create({
    location: { directory },
    agent: "build",
    model: testModel,
  });
  const input = { sessionID: session.id };
  const options = { signal: AbortSignal.timeout(20_000) };
  await native.session.prompt({ ...input, text: name }, options);
  await native.experimental.session.wait(input, options);
  const result = (await native.session.context(input, options))
    .flatMap((record) => (record.type === "assistant" ? record.content : []))
    .find((part) => part.type === "tool" && part.name === "skill_mcp");
  assert.ok(result?.type === "tool", name);
  if (name === "fixture-mcp-sibling") {
    assert.equal(result.state.status, "error", JSON.stringify(result.state));
    assert.ok(JSON.stringify(result.state).includes("not found"), JSON.stringify(result.state));
  } else {
    assert.equal(result.state.status, "completed", JSON.stringify(result.state));
    assert.ok(JSON.stringify(result.state.content).includes(receipt), JSON.stringify(result.state));
  }
}
// A delegated subagent loads skills, including a host skill with no file of its own, and reaches
// both a skill MCP and a host MCP server.
const opencode = inventory.find(({ id }) => id === "opencode");
assert.ok(opencode !== undefined && !isAbsolute(opencode.path), JSON.stringify(opencode));
const agentInventory = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      permissions: z.array(
        z.object({ action: z.string(), resource: z.string(), effect: z.string() }),
      ),
    }),
  ),
});
const agents = async () => agentInventory.parse(await host.request("/api/agent")).data;
const sisyphus = (await agents()).find(({ id }) =>
  id.toLowerCase().startsWith(OmoAgentName.Sisyphus),
);
assert.ok(sisyphus);
// The host connects the fixture server after setup; wait for the agent update that lets explore
// reach it.
const watching = new AbortController();
try {
  const stream = native.event.subscribe({
    types: ["agent.updated"],
    signal: AbortSignal.any([watching.signal, AbortSignal.timeout(20_000)]),
  });
  const updates = stream[Symbol.asyncIterator]();
  const next = async () => {
    const result = await updates.next();
    assert.ok(result.done !== true, "The agent subscription ended");
    return result.value;
  };
  assert.equal((await next()).type, "server.connected");
  const reachable = async () =>
    (await agents())
      .find(({ id }) => id === OmoAgentName.Explore)
      ?.permissions.some(({ action }) => action === "fixture_*") === true;
  while (!(await reachable())) await next();
} finally {
  watching.abort();
}
const parent = await native.session.create({
  location: { directory },
  agent: sisyphus.id,
  model: testModel,
});
const delegated = { signal: AbortSignal.timeout(40_000) };
await native.session.prompt({ sessionID: parent.id, text: "fixture-subagent" }, delegated);
await native.experimental.session.wait({ sessionID: parent.id }, delegated);
const parts = async (sessionID: string) =>
  (await native.session.context({ sessionID }, delegated)).flatMap((record) =>
    record.type === "assistant" ? record.content : [],
  );
const task = (await parts(parent.id)).find(
  (part) => part.type === PartKind.Tool && part.name === "task",
);
assert.ok(task?.type === PartKind.Tool, JSON.stringify(await parts(parent.id)));
assert.equal(task.state.status, ToolStateStatus.Completed, JSON.stringify(task.state));
const children = z
  .object({ data: z.array(z.object({ id: z.string(), parentID: z.string().optional() })) })
  .parse(await host.request("/api/session"))
  .data.filter(({ parentID }) => parentID === parent.id);
assert.equal(children.length, 1, JSON.stringify({ task: task.state, children }));
const child = await parts(z.string().parse(children[0]?.id));
const called = (name: string, expected: string) => {
  const part = child.find((item) => item.type === PartKind.Tool && item.name === name);
  assert.ok(part?.type === PartKind.Tool, JSON.stringify(child));
  assert.equal(part.state.status, ToolStateStatus.Completed, JSON.stringify(part.state));
  const content = JSON.stringify(part.state.content);
  assert.ok(content.includes(JSON.stringify(expected).slice(1, -1)), content);
};
called("skill", opencode.content.trim());
called("skill_mcp", receipt);
called("execute", receipt);
const reply = child.findLast((part) => part.type === PartKind.Text);
assert.equal(reply?.type === PartKind.Text ? reply.text : undefined, "skills injected");
// Explore still may not edit, use the LSP tools OmO leaves out of its selection, or reach OmO's
// session tools or OpenCode's automation tools through a server that shares their prefix.
const explore = (await agents()).find(({ id }) => id === OmoAgentName.Explore);
assert.ok(explore);
const effect = (action: string) =>
  explore.permissions.findLast(
    (rule) =>
      rule.resource === "*" &&
      (rule.action === action ||
        (rule.action.endsWith("*") && action.startsWith(rule.action.slice(0, -1)))),
  )?.effect;
assert.deepEqual(
  ["edit", "lsp_rename", "session_list", "automation_create", "lsp_symbols", "fixture_ping"].map(
    effect,
  ),
  ["deny", "deny", "deny", "deny", "allow", "allow"],
  JSON.stringify(explore.permissions),
);
console.log(
  JSON.stringify({
    runtime: host.runtime,
    selected: "called",
    base: "called",
    sibling: "unavailable",
    subagent: {
      loadSkills: "injected",
      skill: "loaded",
      skillMcp: "called",
      hostMcp: "called",
      denied: ["edit", "lsp_rename", "session_list", "automation_create"],
    },
  }),
);
