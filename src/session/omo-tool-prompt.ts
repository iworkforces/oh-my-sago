import { driftedContract } from "../drift.js";

// OmO builds these sections from tool definitions accumulated across the plugin's lifetime.
// Limit its generated inventory to the tool names OpenCode actually offers this request.
const modelCore = /<omo-model-core ref="[0-9a-f]{16}">\n[\s\S]*?<\/omo-model-core>/g;
const inventoryHeading = "## Available Tools";
const availableTools =
  /^## Available Tools\n\n(?:### (?:Search|Core Tools|Session|Commands)\n(?:- [^\n]+\n)+\n*)+/gm;
// OmO puts its tools under the heading in groups, or `(none)` when it has none to list. Not global,
// so testing a frame keeps no state between frames.
const listedInventory = /^## Available Tools\n+### /m;
const toolGroup = /^### (?:Search|Core Tools|Session|Commands)\n(?:^- [^\n]+\n?)+/gm;
// What follows the groups the section pattern consumed, up to the next section or the frame's end:
// a group heading there is one this build doesn't know. Headings in other sections never count.
const unreadGroup = /^(?:(?!## |<\/omo-model-core>)[^\n]*\n)*?### /;
const toolLine = /^- ([^:\n]+): .+\n?/gm;
const fileEdits =
  /^Use ((?:`(?:apply_patch|patch|edit|write)`(?:, | and )?)+) for ALL file edits and creations\.[^\n]*\n+/gm;

const aliases = new Map([
  ["ask_user_question", "question"],
  ["todo", "todowrite"],
]);

export function restrictOmoToolPrompt(text: string, offered: ReadonlySet<string>): string {
  const has = (name: string): boolean =>
    offered.has(name) || offered.has(aliases.get(name) ?? name);
  const quoted = (name: string): string => `\`${name}\``;
  return text.replace(modelCore, (frame) => {
    let consumed = false;
    let unread = false;
    const restricted = frame
      .replace(availableTools, (section, offset: number) => {
        consumed = true;
        unread = unreadGroup.test(frame.slice(offset + section.length));
        const filtered = section.replace(toolGroup, (group) => {
          const kept = group.replace(toolLine, (line, name: string) => (has(name) ? line : ""));
          return kept.includes("\n- ") ? kept : "";
        });
        return filtered.includes("\n- ") ? filtered : "";
      })
      .replace(
        /^Specialized search available this turn: ([^.]+)\.[^\n]*\n/gm,
        (line, tools: string) => {
          const names = [...tools.matchAll(/`(grep|glob)`/g)].map((match) => match[1] ?? "");
          const available = names.filter(has);
          return available.length === names.length
            ? line
            : available.length === 0
              ? ""
              : line.replace(tools, available.map(quoted).join(", "));
        },
      )
      .replace(fileEdits, (line, listed: string) => {
        const edits = ["patch", "apply_patch", "edit", "write"].filter(has);
        return edits.length === 0 ? "" : line.replace(listed, edits.map(quoted).join(" and "));
      })
      .replace(/^Use `read` for ALL file inspection\.[^\n]*\n+/gm, (line) =>
        has("read") ? line : "",
      )
      .replace(/^For text or filename search, use the `grep` tool[^\n]*\n+/gm, (line) =>
        has("grep") ? line : "",
      )
      .replace(
        /^Do not re-read a file immediately after a successful `apply_patch`[^\n]*\n*/gm,
        (line) =>
          has("patch")
            ? line.replaceAll("`apply_patch`", "`patch`")
            : has("apply_patch")
              ? line
              : "",
      )
      .replace(/^## File operations\n+(?=## |<\/omo-model-core>)/gm, "");
    if (unread) driftedContract("tool inventory group", { anchor: inventoryHeading });
    else if (!consumed && listedInventory.test(frame))
      driftedContract("tool inventory", { anchor: inventoryHeading });
    return restricted;
  });
}
