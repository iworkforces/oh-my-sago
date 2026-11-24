import type { ToolResultPart } from "@opencode/ai";
import type { SessionRequest } from "@opencode/plugin/promise/session";
import { assertNever } from "../client/errors.js";
import { ContentKind, LegacyTool, MessageRole, ToolContentKind, ToolResultKind } from "../enums.js";

type RequestMessage = SessionRequest["messages"][number];
type ResultValue = Exclude<
  ToolResultPart["result"],
  { type: typeof ToolResultKind.Content }
>["value"];
export const toolValueText = (value: ResultValue): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));

/** OpenCode's report of a child's answer, without a note of work the child still runs. */
const childReport =
  /^<subagent sessionID="[^"]+" state="completed" description="([^\n]*)">\n([\s\S]*)\n<\/subagent>$/;
const childReportKey = { Source: "source", ChildID: "childID" } as const;
const childReportSource = "subagent";
/** OmO titles a `look_at` child with this prefix, and OpenCode reports the title as its description. */
const lookAtTitle = `${LegacyTool.LookAt}: `;
const words = (value: string): string => value.replace(/\s+/g, " ").trim();

interface Report {
  readonly childID: string;
  readonly lines: readonly string[];
  readonly lookAtAnswer?: string;
}

function childAnswer(native: RequestMessage): Report | undefined {
  if (
    native.role !== MessageRole.User ||
    native.metadata?.[childReportKey.Source] !== childReportSource
  )
    return undefined;
  const childID = native.metadata[childReportKey.ChildID];
  const [part, ...rest] = native.content;
  if (typeof childID !== "string" || part?.type !== ContentKind.Text || rest.length > 0)
    return undefined;
  const [, description, answer] = childReport.exec(part.text) ?? [];
  if (description === undefined || answer === undefined) return undefined;
  const lines = answer
    .split("\n")
    .map(words)
    .filter((line) => line !== "");
  if (lines.length === 0) return undefined;
  return {
    childID,
    lines,
    ...(description.startsWith(lookAtTitle) ? { lookAtAnswer: words(answer) } : {}),
  };
}

function resultText(part: ToolResultPart): string | undefined {
  switch (part.result.type) {
    case ToolResultKind.Text:
      return toolValueText(part.result.value);
    case ToolResultKind.Content:
      return part.result.value
        .flatMap((item) => (item.type === ToolContentKind.Text ? [item.text] : []))
        .join("\n");
    case ToolResultKind.Json:
    case ToolResultKind.Error:
      return undefined;
    default:
      return assertNever(part.result);
  }
}

type Output = { readonly text: string; readonly lines: ReadonlySet<string> };

/** Index only whole lines requested by child reports, and only from results preceding the report. */
export class ReturnedAnswers {
  readonly #reports = new Map<RequestMessage, Report>();
  readonly #byLine = new Map<string, Output[]>();
  readonly #lookAt = new Map<string, boolean>();
  #remaining = 0;

  constructor(messages: readonly RequestMessage[]) {
    for (const message of messages) {
      const report = childAnswer(message);
      if (report === undefined) continue;
      this.#reports.set(message, report);
      this.#remaining++;
      for (const line of report.lines) {
        if (!this.#byLine.has(line)) this.#byLine.set(line, []);
      }
      if (report.lookAtAnswer !== undefined) this.#lookAt.set(report.lookAtAnswer, false);
    }
  }

  add(results: readonly ToolResultPart[]): void {
    if (this.#remaining === 0) return;
    for (const result of results) {
      if (result.name === LegacyTool.LookAt && this.#lookAt.size === 0) continue;
      const output = resultText(result);
      if (output === undefined) continue;
      if (result.name === LegacyTool.LookAt) {
        const answer = words(output);
        if (this.#lookAt.has(answer)) this.#lookAt.set(answer, true);
        continue;
      }
      const lines = new Set<string>();
      const entry = { text: output, lines };
      for (const raw of output.split("\n")) {
        const line = words(raw);
        const bucket = this.#byLine.get(line);
        if (bucket !== undefined && !lines.has(line)) {
          lines.add(line);
          bucket.push(entry);
        }
      }
    }
  }

  alreadyReturned(message: RequestMessage): boolean {
    const report = this.#reports.get(message);
    if (report === undefined) return false;
    this.#remaining--;
    if (report.lookAtAnswer !== undefined && this.#lookAt.get(report.lookAtAnswer) === true)
      return true;
    const { lines } = report;
    let candidates: readonly Output[] | undefined;
    for (const line of lines) {
      const matches = this.#byLine.get(line);
      if (matches === undefined || matches.length === 0) return false;
      if (candidates === undefined || matches.length < candidates.length) candidates = matches;
    }
    return (
      candidates?.some(
        (entry) =>
          entry.text.includes(report.childID) && lines.every((line) => entry.lines.has(line)),
      ) ?? false
    );
  }
}
