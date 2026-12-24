import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  DefaultModelVariant,
  NativeAction,
  OmoAgentName,
  PartKind,
  PermissionEffect,
  ReasoningEffort,
  RecordType,
  SessionOutcome,
  ToolStateStatus,
} from "../../src/enums.js";
import type { CliHost } from "./cli-host.js";
import { type FakeTmux, expectNoPanes } from "./omsago-tmux.js";
import { effortModel, highModel } from "./scripted-provider.js";

const session = z.object({
  id: z.string(),
  parentID: z.string().optional(),
  outcome: z.string().optional(),
});
const content = z.object({
  type: z.string(),
  name: z.string().optional(),
  text: z.string().optional(),
  state: z
    .object({
      status: z.string(),
      metadata: z
        .object({ title: z.string().optional(), sessionId: z.string().optional() })
        .optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    })
    .optional(),
});
const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
      metadata: z.record(z.string(), z.json()).optional(),
      model: z
        .object({ providerID: z.string(), id: z.string(), variant: z.string().optional() })
        .optional(),
      content: z.array(content).optional(),
    }),
  ),
});
const agentResult =
  /^Background agent task launched successfully\.\n\nTask ID: (\S+)\nSession ID: (\S+)\n/;
const childReply = /^child complete (.+)$/s;
/** The header of OmO's last notice to a parent, sent once none of its tasks still runs. */
const lastNoticeHeader = /^\[ALL BACKGROUND TASKS COMPLETE\]$/m;
const reportedEffort = z.object({ reasoningEffort: z.string().nullable() });
// A null effort means the chosen model does not offer xhigh and keeps its normal settings.
const childEfforts: Readonly<Record<string, ReasoningEffort | null>> = {
  omsago_SYNC: ReasoningEffort.High,
  omsago_BACKGROUND: ReasoningEffort.High,
  omsago_CATEGORY: ReasoningEffort.High,
  omsago_DEFAULT_AGENT: ReasoningEffort.ExtraHigh,
  omsago_DEFAULT_CATEGORY: ReasoningEffort.ExtraHigh,
  omsago_UNSUPPORTED: null,
};

/** Writes the user config in the harness's temporary home, separate from project settings. */
export async function writeDelegationConfig(home: string): Promise<void> {
  const model = `${effortModel.providerID}/${effortModel.id}`;
  await mkdir(join(home, ".omo"));
  await Bun.write(
    join(home, ".omo", "omo.jsonc"),
    JSON.stringify({
      "[opencode]": {
        agents: {
          [OmoAgentName.Explore]: { model, reasoningEffort: ReasoningEffort.High },
          [OmoAgentName.Oracle]: { model },
          [OmoAgentName.SisyphusJunior]: { model },
          [OmoAgentName.MultimodalLooker]: { model: `${highModel.providerID}/${highModel.id}` },
        },
        categories: {
          quick: { model, reasoningEffort: ReasoningEffort.High },
          "deep-low": { model },
        },
      },
    }),
  );
}

/**
 * Checks the finished child's model and variant and the provider options of its actual request.
 */
async function assertChildRoute(
  host: CliHost,
  childID: string,
  effort: ReasoningEffort | null,
): Promise<void> {
  const history = records.parse(await host.request(`/api/session/${childID}/context`)).data;
  const actual = {
    models: history.flatMap((record) =>
      record.type === RecordType.Assistant ? [record.model] : [],
    ),
    efforts: history
      .flatMap((record) => record.content ?? [])
      .flatMap((part) => {
        const [, reply] =
          childReply.exec(part.type === PartKind.Text ? (part.text ?? "") : "") ?? [];
        return reply === undefined ? [] : [reportedEffort.parse(JSON.parse(reply)).reasoningEffort];
      }),
  };
  const model = effort === null ? highModel : effortModel;
  const expected = {
    models: [{ ...model, variant: effort ?? DefaultModelVariant }],
    efforts: [effort],
  };
  assert.deepEqual(actual, expected, JSON.stringify({ childID, actual, expected }));
}

/**
 * Two background call_omo_agent tasks alike in description run in children of their own. Each
 * result names its child, which finishes and reports to the parent exactly once.
 */
export async function verifyAgentTasks(host: CliHost, agent: string): Promise<"passed"> {
  const parent = z.object({ data: session }).parse(
    await host.request("/api/session", {
      agent,
      model: { providerID: "omsago-test", id: "scripted" },
    }),
  ).data;
  await host.request(`/api/session/${parent.id}/prompt`, { text: "omsago_AGENTS" });
  await host.request(`/api/session/${parent.id}/command`, {
    name: "fixture-wait-reports",
    text: "2",
  });
  const history = records.parse(await host.request(`/api/session/${parent.id}/context`)).data;
  const launched = history
    .flatMap((record) => record.content ?? [])
    .flatMap((part) =>
      part.type === PartKind.Tool && part.name === "call_omo_agent"
        ? (part.state?.content ?? []).flatMap(({ text }) => {
            const [, taskID, sessionID] = agentResult.exec(text ?? "") ?? [];
            return taskID === undefined || sessionID === undefined ? [] : [{ taskID, sessionID }];
          })
        : [],
    );
  const children = z
    .object({ data: z.array(session) })
    .parse(await host.request("/api/session"))
    .data.filter((child) => child.parentID === parent.id);
  const dump = JSON.stringify({ launched, children, history });
  assert.deepEqual(
    launched.map(({ sessionID }) => sessionID).sort(),
    children.map(({ id }) => id).sort(),
    dump,
  );
  assert.equal(new Set(launched.map(({ taskID }) => taskID)).size, 2, dump);
  for (const { taskID, sessionID } of launched) {
    const child = children.find(({ id }) => id === sessionID);
    assert.equal(child?.outcome, SessionOutcome.Succeeded, dump);
    await assertChildRoute(host, sessionID, ReasoningEffort.High);
    const reports = history.filter(
      (record) =>
        record.type === RecordType.Synthetic &&
        record.metadata?.["source"] === "subagent" &&
        record.metadata["childID"] === sessionID,
    );
    assert.equal(reports.length, 1, `${taskID}\n${dump}`);
  }
  return "passed";
}

