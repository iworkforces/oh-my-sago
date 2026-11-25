import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import type { JsonRecord } from "../../../src/domains/value.js";
import { answer, type Script, scriptedProvider } from "../scripted-provider.js";

const prompt = z.object({
  mode: z.enum(["edit", "noop"]),
  path: z.string().refine(isAbsolute),
});
const toolSchema = z.object({ properties: z.record(z.string(), z.unknown()) });

function call(toolName: string, input: JsonRecord): Awaited<ReturnType<Script>> {
  return {
    ...answer(""),
    content: [{ type: "tool-call", toolCallId: toolName, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
}

const provider = scriptedProvider(async (request) => {
  if (request.prompt.some((message) => message.role === "tool")) return answer("finished");
  const user = request.prompt.findLast((message) => message.role === "user");
  const text = user?.content.find((part) => part.type === "text")?.text;
  const prefix = "formatter fixture ";
  assert.ok(text !== undefined && text.startsWith(prefix));
  const { mode, path } = prompt.parse(JSON.parse(text.slice(prefix.length)));
  const edit = request.tools?.find((item) => item.name === "edit");
  const fields =
    toolSchema.safeParse(edit?.type === "function" ? edit.inputSchema : undefined).data
      ?.properties ?? {};
  if (
    !["path", "oldString", "newString"].every((key) => Object.hasOwn(fields, key)) ||
    ["filePath", "edits"].some((key) => Object.hasOwn(fields, key))
  ) {
    return answer(
      "Native editor unavailable; advertised fields: " + Object.keys(fields).join(", "),
    );
  }
  return call("edit", {
    path,
    oldString: "before",
    newString: mode === "noop" ? "before" : "after",
  });
});

export default Plugin.define({
  id: provider.id,
  async setup(context) {
    await using scope = new AsyncDisposableStack();
    const cleanup = await provider.setup(context);
    if (cleanup !== undefined) scope.defer(cleanup);
    const permission = await context.permission.hook("evaluate", async (event) => {
      if (event.action !== "edit") return;
      await appendFile(
        join(context.location.directory, "edit-permissions.jsonl"),
        JSON.stringify({ resources: event.resources, effect: event.effect }) + "\n",
      );
    });
    scope.defer(permission.dispose);
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
