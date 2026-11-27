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
  /^<background-result kind="subagent" sessionID="[^"]+" state="completed" description="([^\n]*)">\n([\s\S]*)\n<\/background-result>$/;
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

type OutputLines = ReadonlySet<string>;
type LineIndex = Map<string, OutputLines[]>;

class ChildIDNode {
  readonly next = new Map<number, ChildIDNode>();
  fallback?: ChildIDNode;
  suffix: ChildIDNode | undefined;
  index?: LineIndex;
}

function advance(start: ChildIDNode | undefined, unit: number): ChildIDNode | undefined {
  for (let node = start; node !== undefined; node = node.fallback) {
    const next = node.next.get(unit);
    if (next !== undefined) return next;
  }
  return undefined;
}

function childIDMatcher(children: ReadonlyMap<string, LineIndex>) {
  const [only] = children;
  if (children.size === 1 && only !== undefined) {
    const [id, index] = only;
    const found = new Set([index]);
    const absent = new Set<LineIndex>();
    return (text: string) => (text.includes(id) ? found : absent);
  }

  // Aho-Corasick over UTF-16 code units, the same alphabet as String.includes.
  const root = new ChildIDNode();
  for (const [id, index] of children) {
    let node = root;
    for (let i = 0; i < id.length; i++) {
      const unit = id.charCodeAt(i);
      let next = node.next.get(unit);
      if (next === undefined) {
        next = new ChildIDNode();
        node.next.set(unit, next);
      }
      node = next;
    }
    node.index = index;
  }
  const queue = [root];
  for (const node of queue) {
    for (const [unit, next] of node.next) {
      const fallback = advance(node.fallback, unit) ?? root;
      next.fallback = fallback;
      next.suffix = fallback.index === undefined ? fallback.suffix : fallback;
      queue.push(next);
    }
  }
  return (text: string) => {
    const found = new Set<LineIndex>();
    if (root.index !== undefined) found.add(root.index);
    let node = root;
    for (let i = 0; i < text.length; i++) {
      node = advance(node, text.charCodeAt(i)) ?? root;
      let match = node.index === undefined ? node.suffix : node;
      // A previously emitted ID already emitted every matching suffix of that ID.
      while (match?.index !== undefined && !found.has(match.index)) {
        found.add(match.index);
        match = match.suffix;
      }
    }
    return found;
  };
}

/** Index only whole lines requested by child reports, and only from results preceding the report. */
export class ReturnedAnswers {
  readonly #reports = new Map<RequestMessage, Report>();
  readonly #byChild = new Map<string, LineIndex>();
  #matchChildren?: (text: string) => ReadonlySet<LineIndex>;
  readonly #lookAt = new Map<string, boolean>();
  #remaining = 0;

  constructor(messages: readonly RequestMessage[]) {
    for (const message of messages) {
      const report = childAnswer(message);
      if (report === undefined) continue;
      this.#reports.set(message, report);
      this.#remaining++;
      let byLine = this.#byChild.get(report.childID);
      if (byLine === undefined) {
        byLine = new Map<string, OutputLines[]>();
        this.#byChild.set(report.childID, byLine);
      }
      for (const line of report.lines) if (!byLine.has(line)) byLine.set(line, []);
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
      this.#matchChildren ??= childIDMatcher(this.#byChild);
      const children = this.#matchChildren(output);
      if (children.size === 0) continue;
      const lines = new Set<string>();
      for (const raw of output.split("\n")) {
        const line = words(raw);
        if (lines.has(line)) continue;
        for (const byLine of children) {
          const bucket = byLine.get(line);
          if (bucket !== undefined) {
            lines.add(line);
            bucket.push(lines);
          }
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
    const byLine = this.#byChild.get(report.childID);
    let candidates: readonly OutputLines[] | undefined;
    for (const line of lines) {
      const matches = byLine?.get(line);
      if (matches === undefined || matches.length === 0) return false;
      if (candidates === undefined || matches.length < candidates.length) candidates = matches;
    }
    return candidates?.some((output) => lines.every((line) => output.has(line))) ?? false;
  }
}
