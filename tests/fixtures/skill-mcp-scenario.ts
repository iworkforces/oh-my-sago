import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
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
for (const name of ["base", "denied"])
  await Bun.write(
    join(directory, ".claude", "skills", name, "SKILL.md"),
    skill(`fixture-mcp-${name}`),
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
// of OpenCode's automation tools. The rules name a skill's MCP server and an OpenCode skill.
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
  permissions: [
    { action: "skill_mcp", resource: "fixture-mcp-denied_*", effect: "deny" },
    { action: "skill", resource: "report", effect: "deny" },
  ],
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
const prompt = async (agent: string, text: string, timeout: number) => {
  const { id } = await native.session.create({
    location: { directory },
    agent,
    model: testModel,
  });
  const options = { signal: AbortSignal.timeout(timeout) };
  await native.session.prompt({ sessionID: id, text }, options);
  await native.experimental.session.wait({ sessionID: id }, options);
  return id;
};
const parts = async (sessionID: string) =>
  (await native.session.context({ sessionID }, { signal: AbortSignal.timeout(20_000) })).flatMap(
    (record) => (record.type === "assistant" ? record.content : []),
  );
type Parts = Awaited<ReturnType<typeof parts>>;
const toolCall = (from: Parts, name: string, skillName?: string) => {
  const part = from.find(
    (item) =>
      item.type === PartKind.Tool &&
      item.name === name &&
      (skillName === undefined ||
        z.object({ name: z.string() }).safeParse(item.state.input).data?.name === skillName),
  );
  assert.ok(part?.type === PartKind.Tool, JSON.stringify(from));
  return part;
};
const output = (part: ReturnType<typeof toolCall>) => {
  assert.equal(part.state.status, ToolStateStatus.Completed, JSON.stringify(part.state));
  return JSON.stringify(part.state.content);
};
const refused = (part: ReturnType<typeof toolCall>) => {
  assert.equal(part.state.status, "error", JSON.stringify(part.state));
  assert.ok(JSON.stringify(part.state).includes("Permission denied"), JSON.stringify(part.state));
};
const baseDirectory = (part: ReturnType<typeof toolCall>) =>
  z.string().parse(/\*\*Base directory\*\*: ([^"\\]+)/.exec(output(part))?.[1]);
for (const name of [
  "fixture-mcp-selected",
  "fixture-mcp-base",
  "fixture-mcp-sibling",
  "fixture-mcp-denied",
]) {
  const session = await parts(await prompt("build", name, 20_000));
  const result = toolCall(session, "skill_mcp");
  if (name === "fixture-mcp-sibling") {
    assert.equal(result.state.status, "error", JSON.stringify(result.state));
    assert.ok(JSON.stringify(result.state).includes("not found"), JSON.stringify(result.state));
  } else if (name === "fixture-mcp-denied") {
    const denied = session.flatMap((part) =>
      part.type === PartKind.Tool && part.name === "skill_mcp" ? [part] : [],
    );
    assert.equal(denied.length, 2, JSON.stringify(denied));
    for (const part of denied) refused(part);
  } else assert.ok(output(result).includes(receipt), JSON.stringify(result.state));
}
// OmO's built-in skills load from its package, OmO's `browser` despite OpenCode's own skill of that
// ID, and an OpenCode skill is checked by its ID.
const omoSkills = join(
  dirname(
    realpathSync(
      Bun.resolveSync("oh-my-openagent", fileURLToPath(new URL("../../src/", import.meta.url))),
    ),
  ),
  "skills",
);
const fromOmo = (part: ReturnType<typeof toolCall>, name: string) => {
  assert.equal(realpathSync(baseDirectory(part)), realpathSync(join(omoSkills, name)));
};
const loaded = await parts(await prompt("build", "fixture-skills", 20_000));
// The pinned OmO still accepts the old ID, but its bundled skill now lives under `git`.
fromOmo(toolCall(loaded, "skill", "git-master"), "git");
fromOmo(toolCall(loaded, "skill", "browser"), "browser");
refused(toolCall(loaded, "skill", "Report"));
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
const explore = async () => {
  const found = (await agents()).find(({ id }) => id === OmoAgentName.Explore);
  assert.ok(found);
  return found;
};
// The host connects the fixture server after setup; wait for the agent update that lets explore
// reach it.
const reachable = async () => {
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
    while (!(await explore()).permissions.some(({ action }) => action === "fixture_*"))
      await next();
  } finally {
    watching.abort();
  }
};
// Explore still may not edit, use the LSP tools OmO leaves out of its selection, or reach OmO's
// session tools or OpenCode's automation tools through a server that shares their prefix.
const actions = [
  "edit",
  "lsp_rename",
  "session_list",
  "automation_create",
  "lsp_symbols",
  "fixture_ping",
];
const expected = ["deny", "deny", "deny", "deny", "allow", "allow"];
const effects = async () => {
  const { permissions } = await explore();
  const effect = (action: string) =>
    permissions.findLast(
      (rule) =>
        rule.resource === "*" &&
        (rule.action === action ||
          (rule.action.endsWith("*") && action.startsWith(rule.action.slice(0, -1)))),
    )?.effect;
  assert.deepEqual(actions.map(effect), expected, JSON.stringify(permissions));
};
await reachable();
const sisyphus = (await agents()).find(({ id }) =>
  id.toLowerCase().startsWith(OmoAgentName.Sisyphus),
);
assert.ok(sisyphus);
const parent = await prompt(sisyphus.id, "fixture-subagent", 40_000);
const task = toolCall(await parts(parent), "task");
assert.equal(task.state.status, ToolStateStatus.Completed, JSON.stringify(task.state));
const children = z
  .object({ data: z.array(z.object({ id: z.string(), parentID: z.string().optional() })) })
  .parse(await host.request("/api/session"))
  .data.filter(({ parentID }) => parentID === parent);
assert.equal(children.length, 1, JSON.stringify({ task: task.state, children }));
const child = await parts(z.string().parse(children[0]?.id));
const includes = (part: ReturnType<typeof toolCall>, text: string) => {
  assert.ok(output(part).includes(JSON.stringify(text).slice(1, -1)), output(part));
};
const hostSkill = toolCall(child, "skill", "OpenCode");
includes(hostSkill, opencode.content.trim());
assert.equal(baseDirectory(hostSkill), "skill://opencode");
fromOmo(toolCall(child, "skill", "browser"), "browser");
includes(toolCall(child, "skill_mcp"), receipt);
includes(toolCall(child, "execute"), receipt);
const reply = child.findLast((part) => part.type === PartKind.Text);
assert.equal(reply?.type === PartKind.Text ? reply.text : undefined, "skills injected");
await effects();
// A reload finds the servers connected, and still tells OpenCode's tools from a server's.
await host.request("/api/location/reload", {});
await host.waitForPlugins(plugins);
await reachable();
await effects();
console.log(
  JSON.stringify({
    runtime: host.runtime,
    selected: "called",
    base: "called",
    sibling: "unavailable",
    denied: "refused",
    builtin: { gitMaster: "loaded", browser: "loaded", report: "refused" },
    subagent: {
      loadSkills: "injected",
      skill: "skill://opencode",
      builtin: "loaded",
      skillMcp: "called",
      hostMcp: "called",
      denied: ["edit", "lsp_rename", "session_list", "automation_create"],
    },
    reload: "denied",
  }),
);
