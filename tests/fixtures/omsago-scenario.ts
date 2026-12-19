import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AgentMode,
  NativeAgentName,
  OmoAgentName,
  PartKind,
  PermissionEffect,
  ToolStateStatus,
} from "../../src/enums.js";
import { cliHost } from "./cli-host.js";
import { agentModelPrompt } from "./identities.js";
import { highModel } from "./scripted-provider.js";
import {
  verifyAgentTasks,
  verifyDelegation,
  verifyTmuxDelegation,
  verifyWaitingTask,
  writeDelegationConfig,
} from "./omsago-delegation.js";
import { verifyDuplicateStartup, verifyGuard, verifyLifecycle } from "./omsago-lifecycle.js";
import { verifyLocations } from "./omsago-locations.js";
import type { MainReceipt } from "./omsago-receipts.js";
import {
  installFakeTmux,
  reloadWithPanes,
  verifyTmuxNotice,
  verifyTmuxNoticeWithdrawn,
  verifyTmuxQuiet,
} from "./omsago-tmux.js";
import { sisyphusTuning, verifyAgentTuning } from "./omsago-tuning.js";

const directory = z.string().min(1).parse(process.argv[2]);
const home = z.string().min(1).parse(process.env["OPENCODE_TEST_HOME"]);
assert.equal(process.env["HOME"], home);
await mkdir(join(directory, ".omo"));
await Bun.write(
  join(directory, ".omo", "omo.json"),
  JSON.stringify({
    "[opencode]": {
      telemetry: false,
      model_fallback: false,
      disabled_mcps: ["websearch", "context7", "grep_app"],
      disabled_skills: ["security-research", "security-review"],
      agents: Object.fromEntries(
        [
          NativeAgentName.Build,
          NativeAgentName.Plan,
          OmoAgentName.Sisyphus,
          OmoAgentName.Hephaestus,
          OmoAgentName.Metis,
          OmoAgentName.Momus,
          OmoAgentName.Prometheus,
          OmoAgentName.Atlas,
          OmoAgentName.MultimodalLooker,
        ].map((name) => [
          name,
          { model: "omsago-test/scripted", ...(name === OmoAgentName.Sisyphus && sisyphusTuning) },
        ]),
      ),
      categories: Object.fromEntries(
        [
          "deep-high",
          "ultrabrain",
          "visual-engineering",
          "unspecified-low",
          "unspecified-high",
          "writing",
        ].map((name) => [name, { model: "omsago-test/scripted" }]),
      ),
    },
  }),
);
await writeDelegationConfig(home);
const sources = ["./provider-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
// OmO registers its own default agent and allows webfetch and external directories; yours win.
// OmO turns build and plan into hidden subagents, so the default names an agent of your own.
const defaultAgent = "omsago-own";
const modelAgent = "omsago-own-model";
const deniedDirectory = "/omsago-denied/**";
// These hosts start and stop one after another before the main one, so each reports its notices in
// start order, and none of them reaches the fake tmux the main host runs under.
const duplicateStartup = await verifyDuplicateStartup(directory, sources);
const tmux = await installFakeTmux();
await using host = await cliHost(
  directory,
  sources,
  {
    agent: {
      [defaultAgent]: {
        mode: AgentMode.Primary,
        description: "The user's own default agent",
        model: `${highModel.providerID}/${highModel.id}`,
      },
      [modelAgent]: {
        mode: AgentMode.Primary,
        description: "The user's own agent with its own model",
        model: `${highModel.providerID}/${highModel.id}`,
      },
    },
    default_agent: defaultAgent,
    permission: {
      webfetch: PermissionEffect.Deny,
      external_directory: { [deniedDirectory]: PermissionEffect.Deny },
    },
  },
  { notices: "omsago" },
);
const plugins = await host.request("/api/plugin");
const agents = z
  .object({
    data: z.array(
      z.object({
        id: z.string(),
        system: z.string().optional(),
        permissions: z.array(
          z.object({ action: z.string(), resource: z.string(), effect: z.string() }),
        ),
      }),
    ),
  })
  .parse(await host.request("/api/agent")).data;
assert.equal(agents[0]?.id, defaultAgent, JSON.stringify(agents.map((agent) => agent.id)));
for (const agent of agents) {
  const last = (action: string) => agent.permissions.findLast((rule) => rule.action === action);
  assert.equal(last("webfetch")?.effect, "deny", JSON.stringify(agent));
  assert.deepEqual(
    last("external_directory"),
    { action: "external_directory", resource: deniedDirectory, effect: "deny" },
    JSON.stringify(agent),
  );
}
assert.ok(
  agents.some(
    (agent) => agent.id.toLowerCase().includes("sisyphus") && (agent.system?.length ?? 0) > 100,
  ),
  JSON.stringify({ agents: agents.map((agent) => agent.id), plugins }),
);
const selected = agents.find((agent) => agent.id.toLowerCase().startsWith(OmoAgentName.Sisyphus));
assert.ok(selected);
const agentTuning = await verifyAgentTuning(host, selected.id);
const session = z.object({ data: z.object({ id: z.string() }) }).parse(
  await host.request("/api/session", {
    location: { directory },
    agent: selected.id,
    model: { providerID: "omsago-test", id: "scripted" },
  }),
).data;
const contextRecords = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            type: z.string(),
            name: z.string().optional(),
            text: z.string().optional(),
            state: z
              .object({
                status: z.string(),
                content: z.json().optional(),
                metadata: z.object({ name: z.string().optional() }).optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});
const sessionParts = async (id: string) =>
  contextRecords
    .parse(await host.request(`/api/session/${id}/context`))
    .data.flatMap((record) => record.content ?? []);
await host.request(`/api/session/${session.id}/prompt`, { text: "Load the git-master skill." });
await host.request(`/api/session/${session.id}/command`, { name: "fixture-wait", text: "" });
const parts = await sessionParts(session.id);
assert.ok(
  parts.some(
    (part) =>
      part.type === PartKind.Tool &&
      part.name === "skill" &&
      part.state?.status === ToolStateStatus.Completed,
  ),
  JSON.stringify(parts),
);
assert.equal(
  parts.find((part) => part.type === PartKind.Tool && part.name === "skill")?.state?.metadata?.name,
  "git-master",
  "Completed skills must provide the name used by the native TUI.",
);
assert.ok(
  parts.some((part) => part.type === PartKind.Text && part.text === "omsago ready"),
  JSON.stringify(parts),
);
await host.request(`/api/session/${session.id}/prompt`, { text: "List the sessions." });
await host.request(`/api/session/${session.id}/command`, { name: "fixture-wait", text: "" });
const listed = (await sessionParts(session.id)).find(
  (part) => part.type === PartKind.Tool && part.name === "session_list",
);
assert.equal(listed?.state?.status, ToolStateStatus.Completed, JSON.stringify(listed));
const listing = JSON.stringify(listed.state.content);
assert.ok(listing.includes(session.id), listing);
assert.ok(!listing.includes("ENOTFOUND"), listing);
// Without a session model, OmO sees the model of the session's agent, or of the default agent for
// a session without one, in chat.message, as the turn runs on it: its think mode sets no variant
// for a `-high` model, and nothing becomes a session switch.
for (const agent of [modelAgent, undefined]) {
  const agentSession = z.object({ data: z.object({ id: z.string() }) }).parse(
    await host.request("/api/session", {
      location: { directory },
      ...(agent === undefined ? {} : { agent }),
    }),
  ).data;
  await host.request(`/api/session/${agentSession.id}/prompt`, { text: agentModelPrompt });
  await host.request(`/api/session/${agentSession.id}/command`, { name: "fixture-wait", text: "" });
  const agentRecords = z
    .object({
      data: z.array(
        z.object({
          type: z.string(),
          metadata: z.record(z.string(), z.json()).optional(),
          model: z.object({ providerID: z.string(), id: z.string() }).optional(),
        }),
      ),
    })
    .parse(await host.request(`/api/session/${agentSession.id}/context`)).data;
  const dump = JSON.stringify({ agent, agentRecords });
  assert.deepEqual(
    agentRecords.flatMap((record) =>
      record.type === "user" ? [record.metadata?.["omsago.client"] ?? null] : [],
    ),
    [null],
    dump,
  );
  assert.deepEqual(
    agentRecords.flatMap((record) => (record.type === "assistant" ? [record.model] : [])),
    [highModel],
    dump,
  );
  assert.deepEqual(
    z
      .object({
        data: z.object({ agent: z.string().optional(), model: z.json().optional() }),
      })
      .parse(await host.request(`/api/session/${agentSession.id}`)).data,
    agent === undefined ? {} : { agent },
    dump,
  );
}
const delegation = await verifyDelegation(host, selected.id);
// OmO's own primary agents deny call_omo_agent, which the user's own agent may call.
const agentTasks = await verifyAgentTasks(host, defaultAgent);
const waitingTask = await verifyWaitingTask(host, defaultAgent);
await verifyTmuxQuiet(host, tmux);
await reloadWithPanes(host, directory, sources, true);
await verifyTmuxDelegation(host, selected.id, tmux);
await verifyTmuxNotice(host);
const guard = await verifyGuard(host, selected.id, directory);
const lifecycle = await verifyLifecycle(host, directory, sources, tmux);
await reloadWithPanes(host, directory, sources, false);
await verifyTmuxNoticeWithdrawn(host);
const locations = await verifyLocations(host, directory, sources, selected.id, session.id);
console.log(
  JSON.stringify({
    activation: "passed",
    turn: "passed",
    skill: "passed",
    sessions: "passed",
    agentModel: "passed",
    agentTuning,
    ...delegation,
    agentTasks,
    waitingTask,
    ...guard,
    ...lifecycle,
    ...duplicateStartup,
    ...locations,
  } satisfies MainReceipt),
);
