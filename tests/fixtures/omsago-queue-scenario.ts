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
import { cliHost } from "./cli-host.js";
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
  time: z.object({ busy: z.number().optional(), idle: z.number().optional() }),
});
const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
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
const todoList = z.array(z.object({ content: z.string(), status: z.enum(todoStatuses) }));
const create = async () =>
  z.object({ data: session }).parse(await host.request("/api/session", { agent, model: testModel }))
    .data.id;
const get = async (id: string) =>
  z.object({ data: session }).parse(await host.request(`/api/session/${id}`)).data;
const children = async (id: string) =>
  z
    .object({ data: z.array(session) })
    .parse(await host.request("/api/session"))
    .data.filter((entry) => entry.parentID === id);
const parts = async (id: string) =>
  records
    .parse(await host.request(`/api/session/${id}/context`))
    .data.flatMap((record) => (record.type === RecordType.Assistant ? (record.content ?? []) : []));
const command = (id: string, name: string) =>
  host.request(`/api/session/${id}/command`, { name, text: "" });
const busy = ({ time }: z.infer<typeof session>) => (time.busy ?? 0) > (time.idle ?? 0);

// Keep the blocker under a different parent: its completion notification cannot wake our parent.
const blockerParent = await create();
await host.request(`/api/session/${blockerParent}/prompt`, { text: queueFixture.reserve });
await command(blockerParent, "fixture-queue-blocker-entered");

const parent = await create();
await host.request(`/api/session/${parent}/prompt`, { text: queueFixture.launch });
const deadline = AbortSignal.timeout(67_000); // The pinned task tool waits 60s for a session ID.
let launch;
while (!deadline.aborted) {
  launch = (await parts(parent)).find(
    (part) =>
      part.type === PartKind.Tool &&
      part.name === "task" &&
      part.state?.status === ToolStateStatus.Completed,
  )?.state;
  if (launch !== undefined && !busy(await get(parent))) break;
  await Bun.sleep(100);
}
assert.ok(launch && !deadline.aborted, "queued task did not return to an idle parent");
const launchOutput = JSON.stringify(launch.content);
const taskID = launchOutput?.match(/\bbg_[a-f0-9]{8}\b/)?.[0];
assert.ok(taskID !== undefined, `OmO did not return a background task ID: ${launchOutput}`);
assert.match(launchOutput, /Status: pending/);
assert.deepEqual(await children(parent), [], "queued work must not have a native child yet");
const todos = async () =>
  (await parts(parent)).flatMap((part) =>
    part.name === NativeTool.TodoWrite && part.state?.status === ToolStateStatus.Completed
      ? [todoList.parse(part.state.metadata?.["todos"])]
      : [],
  );
const pending = [
  { content: queueFixture.deferred, status: TodoStatus.Pending },
  { content: queueFixture.unrelated, status: TodoStatus.InProgress },
];
assert.deepEqual(
  await todos(),
  [pending],
  "the idle parent must still show queued work as pending",
);

await command(blockerParent, "fixture-queue-release-blocker");
await command(blockerParent, "fixture-queue-deferred-entered");
const admitted = await children(parent);
assert.equal(admitted.length, 1, "admission must create one child for the queued parent");
const child = admitted[0];
assert.ok(child && busy(child), "the admitted child must be held in its scripted model");

const wakeDeadline = AbortSignal.timeout(8_000);
let writes = await todos();
while (writes.length === 1 && !wakeDeadline.aborted) {
  await Bun.sleep(50);
  writes = await todos();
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
assert.ok(busy(await get(child.id)), "the parent must update Todo before the child finishes");
console.log(JSON.stringify({ queuedStart: "passed" } satisfies QueueReceipt));