/**
 * A parent waiting on its own background shell takes OmO's notice of a finished background agent
 * in the same step as OpenCode's report of the agent's child, right ahead of it, and only then lets
 * its shell end.
 */
export async function verifyWaitingTask(host: CliHost, agent: string): Promise<"passed"> {
  const parent = z.object({ data: session }).parse(
    await host.request("/api/session", {
      agent,
      model: { providerID: "omsago-test", id: "scripted" },
      permissions: [{ action: NativeAction.Shell, resource: "*", effect: PermissionEffect.Allow }],
    }),
  ).data;
  await host.request(`/api/session/${parent.id}/prompt`, { text: "omsago_WAITING" });
  await host.request(`/api/session/${parent.id}/command`, {
    name: "fixture-wait-reports",
    text: "1 shell",
  });
  const history = records.parse(await host.request(`/api/session/${parent.id}/context`)).data;
  const dump = JSON.stringify(history);
  const synthetic = (source: string) =>
    history.flatMap((record, index) =>
      record.type === RecordType.Synthetic && record.metadata?.["source"] === source ? [index] : [],
    );
  const [report, ...others] = synthetic("subagent");
  assert.ok(report !== undefined && others.length === 0, dump);
  const notices = history.flatMap((record, index) =>
    record.type === RecordType.User && lastNoticeHeader.test(record.text ?? "") ? [index] : [],
  );
  assert.deepEqual(notices, [report - 1], dump);
  assert.ok(
    synthetic("shell").every((index) => index > report),
    dump,
  );
  return "passed";
}

const delegationModes = [
  "omsago_SYNC",
  "omsago_BACKGROUND",
  "omsago_CATEGORY",
  "omsago_DEFAULT_AGENT",
  "omsago_DEFAULT_CATEGORY",
  "omsago_UNSUPPORTED",
  "omsago_FAILURE",
  "omsago_CANCEL",
];

export async function verifyDelegation(
  host: CliHost,
  agent: string,
  modes: readonly string[] = delegationModes,
): Promise<Readonly<Record<"delegation" | "background" | "failure" | "cancellation", "passed">>> {
  for (const mode of modes) {
    const parent = z.object({ data: session }).parse(
      await host.request("/api/session", {
        agent,
        model: { providerID: "omsago-test", id: "scripted" },
      }),
    ).data;
    await host.request(`/api/session/${parent.id}/prompt`, { text: mode });
    await host.request(`/api/session/${parent.id}/command`, { name: "fixture-wait", text: "" });
    const parts = records
      .parse(await host.request(`/api/session/${parent.id}/context`))
      .data.flatMap((record) => record.content ?? []);
    const task = parts.find((part) => part.type === PartKind.Tool && part.name === "task");
    assert.equal(task?.state?.status, ToolStateStatus.Completed, JSON.stringify({ mode, parts }));
    assert.ok(
      parts.some((part) => part.type === PartKind.Text && part.text === "omsago ready"),
      JSON.stringify({ mode, parts }),
    );
    const children = z
      .object({ data: z.array(session) })
      .parse(await host.request("/api/session"))
      .data.filter((child) => child.parentID === parent.id);
    assert.equal(children.length, 1, JSON.stringify({ mode, parts, children }));
    const child = children[0];
    assert.ok(child);
    // Progress alone is not a session link on the completed task. OmO must recover the
    // metadata it published under this invocation's call ID in its after-hook.
    if (mode === "omsago_SYNC" || mode === "omsago_BACKGROUND") {
      assert.deepEqual(task?.state?.metadata, {
        title: "Verify delegated execution",
        sessionId: child.id,
      });
    }
    await host.request(`/api/session/${child.id}/command`, { name: "fixture-wait", text: "" });
    const current = z
      .object({ data: session })
      .parse(await host.request(`/api/session/${child.id}`)).data;
    assert.equal(
      current.outcome,
      mode === "omsago_FAILURE"
        ? SessionOutcome.Failed
        : mode === "omsago_CANCEL"
          ? SessionOutcome.Interrupted
          : SessionOutcome.Succeeded,
    );
    const effort = childEfforts[mode];
    if (effort !== undefined) await assertChildRoute(host, child.id, effort);
    else
      assert.ok(
        parts.some(
          (part) =>
            part.name === (mode === "omsago_FAILURE" ? "background_output" : "background_cancel") &&
            part.state?.status === ToolStateStatus.Completed,
        ),
      );
  }
  return {
    delegation: "passed",
    background: "passed",
    failure: "passed",
    cancellation: "passed",
  } as const;
}

/**
 * With OmO's tmux panes on, a synchronous and a background task still start, run in a child of
 * their own and report to their parent. That, together with a tmux that heard only OmO's
 * availability check, tells a blocked attach from a task that never started.
 */
export async function verifyTmuxDelegation(
  host: CliHost,
  agent: string,
  tmux: FakeTmux,
): Promise<void> {
  await verifyDelegation(host, agent, ["omsago_SYNC", "omsago_BACKGROUND"]);
  await expectNoPanes(tmux);
}
