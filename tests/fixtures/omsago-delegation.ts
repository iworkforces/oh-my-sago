import assert from "node:assert/strict";
import { z } from "zod";
import { PartKind, RecordType, SessionOutcome, ToolStateStatus } from "../../src/enums.js";
import type { CliHost } from "./cli-host.js";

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
      content: z.array(content).optional(),
    }),
  ),
});
const agentResult =
  /^Background agent task launched successfully\.\n\nTask ID: (\S+)\nSession ID: (\S+)\n/;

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

export async function verifyDelegation(
  host: CliHost,
  agent: string,
): Promise<Readonly<Record<"delegation" | "background" | "failure" | "cancellation", "passed">>> {
  for (const mode of ["omsago_SYNC", "omsago_BACKGROUND", "omsago_FAILURE", "omsago_CANCEL"]) {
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
    const childParts = records
      .parse(await host.request(`/api/session/${child.id}/context`))
      .data.flatMap((record) => record.content ?? []);
    if (mode === "omsago_SYNC" || mode === "omsago_BACKGROUND")
      assert.ok(
        childParts.some((part) => part.type === PartKind.Text && part.text === "child complete"),
      );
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
