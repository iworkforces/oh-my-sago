import type { SessionMessageAssistantTool } from "@opencode/client";
import type { ToolPart } from "@opencode-ai/sdk";
import { PartKind, ToolContentKind, ToolRunStatus, ToolStateStatus } from "../enums.js";
import { skippedVariant } from "../drift.js";
import { legacyArguments, jsonRecord } from "../domains/value.js";

/** A native tool call's legacy state, or `undefined` for a status this build does not know. */
export function legacyToolState(
  sessionID: string,
  tool: SessionMessageAssistantTool,
): ToolPart["state"] | undefined {
  const start = tool.time.ran ?? tool.time.created;
  const end = tool.time.completed ?? start;
  const state = tool.state;
  const input = (value: unknown) => jsonRecord.parse(legacyArguments(tool.name, value));
  switch (state.status) {
    case ToolRunStatus.Streaming:
      return { status: ToolStateStatus.Pending, input: {}, raw: state.input };
    case ToolRunStatus.Running:
      return {
        status: ToolStateStatus.Running,
        input: input(state.input),
        metadata: state.metadata,
        time: { start },
      };
    case ToolRunStatus.Completed:
      return {
        status: ToolStateStatus.Completed,
        input: input(state.input),
        output: state.content
          .flatMap((part) => (part.type === ToolContentKind.Text ? [part.text] : []))
          .join("\n"),
        title: tool.name,
        metadata: state.metadata ?? {},
        time: { start, end },
        attachments: state.content.flatMap((part, index) =>
          part.type === ToolContentKind.File
            ? [
                {
                  type: PartKind.File,
                  id: `${tool.id}:file:${index}`,
                  sessionID: "",
                  messageID: "",
                  mime: part.mime,
                  url: part.uri,
                  ...(part.name == null ? {} : { filename: part.name }),
                },
              ]
            : [],
        ),
      };
    case ToolRunStatus.Error:
      return {
        status: ToolStateStatus.Error,
        input: input(state.input),
        error: state.error.message,
        ...(state.metadata === undefined ? {} : { metadata: state.metadata }),
        time: { start, end },
      };
    default:
      skippedVariant(sessionID, "tool status", state);
      return undefined;
  }
}
