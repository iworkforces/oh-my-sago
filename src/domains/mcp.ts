import type { Config } from "@opencode-ai/sdk";
import { Mcp, type Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { z } from "zod";
import { CompatibilityError, errorMessage, plainInput } from "./value.js";
import { abortedBy } from "../client/signal.js";
import { McpEventType, McpServerType } from "../enums.js";

/** Legacy configs may only toggle a server defined elsewhere; the SDK type omits that shape. */
type LegacyServer = NonNullable<Config["mcp"]>[string] | { readonly type?: undefined };
type ServerChange =
  | { readonly name: string; readonly toggle: boolean }
  | { readonly name: string; readonly definition: Mcp.ServerConfig };

const disabling = z.looseObject({ enabled: z.literal(false) });

function prepareServer(name: string, server: LegacyServer): ServerChange {
  if (server.type === undefined) {
    return { name, toggle: z.object({ enabled: z.boolean() }).strict().parse(server).enabled };
  }
  const { enabled, timeout } = server;
  const common = {
    ...(enabled === undefined ? {} : { disabled: !enabled }),
    ...(timeout === undefined
      ? {}
      : {
          timeout: new Mcp.TimeoutConfig({
            startup: timeout,
            catalog: timeout,
            execution: timeout,
          }),
        }),
  };
  switch (server.type) {
    case McpServerType.Local:
      return {
        name,
        definition: new Mcp.LocalConfig({
          type: McpServerType.Local,
          command: server.command,
          ...common,
          ...(server.environment === undefined ? {} : { environment: server.environment }),
        }),
      };
    case McpServerType.Remote: {
      const oauth = server.oauth;
      return {
        name,
        definition: new Mcp.RemoteConfig({
          type: McpServerType.Remote,
          url: server.url,
          ...common,
          ...(server.headers === undefined ? {} : { headers: server.headers }),
          ...(oauth === undefined
            ? {}
            : {
                oauth:
                  oauth === false
                    ? false
                    : new Mcp.OAuthConfig({
                        ...(oauth.clientId === undefined ? {} : { client_id: oauth.clientId }),
                        ...(oauth.clientSecret === undefined
                          ? {}
                          : { client_secret: oauth.clientSecret }),
                        ...(oauth.scope === undefined ? {} : { scope: oauth.scope }),
                      }),
              }),
        }),
      };
    }
    default:
      throw new CompatibilityError(`MCP ${name} has an unsupported type`);
  }
}

export async function registerMcp(context: Plugin.Context, config: Config): Promise<Registration> {
  const legacy: Readonly<Record<string, LegacyServer>> = config.mcp ?? {};
  const servers: ServerChange[] = [];
  for (const [name, server] of Object.entries(legacy)) {
    try {
      servers.push(prepareServer(name, server));
    } catch (error) {
      // A malformed entry never undoes a disable: the server still turns off if it is configured.
      const disable = disabling.safeParse(server).success;
      console.warn(
        disable
          ? "omsago: Disabling MCP server despite a malformed entry"
          : "omsago: Skipping MCP server with a malformed entry",
        { server: name, reason: errorMessage(error) },
      );
      if (disable) servers.push({ name, toggle: false });
    }
  }
  const unresolved = new Set<string>();
  const shadowed = new Set<string>();
  return context.mcp.transform((editor) => {
    for (const server of servers) {
      if ("toggle" in server) {
        if (editor.get(server.name) === undefined) {
          // Only the host state knows whether a definition exists, and reloads rerun this callback.
          if (server.toggle && !unresolved.has(server.name)) {
            unresolved.add(server.name);
            console.warn("omsago: Skipping MCP server that has no definition to enable", {
              server: server.name,
            });
          }
          continue;
        }
        editor.update(server.name, (entry) => {
          entry.disabled = !server.toggle;
        });
      } else if (editor.get(server.name) === undefined) editor.set(server.name, server.definition);
      else if (!shadowed.has(server.name)) {
        // The user's own configuration registers first, and its definition outranks OmO's.
        shadowed.add(server.name);
        console.warn("omsago: Keeping the configured MCP server over OmO's definition", {
          server: server.name,
        });
      }
    }
  });
}

/**
 * A name as OpenCode spells it in an action, with characters other than letters, digits, `_` and
 * `-` replaced by `_`.
 */
function actionName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** The prefix of an MCP server's tool actions, which OpenCode names `<server>_<tool>`. */
function actionPrefix(server: string): string {
  return `${actionName(server)}_`;
}

/** The action OpenCode gives `tool` of MCP server `server`. */
export function mcpAction(server: string, tool: string): string {
  return `${actionPrefix(server)}${actionName(tool)}`;
}

export interface McpServers {
  /**
   * The action prefixes of the servers known now, leaving out a server whose prefix it shares
   * with tools of OpenCode or a plugin, such as a server named `automation` or `session`.
   */
  readonly prefixes: () => ReadonlySet<string>;
  readonly dispose: () => Promise<void>;
}

/**
 * Tracks the MCP servers here, counting OmO's before they register, and calls `changed` when
 * their prefixes change. Host servers can still be appearing after setup. `tools` names the
 * tools registered after this call, such as OmO's.
 */
export async function watchMcpServers(
  context: Plugin.Context,
  config: Config,
  tools: readonly string[],
  changed: () => Promise<void>,
): Promise<McpServers> {
  const location = { directory: context.location.directory };
  const connected = new Set<string>();
  const shared = new Set<string>();
  const list = async (): Promise<ReadonlySet<string>> => {
    // A server's tools register only after it connects, and take plain JSON Schema as input. A
    // tool listed before its namespace's server shows as connected, or with another input, belongs
    // to OpenCode or a plugin.
    const registered = await context.tool.list();
    const servers = (await context.mcp.list({ location })).data;
    for (const { name, status } of servers)
      if (status.status === "connected") connected.add(actionPrefix(name));
    const prefixes = new Set(
      [...Object.keys(config.mcp ?? {}), ...servers.map(({ name }) => name)].map(actionPrefix),
    );
    const others = [...tools];
    for (const { id, options, input } of registered) {
      const namespace =
        options?.namespace === undefined ? undefined : actionPrefix(options.namespace);
      if (namespace !== undefined && (!connected.has(namespace) || !plainInput(input)))
        shared.add(namespace);
      if (namespace === undefined || !prefixes.has(namespace)) others.push(id);
    }
    return new Set(
      Array.from(prefixes).filter(
        (prefix) => !shared.has(prefix) && !others.some((id) => id.startsWith(prefix)),
      ),
    );
  };
  const controller = new AbortController();
  const { signal } = controller;
  const subscription = context.event.subscribe({ types: [McpEventType.StatusChanged], signal });
  const updates = subscription[Symbol.asyncIterator]();
  const next = () => {
    const update = updates.next();
    // Awaited later; meanwhile a failing stream must not leave an unhandled rejection.
    update.catch(() => undefined);
    return update;
  };
  // Subscribe before the first listing so a server that appears meanwhile is not missed.
  let pending = next();
  let prefixes: ReadonlySet<string>;
  try {
    prefixes = await list();
  } catch (error) {
    controller.abort();
    await pending.catch((reason: unknown) => {
      if (!abortedBy(signal, reason))
        console.warn("omsago: Stopped watching MCP servers", { reason: errorMessage(reason) });
    });
    throw error;
  }
  const watch = (async () => {
    for (;;) {
      const update = await pending;
      if (update.done === true) return;
      pending = next();
      const previous = prefixes;
      try {
        const current = await list();
        if (signal.aborted) return;
        if (current.size === previous.size && Array.from(current).every((p) => previous.has(p)))
          continue;
        prefixes = current;
        await changed();
      } catch (error) {
        if (abortedBy(signal, error)) return;
        // The next update retries the change.
        prefixes = previous;
        console.warn("omsago: Could not apply an MCP server change", {
          reason: errorMessage(error),
        });
      }
    }
  })().catch((error: unknown) => {
    if (!abortedBy(signal, error))
      console.warn("omsago: Stopped watching MCP servers", { reason: errorMessage(error) });
  });
  return {
    prefixes: () => prefixes,
    async dispose() {
      controller.abort();
      await watch;
    },
  };
}
