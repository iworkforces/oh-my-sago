import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AgentMode, OmoAgentName, PartKind, ToolStateStatus } from "../../src/enums.js";
import { type CliHost, cliHost } from "./cli-host.js";
import { own, expectNoHooks, expectStarted, startupOf } from "./omsago-duplicate.js";
import { duplicateHostName } from "./omsago-receipts.js";
import { highModel } from "./scripted-provider.js";
import { type FakeTmux, expectNoPanes } from "./omsago-tmux.js";

const agents = z.object({ data: z.array(z.object({ id: z.string() })) });
const session = z.object({ data: z.object({ id: z.string() }) });
const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            type: z.string(),
            name: z.string().optional(),
            text: z.string().optional(),
            state: z.object({ status: z.string(), error: z.json().optional() }).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export async function verifyGuard(
  host: CliHost,
  agent: string,
  directory: string,
): Promise<Readonly<Record<"guard", "passed">>> {
  await Bun.write(join(directory, "guard.txt"), "original");
  const created = session.parse(
    await host.request("/api/session", {
      agent,
      model: { providerID: "omsago-test", id: "scripted" },
    }),
  ).data;
  await host.request(`/api/session/${created.id}/prompt`, { text: "omsago_GUARD" });
  await host.request(`/api/session/${created.id}/command`, { name: "fixture-wait", text: "" });
  const parts = records
    .parse(await host.request(`/api/session/${created.id}/context`))
    .data.flatMap((record) => record.content ?? []);
  const write = parts.find((part) => part.type === PartKind.Tool && part.name === "write");
  assert.equal(write?.state?.status, ToolStateStatus.Error, JSON.stringify(parts));
  assert.match(JSON.stringify(write.state.error), /read/i);
  assert.equal(await readFile(join(directory, "guard.txt"), "utf8"), "original");
  return { guard: "passed" } as const;
}

const lifecycleReceipt = z.object({
  id: z.literal("omsago"),
  event: z.enum(["setup", "cleanup"]),
  instance: z.string(),
  directory: z.string(),
});

