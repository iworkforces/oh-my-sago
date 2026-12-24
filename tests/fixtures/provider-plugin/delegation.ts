import assert from "node:assert/strict";
import { APICallError } from "@ai-sdk/provider";
import { ContentKind, MessageRole, NativeTool, OmoAgentName } from "../../../src/enums.js";
import type { JsonRecord } from "../../../src/domains/value.js";
import { aborted, answer, type Script, sessionHeader, testModel } from "../scripted-provider.js";

const childStarted = Promise.withResolvers<void>();
/** The file, relative to the location, whose creation ends the `omsago_WAITING` parent's shell. */
const waitingRelease = "omsago-waiting.release";
/** The `omsago_WAITING` parent, once its turn is about to end with its own shell still running. */
const waitingParent = Promise.withResolvers<string>();
type Settled = (sessionID: string, signal: AbortSignal | undefined) => Promise<void>;
let settled: Settled = () => Promise.reject(new Error("The delegation script needs settleWith"));

/** Gives the script the host's wait for a session's execution to settle. */
export function settleWith(wait: Settled): void {
  settled = wait;
}

export const delegationScript: Script = async (request) => {
  const text = request.prompt
    .flatMap((message) =>
      message.role === MessageRole.User
        ? message.content.flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
        : [],
    )
    .join("\n");
  if (text.includes("omsago_CHILD_FAILURE")) {
    throw new APICallError({
      message: "delegated model failure",
      url: "https://omsago-test.invalid/model",
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
  }
  if (text.includes("omsago_CHILD_CANCEL")) {
    const blocked = aborted(request.abortSignal);
    childStarted.resolve();
    return blocked;
  }
  // The `omsago_WAITING` parent's child ends once the parent's turn has, so the parent then waits
  // on its own shell alone, linked to the child's task as OmO's tool returned.
  if (text.includes("omsago_CHILD_WAITED")) {
    await Promise.race([
      waitingParent.promise.then((parentID) => settled(parentID, request.abortSignal)),
      aborted(request.abortSignal),
    ]);
    return answer("child complete");
  }
  // The reply carries the reasoning effort this request's provider options actually sent.
  if (text.includes("omsago_CHILD_OK"))
    return answer(
      `child complete ${JSON.stringify({
        reasoningEffort:
          request.providerOptions?.[testModel.providerID]?.["reasoningEffort"] ?? null,
      })}`,
    );
  const mode = [
    "omsago_SYNC",
    "omsago_BACKGROUND",
    "omsago_CATEGORY",
    "omsago_DEFAULT_AGENT",
    "omsago_DEFAULT_CATEGORY",
    "omsago_UNSUPPORTED",
    "omsago_FAILURE",
    "omsago_CANCEL",
    "omsago_AGENTS",
    "omsago_WAITING",
  ].find((name) => text.includes(name));
  assert.ok(mode !== undefined, text);
  const results = request.prompt
    .flatMap((message) => (message.role === MessageRole.Tool ? message.content : []))
    .filter((part) => part.type === ContentKind.ToolResult);
  const calls = (...called: [name: string, input: JsonRecord][]) => ({
    ...answer(""),
    content: called.map(([name, input], index) => ({
      type: ContentKind.ToolCall,
      toolCallId: `${mode}:${name}:${index}`,
      toolName: name,
      input: JSON.stringify(input),
    })),
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
  });
  const call = (name: string, input: JsonRecord) => calls([name, input]);
  // Two background agents alike in description, each released by OmO's notice of its own task.
  if (mode === "omsago_AGENTS")
    return results.length === 0
      ? calls(
          ...["one", "two"].map((twin): [string, JsonRecord] => [
            "call_omo_agent",
            {
              description: "Twin research",
              prompt: `omsago_CHILD_OK twin ${twin}`,
              subagent_type: OmoAgentName.Explore,
              run_in_background: true,
            },
          ]),
        )
      : answer("omsago ready");
  // A background agent, and a shell of the parent's own that ends only once a request carries
  // OmO's last notice with OpenCode's report of the agent's child behind it, so the parent waits on
  // its own work as the child ends.
  if (mode === "omsago_WAITING") {
    const shell = request.tools?.find((tool) => tool.name === NativeTool.Shell);
    assert.ok(shell, JSON.stringify(request.tools?.map((tool) => tool.name)));
    if (results.length === 0)
      return calls(
        [
          "call_omo_agent",
          {
            description: "Waited research",
            prompt: "omsago_CHILD_WAITED",
            subagent_type: OmoAgentName.Explore,
            run_in_background: true,
          },
        ],
        [
          shell.name,
          { command: `until [ -e ${waitingRelease} ]; do sleep 0.05; done`, background: true },
        ],
      );
    const fresh = request.prompt
      .slice(request.prompt.findLastIndex((message) => message.role === MessageRole.Assistant) + 1)
      .filter((message) => message.role === MessageRole.User)
      .flatMap((message) =>
        message.content.flatMap((part) => (part.type === ContentKind.Text ? [part.text] : [])),
      )
      .join("\n");
    const reportAt = fresh.indexOf('<background-result kind="subagent"');
    if (reportAt >= 0) {
      // The model reads OmO's last notice in the same request as OpenCode's report, ahead of it.
      const noticeAt = fresh.search(/^\[ALL BACKGROUND TASKS COMPLETE\]$/m);
      assert.ok(noticeAt >= 0 && noticeAt < reportAt, fresh);
      return call(shell.name, { command: `touch ${waitingRelease}` });
    }
    const sessionID = request.headers?.[sessionHeader];
    assert.ok(
      sessionID !== undefined && sessionID !== "",
      "The parent request must name its session",
    );
    waitingParent.resolve(sessionID);
    return answer("omsago ready");
  }
  const sync = [
    "omsago_SYNC",
    "omsago_CATEGORY",
    "omsago_DEFAULT_AGENT",
    "omsago_UNSUPPORTED",
  ].includes(mode);
  const category =
    mode === "omsago_CATEGORY"
      ? "quick"
      : mode === "omsago_DEFAULT_CATEGORY"
        ? "deep-low"
        : undefined;
  const agent =
    mode === "omsago_DEFAULT_AGENT"
      ? OmoAgentName.Oracle
      : mode === "omsago_UNSUPPORTED"
        ? OmoAgentName.MultimodalLooker
        : OmoAgentName.Explore;
  if (results.length === 0)
    return call("task", {
      description: "Verify delegated execution",
      prompt:
        mode === "omsago_FAILURE"
          ? "omsago_CHILD_FAILURE"
          : mode === "omsago_CANCEL"
            ? "omsago_CHILD_CANCEL"
            : "omsago_CHILD_OK",
      // A category picks its own child, so only the named modes also name an agent.
      ...(category === undefined ? { subagent_type: agent } : { category }),
      run_in_background: !sync,
      load_skills: [],
    });
  if (
    sync ||
    results.some(
      (part) => part.toolName === "background_output" || part.toolName === "background_cancel",
    )
  )
    return answer("omsago ready");
  const id = JSON.stringify(results).match(/bg_[a-zA-Z0-9]+/)?.[0];
  assert.ok(id !== undefined, JSON.stringify(results));
  if (mode === "omsago_CANCEL") {
    await childStarted.promise;
    return call("background_cancel", { taskId: id });
  }
  return call("background_output", { task_id: id, block: true });
};
