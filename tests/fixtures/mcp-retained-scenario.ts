import { watch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { type CliHost, cliHost } from "./cli-host.js";
import {
  effectOf,
  explore,
  exploreAllows,
  mcpFixture,
  until,
  writeOmoConfig,
} from "./mcp-fixture.js";

const directory = z.string().min(1).parse(process.argv[2]);
await using mcp = mcpFixture({ "/late": "pong" });
await writeOmoConfig(directory);
const local = (name: string) => fileURLToPath(new URL(`./${name}/`, import.meta.url));
const plugins = ["skill-mcp-plugin", "omsago-plugin"].map(local);
// OpenCode saves a server's tools under its whole definition, so both phases pass this one.
const settings = {
  mcp: { servers: { fixture: { type: "remote", url: mcp.url("/fixture") } } },
};
const options = { notices: "mcp-retained" };
const status = async (host: CliHost, name: string) =>
  z
    .object({
      data: z.array(z.object({ name: z.string(), status: z.object({ status: z.string() }) })),
    })
    .parse(await host.request("/api/mcp"))
    .data.find((server) => server.name === name)?.status.status;
const connected = (host: CliHost) =>
  until(
    host,
    "mcp.status.changed",
    async () => (await status(host, "fixture")) === "connected",
    "fixture to connect",
  );
// The probe reports once the host has registered the saved tool of the pending server.
const retained = async () => {
  const file = join(directory, "mcp-retained.json");
  const found = Promise.withResolvers<unknown>();
  const read = async () => {
    try {
      if (await Bun.file(file).exists()) found.resolve(await Bun.file(file).json());
    } catch (error) {
      found.reject(error);
    }
  };
  const timeout = AbortSignal.timeout(20_000);
  const expire = () => {
    found.reject(new Error("The probe never saw the saved tool registered while pending"));
  };
  timeout.addEventListener("abort", expire, { once: true });
  const watcher = watch(directory, () => {
    void read();
  });
  try {
    await read();
    return z
      .object({ tool: z.literal("fixture_ping"), status: z.literal("pending") })
      .parse(await found.promise);
  } finally {
    watcher.close();
    timeout.removeEventListener("abort", expire);
  }
};

// The first host connects the server, which makes OpenCode save its tools.
const saved = await (async () => {
  await using host = await cliHost(directory, plugins, settings, options);
  await connected(host);
  return await status(host, "fixture");
})();

// The restart holds the server's startup, so OpenCode registers the saved tools while it is pending.
mcp.hold("/fixture");
await using host = await cliHost(
  directory,
  [...plugins, local("mcp-retained-plugin")],
  settings,
  options,
);
try {
  const registered = await retained();
  // A server added now changes the status list, and omsago lists the registered tools again.
  const native = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
  const add = (server: string) =>
    native.experimental.mcp.add({
      server,
      config: { type: "remote", url: mcp.url(`/${server}`) },
    });
  await add("late");
  await exploreAllows(host, "late_*");
  const effects = async () => {
    const { permissions } = await explore(host);
    return {
      fixture_ping: effectOf(permissions, "fixture_ping"),
      edit: effectOf(permissions, "edit"),
    };
  };
  const afterBarrier = await effects();
  mcp.release("/fixture");
  await connected(host);
  // Another server added after the connect makes omsago list the tools once more, so the read
  // below follows a listing that saw the first server connected.
  await add("after");
  await exploreAllows(host, "after_*");
  console.log(
    JSON.stringify({
      runtime: host.runtime,
      saved,
      retained: `registered-while-${registered.status}`,
      marker: "late-allowed",
      afterBarrier,
      afterConnect: { fixture: await status(host, "fixture"), ...(await effects()) },
    }),
  );
} finally {
  mcp.release("/fixture");
}
