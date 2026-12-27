import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { OmoAgentName } from "../../src/enums.js";
import type { CliHost } from "./cli-host.js";

export interface McpFixture extends AsyncDisposable {
  /** The text every tool call returns. */
  readonly receipt: string;
  /** The URL of the server at `path`. OpenCode treats each path as a server of its own. */
  readonly url: (path?: string) => string;
  /** Holds the `initialize` of the server at `path` until `release`, which keeps it pending. */
  readonly hold: (path: string) => void;
  readonly release: (path: string) => void;
}

/**
 * Starts a fake MCP server on one local port. The server at each path offers one tool, `ping`
 * unless `tools` names another for that path.
 */
export function mcpFixture(tools: Readonly<Record<string, string>> = {}): McpFixture {
  const receipt = crypto.randomUUID();
  const held = new Map<string, PromiseWithResolvers<void>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A held `initialize` outlasts Bun's default idle timeout of ten seconds.
    idleTimeout: 120,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { pathname } = new URL(request.url);
      const tool = tools[pathname] ?? "ping";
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
          await held.get(pathname)?.promise;
          return reply({
            protocolVersion: params?.["protocolVersion"],
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          });
        case "tools/list":
          return reply({ tools: [{ name: tool, inputSchema: { type: "object" } }] });
        case "tools/call":
          assert.equal(params?.["name"], tool);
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
  const release = (path: string) => {
    held.get(path)?.resolve();
    held.delete(path);
  };
  return {
    receipt,
    url: (path = "/") => new URL(path, server.url).href,
    hold(path) {
      if (!held.has(path)) held.set(path, Promise.withResolvers());
    },
    release,
    async [Symbol.asyncDispose]() {
      for (const path of [...held.keys()]) release(path);
      await server.stop(true);
    },
  };
}

/**
 * Writes OmO's config for a scenario workspace, with the scripted model and the given settings for
 * each of `agents`, and points both config readers at one document.
 */
export async function writeOmoConfig(
  directory: string,
  agents: Partial<Record<OmoAgentName, object>> = {
    [OmoAgentName.Sisyphus]: {},
    [OmoAgentName.Explore]: {},
  },
): Promise<void> {
  await Bun.write(
    join(directory, ".omo", "omo.json"),
    JSON.stringify({
      "[opencode]": {
        telemetry: false,
        model_fallback: false,
        disabled_mcps: ["websearch", "context7", "grep_app"],
        agents: Object.fromEntries(
          Object.entries(agents).map(([name, settings]) => [
            name,
            { model: "omsago-test/scripted", ...settings },
          ]),
        ),
      },
    }),
  );
  // cliHost pins OPENCODE_CONFIG; use the same .opencode document for both config readers.
  await mkdir(join(directory, ".opencode"));
  await symlink(join(".opencode", "opencode.json"), join(directory, "opencode.json"));
}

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

type Agent = z.infer<typeof agentInventory>["data"][number];

export const agents = async (host: CliHost): Promise<Agent[]> =>
  agentInventory.parse(await host.request("/api/agent")).data;

export const explore = async (host: CliHost): Promise<Agent> => {
  const found = (await agents(host)).find(({ id }) => id === OmoAgentName.Explore);
  assert.ok(found);
  return found;
};

/** The effect of the last rule that covers `action` for every resource. */
export const effectOf = (permissions: Agent["permissions"], action: string): string | undefined =>
  permissions.findLast(
    (rule) =>
      rule.resource === "*" &&
      (rule.action === action ||
        (rule.action.endsWith("*") && action.startsWith(rule.action.slice(0, -1)))),
  )?.effect;

/**
 * Waits up to 20 s for `ready`. It checks once the subscription is up, so a change made before
 * the call counts, and again after each event of `type`.
 */
export async function until(
  host: CliHost,
  type: "agent.updated" | "mcp.status.changed",
  ready: () => Promise<boolean>,
  what: string,
): Promise<void> {
  const native = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
  const watching = new AbortController();
  const timeout = AbortSignal.timeout(20_000);
  try {
    const stream = native.event.subscribe({
      types: [type],
      signal: AbortSignal.any([watching.signal, timeout]),
    });
    const updates = stream[Symbol.asyncIterator]();
    const next = async () => {
      const result = await updates.next();
      assert.ok(result.done !== true, "The event subscription ended");
      return result.value;
    };
    assert.equal((await next()).type, "server.connected");
    while (!(await ready())) await next();
  } catch (error) {
    if (!timeout.aborted) throw error;
    throw new Error(`Timed out waiting for ${what}`, { cause: error });
  } finally {
    watching.abort();
  }
}

/** Waits until OmO's explore holds an allow rule for `action`, such as a server's `<server>_*`. */
export const exploreAllows = (host: CliHost, action: string): Promise<void> =>
  until(
    host,
    "agent.updated",
    async () =>
      (await explore(host)).permissions.some(
        (rule) => rule.action === action && rule.effect === "allow",
      ),
    `explore to allow ${action}`,
  );