export async function lifecycleReceipts(
  directory: string,
): Promise<readonly z.infer<typeof lifecycleReceipt>[]> {
  return (await readFile(join(directory, "cleanup.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => lifecycleReceipt.parse(JSON.parse(line)));
}

export async function verifyLifecycle(
  host: CliHost,
  directory: string,
  plugins: readonly string[],
  tmux: FakeTmux,
): Promise<Readonly<Record<"lifecycle", "passed">>> {
  const active = async () => {
    const events = await lifecycleReceipts(directory);
    return events.filter(
      (event) =>
        event.event === "setup" &&
        !events.some((other) => other.instance === event.instance && other.event === "cleanup"),
    );
  };
  const closed = async (instances: Awaited<ReturnType<typeof active>>) => {
    const events = await lifecycleReceipts(directory);
    assert.ok(instances.length > 0);
    for (const instance of instances)
      assert.equal(
        events.filter((event) => event.event === "cleanup" && event.instance === instance.instance)
          .length,
        1,
        JSON.stringify(events),
      );
  };
  const initial = await active();
  const before = agents
    .parse(await host.request("/api/agent"))
    .data.map((agent) => agent.id)
    .sort();
  await host.request("/api/location/reload", {});
  await host.waitForPlugins(plugins);
  assert.deepEqual(
    agents
      .parse(await host.request("/api/agent"))
      .data.map((agent) => agent.id)
      .sort(),
    before,
  );
  await closed(initial);
  const replaced = await active();
  const config = join(directory, "opencode.json");
  const settings = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(await readFile(config, "utf8")));
  await Bun.write(config, JSON.stringify({ ...settings, plugins: plugins.slice(0, 1) }));
  await host.request("/api/location/reload", {});
  await host.waitForPlugins(plugins.slice(0, 1));
  assert.equal(
    agents
      .parse(await host.request("/api/agent"))
      .data.some((agent) => agent.id.toLowerCase().includes("sisyphus")),
    false,
  );
  await closed(replaced);
  assert.equal((await active()).length, 0);
  await Bun.write(config, JSON.stringify({ ...settings, plugins }));
  await host.request("/api/location/reload", {});
  await host.waitForPlugins(plugins);
  assert.deepEqual(
    agents
      .parse(await host.request("/api/agent"))
      .data.map((agent) => agent.id)
      .sort(),
    before,
  );
  const agent = before.find((id) => id.toLowerCase().startsWith(OmoAgentName.Sisyphus));
  assert.ok(agent !== undefined);
  const created = session.parse(
    await host.request("/api/session", {
      agent,
      model: { providerID: "omsago-test", id: "scripted" },
    }),
  ).data;
  await host.request(`/api/session/${created.id}/prompt`, {
    text: "Load the git-master skill after reload.",
  });
  await host.request(`/api/session/${created.id}/command`, { name: "fixture-wait", text: "" });
  const parts = records
    .parse(await host.request(`/api/session/${created.id}/context`))
    .data.flatMap((record) => record.content ?? []);
  assert.equal(
    parts.filter(
      (part) => part.name === "skill" && part.state?.status === ToolStateStatus.Completed,
    ).length,
    1,
    JSON.stringify(parts),
  );
  // Every reload closed an OmO that held its panes back, and none left a pane manager to attach later.
  await expectNoPanes(tmux);
  return { lifecycle: "passed" } as const;
}

// OmO scans the legacy `plugin` array of a workspace's `.opencode/opencode.json`, which the host
// ignores. Two distinct entries naming OmO make it start nothing; one string twice is one entry.
const legacyEntries = {
  duplicate: ["oh-my-opencode", "oh-my-openagent"],
  single: ["oh-my-opencode"],
  repeated: ["oh-my-opencode", "oh-my-opencode"],
  removed: [],
} as const;
const settings = {
  agent: {
    [own]: {
      mode: AgentMode.Primary,
      description: "The user's own agent",
      model: `${highModel.providerID}/${highModel.id}`,
    },
  },
};

const legacyPlugins = (workspace: string, plugin: readonly string[]) =>
  Bun.write(join(workspace, ".opencode", "opencode.json"), JSON.stringify({ plugin }));

async function placeLegacy(
  directory: string,
  name: string,
  plugin: readonly string[],
): Promise<string> {
  const workspace = join(dirname(directory), name);
  const omo = join(".omo", "omo.json");
  await Bun.write(join(workspace, omo), Bun.file(join(directory, omo)));
  await legacyPlugins(workspace, plugin);
  return workspace;
}

// Removing the entries and reloading the location changes nothing: OmO scans a directory once per
// process, so its setup reads the first scan again.
async function startWithDuplicates(workspace: string, sources: readonly string[]): Promise<void> {
  await using host = await cliHost(workspace, sources, settings, { notices: duplicateHostName });
  const first = await startupOf(host, host);
  expectNoHooks(first);
  const setups = async () =>
    (await lifecycleReceipts(workspace)).filter(({ event }) => event === "setup").length;
  const before = await setups();
  await legacyPlugins(workspace, legacyEntries.removed);
  await host.request("/api/location/reload", {});
  await host.waitForPlugins(sources);
  assert.equal(await setups(), before + 1, "the reload did not run setup again");
  assert.deepEqual(await startupOf(host, host), first);
}

// A new process scans the corrected config. Beside it, one entry and one entry named twice are each
// a single OmO entry, which the duplicate guard does not count.
async function restartCorrected(
  directory: string,
  workspace: string,
  sources: readonly string[],
): Promise<void> {
  await using host = await cliHost(workspace, sources, settings, { notices: "omsago-corrected" });
  expectStarted(await startupOf(host, host));
  for (const name of ["single", "repeated"] as const) {
    const location = host.at(await placeLegacy(directory, `legacy-${name}`, legacyEntries[name]));
    await location.waitForPlugins(sources);
    expectStarted(await startupOf(host, location));
  }
}

/**
 * Starts a host whose legacy config names OmO twice, then a second host once the entries are gone.
 * Only a new process starts OmO again. Each host reports its notices under its own name.
 */
export async function verifyDuplicateStartup(
  directory: string,
  sources: readonly string[],
): Promise<Readonly<Record<"duplicateStartup", "passed">>> {
  const workspace = await placeLegacy(directory, "legacy-duplicate", legacyEntries.duplicate);
  await startWithDuplicates(workspace, sources);
  await restartCorrected(directory, workspace, sources);
  return { duplicateStartup: "passed" } as const;
}
