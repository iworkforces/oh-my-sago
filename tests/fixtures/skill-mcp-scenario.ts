import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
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
      agents: { sisyphus: { model: "omsago-test/scripted" } },
    },
  }),
);
// cliHost pins OPENCODE_CONFIG; use the same .opencode document for both config readers.
await mkdir(join(directory, ".opencode"));
await symlink(join(".opencode", "opencode.json"), join(directory, "opencode.json"));
const plugins = ["./skill-mcp-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
await using host = await cliHost(directory, plugins, { skills: [source] });
const inventory = z
  .object({ data: z.array(z.object({ name: z.string(), path: z.string() })) })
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
console.log(
  JSON.stringify({
    runtime: host.runtime,
    selected: "called",
    base: "called",
    sibling: "unavailable",
  }),
);
