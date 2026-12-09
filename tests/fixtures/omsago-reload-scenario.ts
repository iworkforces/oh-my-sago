import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AgentMode,
  OmoAgentName,
  PermissionEffect,
  RecordType,
  SessionOutcome,
} from "../../src/enums.js";
import { cliHost, type CliLocation } from "./cli-host.js";
import { lifecycleReceipts } from "./omsago-lifecycle.js";
import type { ReloadReceipt } from "./omsago-receipts.js";
import { reloadFixture } from "./provider-plugin/index.js";
import { testModel } from "./scripted-provider.js";

const session = z.object({
  id: z.string(),
  parentID: z.string().optional(),
  outcome: z.enum(SessionOutcome).optional(),
  location: z.object({ directory: z.string() }),
  time: z.object({ busy: z.number().optional(), idle: z.number().optional() }),
});
const item = z.object({ data: session });
const list = z.object({ data: z.array(session) });
const history = z.object({
  data: z.array(
    z.object({ type: z.string(), metadata: z.record(z.string(), z.json()).optional() }),
  ),
});

type Delegation = Readonly<{ directory: string; parentID: string; childID: string }>;

const busy = ({ time }: z.infer<typeof session>) => (time.busy ?? 0) > (time.idle ?? 0);
const get = async (host: CliLocation, id: string) =>
  item.parse(await host.request(`/api/session/${id}`)).data;
const command = (host: CliLocation, id: string, name: string, text = "") =>
  host.request(`/api/session/${id}/command`, { name, text });

async function launch(host: CliLocation, directory: string, agent: string): Promise<Delegation> {
  const parent = item.parse(
    await host.request("/api/session", { location: { directory }, agent, model: testModel }),
  ).data;
  assert.equal(parent.location.directory, directory);
  const { id: parentID } = parent;
  await host.request(`/api/session/${parentID}/prompt`, { text: reloadFixture.launch });
  await command(host, parentID, reloadFixture.entered);
  await command(host, parentID, "fixture-wait");
  const children = list
    .parse(await host.request("/api/session"))
    .data.filter((entry) => entry.parentID === parentID);
  assert.equal(children.length, 1, JSON.stringify(children));
  const [child] = children;
  assert.ok(child && busy(child), "The delegated request must be held in its scripted provider");
  assert.equal(child.location.directory, directory);
  return { directory, parentID, childID: child.id };
}

async function reports(host: CliLocation, parentID: string) {
  const records = history.parse(await host.request(`/api/session/${parentID}/context`)).data;
  return records.flatMap((record) =>
    record.type === RecordType.Synthetic && record.metadata?.["source"] === "subagent"
      ? [record.metadata["childID"]]
      : [],
  );
}

async function finish(
  host: CliLocation,
  { directory, parentID, childID }: Delegation,
  outcome: SessionOutcome,
): Promise<void> {
  await Bun.write(join(directory, reloadFixture.release(childID)), "");
  await command(host, parentID, "fixture-wait-reports", "1");
  const child = await get(host, childID);
  assert.deepEqual(
    { parentID: child.parentID, directory: child.location.directory, outcome: child.outcome },
    { parentID, directory, outcome },
    JSON.stringify(child),
  );
}

async function assertRebuilt(
  directory: string,
  initial: Awaited<ReturnType<typeof lifecycleReceipts>>[number],
): Promise<void> {
  const deadline = AbortSignal.timeout(10_000);
  let events = await lifecycleReceipts(directory);
  // A still-running turn can retain the old location after the new one activates.
  while (events.length < 3 && !deadline.aborted) {
    await delay(25);
    events = await lifecycleReceipts(directory);
  }
  assert.equal(events.length, 3, JSON.stringify(events));
  assert.deepEqual(
    events.filter((event) => event.event === "cleanup"),
    [{ ...initial, event: "cleanup" }],
  );
  const [before, after] = events.filter((event) => event.event === "setup");
  assert.deepEqual(before, initial);
  assert.ok(after?.directory === directory && after.instance !== initial.instance);
}

const directory = z.string().min(1).parse(process.argv[2]);
const first = join(directory, "first");
const second = join(directory, "second");
const agent = "reload-parent";
for (const root of [first, second]) {
  await mkdir(join(root, ".omo"), { recursive: true });
  await Bun.write(
    join(root, ".omo", "omo.json"),
    JSON.stringify({
      "[opencode]": {
        telemetry: false,
        model_fallback: false,
        disabled_mcps: ["websearch", "context7", "grep_app"],
        disabled_hooks: ["todo-continuation-enforcer"],
        agents: { [OmoAgentName.Explore]: { model: `${testModel.providerID}/${testModel.id}` } },
      },
    }),
  );
}
const sources = ["./provider-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
await using host = await cliHost(
  first,
  sources,
  {
    agent: { [agent]: { mode: AgentMode.Primary, permission: { task: PermissionEffect.Allow } } },
    default_agent: agent,
  },
  { notices: "omsago-reload" },
);
const other = host.at(second);
await other.waitForPlugins(sources);
const [a, b] = await Promise.all([launch(host, first, agent), launch(other, second, agent)]);
assert.notEqual(a.childID, b.childID);
const [[firstSetup], [secondSetup]] = await Promise.all([
  lifecycleReceipts(first),
  lifecycleReceipts(second),
]);
assert.ok(firstSetup?.event === "setup" && firstSetup.directory === first);
assert.ok(secondSetup?.event === "setup" && secondSetup.directory === second);

// Reload is host-wide. Each held step can drain; OmO aborts its running children on disposal.
await host.request("/api/location/reload", {});
await Promise.all([host.waitForPlugins(sources), other.waitForPlugins(sources)]);
assert.ok(busy(await get(host, a.childID)), "The first child stopped during reload");
assert.ok(busy(await get(other, b.childID)), "The second child stopped during reload");
await finish(other, b, SessionOutcome.Interrupted);
assert.ok(busy(await get(host, a.childID)), "Releasing the second child also released the first");
await finish(host, a, SessionOutcome.Interrupted);
await Promise.all([assertRebuilt(first, firstSetup), assertRebuilt(second, secondSetup)]);

const [newA, newB] = await Promise.all([launch(host, first, agent), launch(other, second, agent)]);
await Promise.all([
  finish(host, newA, SessionOutcome.Succeeded),
  finish(other, newB, SessionOutcome.Succeeded),
]);
for (const [location, delegation] of [
  [host, a],
  [other, b],
  [host, newA],
  [other, newB],
] as const) {
  assert.deepEqual(await reports(location, delegation.parentID), [delegation.childID]);
}
console.log(JSON.stringify({ locationReload: "passed" } satisfies ReloadReceipt));
