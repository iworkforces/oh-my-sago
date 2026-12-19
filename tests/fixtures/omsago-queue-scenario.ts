import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AgentMode,
  NativeTool,
  OmoAgentName,
  PartKind,
  PermissionEffect,
  RecordType,
  TodoStatus,
  ToolStateStatus,
  todoStatuses,
} from "../../src/enums.js";
import { cliHost, type CliLocation } from "./cli-host.js";
import type { QueueReceipt } from "./omsago-receipts.js";
import { queueFixture } from "./queue-provider-plugin/index.js";
import { testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
await mkdir(join(directory, ".omo"));
await Bun.write(
  join(directory, ".omo", "omo.json"),
  JSON.stringify({
    "[opencode]": {
      telemetry: false,
      model_fallback: false,
      disabled_mcps: ["websearch", "context7", "grep_app"],
      disabled_skills: ["security-research", "security-review"],
      disabled_hooks: ["todo-continuation-enforcer"],
      agents: { [OmoAgentName.Explore]: { model: "omsago-test/scripted" } },
      background_task: { defaultConcurrency: 1 },
    },
  }),
);
const sources = ["./queue-provider-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
const agent = "queue-parent";
await using host = await cliHost(
  directory,
  sources,
  {
    // OmO denies `task` globally and allows it for its own primary agents, as this parent needs.
    agent: {
      [agent]: {
        mode: AgentMode.Primary,
        description: "The isolated queue test parent",
        permission: { task: PermissionEffect.Allow },
      },
    },
    default_agent: agent,
    experimental: { todo: true },
  },
  { notices: "omsago-queue" },
);

const session = z.object({
  id: z.string(),
  parentID: z.string().optional(),
  location: z.object({ directory: z.string() }),
  time: z.object({ busy: z.number().optional(), idle: z.number().optional() }),
});
// Loose, so a record keeps keys the schema does not name, such as a message's text: the checks
// that a parent never hears of the queued task read the whole history.
const records = z.object({
  data: z.array(
    z.looseObject({
      type: z.string(),
      metadata: z.record(z.string(), z.json()).optional(),
      content: z
        .array(
          z.looseObject({
            type: z.string(),
            name: z.string().optional(),
            state: z
              .object({
                status: z.string(),
                content: z.json().optional(),
                metadata: z.record(z.string(), z.json()).optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});
type Records = z.infer<typeof records>["data"];
const todoList = z.array(z.object({ content: z.string(), status: z.enum(todoStatuses) }));
const busy = ({ time }: z.infer<typeof session>) => (time.busy ?? 0) > (time.idle ?? 0);

/** One location's sessions, read through requests scoped to that location. */
function sessionsAt(where: CliLocation, location: string) {
  // The host lists the sessions of every location.
  const list = async () =>
    z
      .object({ data: z.array(session) })
      .parse(await where.request("/api/session"))
      .data.filter((entry) => entry.location.directory === location);
  return {
    list,
    children: async (id: string) => (await list()).filter((entry) => entry.parentID === id),
    create: async () =>
      z.object({ data: session }).parse(
        await where.request("/api/session", {
          location: { directory: location },
          agent,
          model: testModel,
        }),
      ).data.id,
    get: async (id: string) =>
      z.object({ data: session }).parse(await where.request(`/api/session/${id}`)).data,
    records: async (id: string) =>
      records.parse(await where.request(`/api/session/${id}/context`)).data,
    command: (id: string, name: string) =>
      where.request(`/api/session/${id}/command`, { name, text: "" }),
  };
}
const parts = (data: Records) =>
  data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []));
const todoWrites = (data: Records) =>
  parts(data).flatMap((part) =>
    part.name === NativeTool.TodoWrite && part.state?.status === ToolStateStatus.Completed
      ? [todoList.parse(part.state.metadata?.["todos"])]
      : [],
  );
/** The model steps a parent took, and the queued starts it was told of. */
const activity = (data: Records) => ({
  steps: data.filter((record) => record.type === RecordType.Assistant).length,
  starts: data.flatMap((record) =>
    record.type === RecordType.Synthetic && record.metadata?.["source"] === "omsago.queued-start"
      ? [{ taskID: record.metadata["taskID"], childID: record.metadata["childID"] }]
      : [],
  ),
});

const here = sessionsAt(host, directory);

// Keep the blocker under a different parent: its completion notification cannot wake our parent.
const blockerParent = await here.create();
await host.request(`/api/session/${blockerParent}/prompt`, { text: queueFixture.reserve });
await here.command(blockerParent, "fixture-queue-blocker-entered");

const parent = await here.create();
await host.request(`/api/session/${parent}/prompt`, { text: queueFixture.launch });
const deadline = AbortSignal.timeout(67_000); // The pinned task tool waits 60s for a session ID.
let launch;
while (!deadline.aborted) {
  launch = parts(await here.records(parent)).find(
    (part) =>
      part.type === PartKind.Tool &&
      part.name === "task" &&
      part.state?.status === ToolStateStatus.Completed,
  )?.state;
  if (launch !== undefined && !busy(await here.get(parent))) break;
  await Bun.sleep(100);
}
assert.ok(launch && !deadline.aborted, "queued task did not return to an idle parent");
const launchOutput = JSON.stringify(launch.content);
const taskID = launchOutput?.match(/\bbg_[a-f0-9]{8}\b/)?.[0];
assert.ok(taskID !== undefined, `OmO did not return a background task ID: ${launchOutput}`);
assert.match(launchOutput, /Status: pending/);
assert.deepEqual(await here.children(parent), [], "queued work must not have a native child yet");
const pending = [
  { content: queueFixture.deferred, status: TodoStatus.Pending },
  { content: queueFixture.unrelated, status: TodoStatus.InProgress },
];
const queued = await here.records(parent);
assert.deepEqual(
  todoWrites(queued),
  [pending],
  "the idle parent must still show queued work as pending",
);

// A second location opens only now, so OmO registers its client there after the task is queued. Its
// parent holds the same pending row and queues nothing, which adds no queue wait: only a start
// meant for another parent can change it.
const second = join(directory, queueFixture.controlLocation);
await mkdir(join(second, ".omo"), { recursive: true });
await Bun.write(
  join(second, ".omo", "omo.json"),
  await Bun.file(join(directory, ".omo", "omo.json")).text(),
);
const other = host.at(second);
await other.waitForPlugins(sources);
const there = sessionsAt(other, second);
const control = await there.create();
assert.equal((await there.get(control)).location.directory, second);
await other.request(`/api/session/${control}/prompt`, { text: queueFixture.control });
await there.command(control, "fixture-wait");
const parked = await there.records(control);
assert.deepEqual(
  todoWrites(parked),
  [pending],
  "the other location's parent must hold pending work before the release",
);

await here.command(blockerParent, "fixture-queue-release-blocker");
await here.command(blockerParent, "fixture-queue-deferred-entered");
const admitted = await here.children(parent);
assert.equal(admitted.length, 1, "admission must create one child for the queued parent");
const child = admitted[0];
assert.ok(child && busy(child), "the admitted child must be held in its scripted model");

const wakeDeadline = AbortSignal.timeout(8_000);
let writes = todoWrites(await here.records(parent));
while (writes.length === 1 && !wakeDeadline.aborted) {
  await Bun.sleep(50);
  writes = todoWrites(await here.records(parent));
}
assert.deepEqual(
  writes,
  [
    pending,
    [
      { content: queueFixture.deferred, status: TodoStatus.InProgress },
      { content: queueFixture.unrelated, status: TodoStatus.InProgress },
    ],
  ],
  `idle parent did not update native Todo for ${taskID} while child ${child.id} was held`,
);
assert.ok(busy(await here.get(child.id)), "the parent must update Todo before the child finishes");

// Once the turns have settled, the queued parent has been told of its own task's start once and
// took one turn to write it. No other parent heard of the task: not the one that held the slot,
// and not the other location's, whose Todo and turns stay as they were.
await here.command(parent, "fixture-wait");
await here.command(blockerParent, "fixture-wait");
assert.deepEqual(
  activity(await here.records(parent)),
  { steps: activity(queued).steps + 2, starts: [{ taskID, childID: child.id }] },
  "the queued parent must be told once of its own start and take one turn to update Todo",
);
await there.command(control, "fixture-wait");
const quiet = await there.records(control);
assert.deepEqual(
  todoWrites(quiet),
  [pending],
  "the other location's matching Todo must not change",
);
assert.deepEqual(
  activity(quiet),
  activity(parked),
  "the other location's parent must get no start and no turn",
);
// The starts a parent was told of, and which of the queued task's IDs its history names.
const heardOf = (data: Records) => ({
  starts: activity(data).starts,
  named: [taskID, child.id].filter((id) => JSON.stringify(data).includes(id)),
});
const silent = { starts: [], named: [] };
assert.deepEqual(
  [await here.records(blockerParent), quiet].map(heardOf),
  [silent, silent],
  "neither the parent that held the slot nor the other location's may hear of the queued task",
);
assert.deepEqual(
  (await there.list()).filter((entry) => entry.parentID !== undefined),
  [],
  "the other location must hold no child session",
);
assert.ok(busy(await here.get(child.id)), "the child must still be held after the checks");
console.log(
  JSON.stringify({ queuedStart: "passed", locationIsolation: "passed" } satisfies QueueReceipt),
);
