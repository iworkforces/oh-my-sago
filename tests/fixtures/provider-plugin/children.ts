import { z } from "zod";
import type { JsonRecord } from "../../../src/domains/value.js";
import { ContentKind, MessageRole, NativeTool } from "../../../src/enums.js";
import { answer, type Script } from "../scripted-provider.js";
import { call, planningAgentHeader } from "./planning.js";

const startCase = "Child start case:";

export const childStartFixture = {
  child: "Answer the child start check.",
  answer: "The child ran.",
} as const;

/** The prompt that has a scripted parent make one tool call and then report. */
export function childStartPrompt(tool: string, input: JsonRecord): string {
  return [startCase, JSON.stringify({ tool, input })].join("\n");
}

const requested = z.object({ tool: z.string(), input: z.json() });

/** The agent a child start case ran as, and whether its `subagent` tool lists OpenCode's General. */
export const childStartReport = z.strictObject({ agent: z.string(), general: z.boolean() });

export function childStartScript(
  request: Parameters<Script>[0],
): Awaited<ReturnType<Script>> | undefined {
  const texts = request.prompt.map((message) =>
    message.role === MessageRole.User
      ? message.content
          .flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
          .join("\n")
      : "",
  );
  // OpenCode's background reports follow the case as user messages too.
  const start = texts.findLastIndex((text) => text.startsWith(startCase));
  if (start === -1)
    return texts.some((text) => text.includes(childStartFixture.child))
      ? answer(childStartFixture.answer)
      : undefined;
  if (request.prompt.slice(start + 1).some((message) => message.role === MessageRole.Tool)) {
    const subagent = request.tools?.find(({ name }) => name === NativeTool.Subagent);
    return answer(
      JSON.stringify({
        agent: request.headers?.[planningAgentHeader] ?? "",
        general:
          subagent !== undefined &&
          "description" in subagent &&
          /^- general:/m.test(subagent.description ?? ""),
      } satisfies z.infer<typeof childStartReport>),
    );
  }
  const { tool, input } = requested.parse(
    JSON.parse((texts[start] ?? "").split("\n")[1] ?? "null"),
  );
  return call(tool, input, `child-start-${request.prompt.length}`);
}
