import assert from "node:assert/strict";
import { APICallError } from "@ai-sdk/provider";
import { ContentKind, MessageRole, OmoAgentName } from "../../../src/enums.js";
import type { JsonRecord } from "../../../src/domains/value.js";
import { aborted, answer, type Script, testModel } from "../scripted-provider.js";

const childStarted = Promise.withResolvers<void>();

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
        ? OmoAgentName.Librarian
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
