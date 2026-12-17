import { expect, test } from "bun:test";
import { ToolMessage, UserMessage } from "@opencode/ai/effect";
import type { SessionRequest } from "@opencode/plugin/promise/session";
import { ContentKind, LegacyTool, MessageRole, ToolResultKind } from "../src/enums.js";
import { cleanInternalPrompts } from "../src/session/messages.js";

test("report retention agrees with a direct scan of earlier raw outputs and whole answer lines", () => {
  const ids = [
    "",
    "a",
    "ab",
    "aba",
    "ba",
    "bab",
    "ababa",
    "abcd",
    "bc",
    "aB",
    "[/.*]",
    "é",
    "e\u0301",
    "😺",
    "\ud83d",
    "\ude3a",
    "first  line",
    "first line",
    "x\ny",
    "absent",
  ];
  const answers = ["first line", "second", "second\n first \tline\nfirst line", "first", "missing"];
  const reports = ids.flatMap((childID, i) =>
    answers.flatMap((answer, j) =>
      ["explore", "look_at: image"].map((description) => ({
        childID,
        answer,
        description,
        message: Object.assign(
          new UserMessage({
            role: MessageRole.User,
            id: `report-${i}-${j}-${description}`,
            content: [
              {
                type: ContentKind.Text,
                text: `<background-result kind="subagent" sessionID="wire-id" state="completed" description="${description}">\n${answer}\n</background-result>`,
              },
            ],
          }),
          { metadata: { source: "subagent", childID } },
        ),
      })),
    ),
  );
  const outputs = [
    { name: "task", text: "prefix-ababa-😺-[/.*]-é-x\ny\nfirst  line" },
    { name: "task", text: "ababa:abc!\nsecond" },
    { name: LegacyTool.LookAt, text: " first\nline " },
    { name: "task", text: "e\u0301:ababa\nsecond\nfirst\tline\nsecond" },
  ];
  const normalize = (value: string) => value.trim().split(/\s+/).join(" ");
  const history: SessionRequest["messages"] = [];
  const retained = [];
  const earlier: typeof outputs = [];
  for (const output of [undefined, ...outputs]) {
    if (output !== undefined) {
      const id = `output-${earlier.length}`;
      history.push(
        new ToolMessage({
          role: MessageRole.Tool,
          id,
          content: [
            {
              type: ContentKind.ToolResult,
              name: output.name,
              id,
              result: { type: ToolResultKind.Text, value: output.text },
            },
          ],
        }),
      );
      retained.push(id);
      earlier.push(output);
    }
    for (const { childID, answer, description, message } of reports) {
      history.push(message);
      const returned = earlier.some(({ name, text }) => {
        if (name === LegacyTool.LookAt)
          return description.startsWith("look_at: ") && normalize(text) === normalize(answer);
        const lines = text.split("\n").map(normalize);
        return (
          text.includes(childID) &&
          answer
            .split("\n")
            .map(normalize)
            .every((line) => lines.includes(line))
        );
      });
      if (!returned) retained.push(message.id);
    }
  }
  expect(cleanInternalPrompts("ses_answers", history).map((message) => message.id)).toEqual(
    retained,
  );
});
