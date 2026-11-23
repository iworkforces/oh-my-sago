import assert from "node:assert/strict";
import type { FilePart, Part } from "@opencode-ai/sdk";
import {
  file,
  inline,
  legacyFile,
  marker,
  nativeFile,
  nativeInline,
  range,
  type SdkCase,
} from "./mention-cases.js";

const syncText = "Provenance: inspect @first and @second";
const asyncText = `Provenance edits: ${marker} inspect @first, @second, @drop and @replace`;
const prefix = "Added by the hook";
const shownText = [prefix, asyncText].join("\n");
const nativeText = shownText.replace(` ${marker}`, "");
export const legacyFileMime = "application/x-fixture-legacy";
export const staleText = "Provenance stale layout: @first then @second";
const dropText = "Provenance edits: drop all attachments";

function symbol(
  attachment: ReturnType<typeof file>,
  text: string,
  { name, line }: { readonly name: string; readonly line: number },
): Omit<FilePart, "sessionID" | "messageID"> {
  const token = `@${name}`;
  return {
    type: "file",
    id: name,
    mime: legacyFileMime,
    filename: "same.txt",
    url: attachment.url,
    source: {
      type: "symbol",
      path: attachment.path,
      name,
      kind: 12,
      text: range(token, text.indexOf(token)),
      range: { start: { line, character: 1 }, end: { line: line + 3, character: 2 } },
    },
  };
}

export function provenanceCases(directory: string): readonly SdkCase[] {
  const a = file(directory, "a");
  const b = file(directory, "b");
  const first = symbol(a, syncText, { name: "first", line: 2 });
  const second = symbol(a, syncText, { name: "second", line: 9 });
  const asyncFirst = symbol(a, asyncText, { name: "first", line: 2 });
  const asyncSecond = symbol(a, asyncText, { name: "second", line: 9 });
  const drop = symbol(a, asyncText, { name: "drop", line: 14 });
  const replace = symbol(a, asyncText, { name: "replace", line: 22 });
  const inlined = {
    type: "file",
    id: "inline",
    mime: legacyFileMime,
    filename: "inline.txt",
    url: inline,
  } as const;
  const replaced = {
    type: "file",
    id: "replace",
    mime: "text/x-replaced",
    filename: "replacement.txt",
    url: b.url,
  } as const;
  const inserted = {
    type: "file",
    id: "insert",
    mime: "text/x-inserted",
    filename: "insertion.txt",
    url: b.url,
  } as const;
  return [
    {
      method: "prompt",
      parts: [{ type: "text", text: syncText }, first, second],
      expected: {
        provenance: true,
        hook: { text: syncText, attachments: [first, second] },
        native: {
          text: syncText,
          files: [
            {
              ...nativeFile(a, range("@first", syncText.indexOf("@first"))),
              data: btoa(a.contents),
            },
            nativeFile(a, range("@second", syncText.indexOf("@second"))),
          ],
          agents: [],
        },
        legacy: { text: syncText, attachments: [first, second] },
      },
    },
    {
      method: "promptAsync",
      parts: [{ type: "text", text: asyncText }, asyncFirst, asyncSecond, drop, replace, inlined],
      expected: {
        provenance: true,
        hook: { text: asyncText, attachments: [asyncFirst, asyncSecond, drop, replace, inlined] },
        native: {
          text: nativeText,
          files: [
            nativeFile(a, range("@second", nativeText.indexOf("@second"))),
            { ...nativeFile(b), name: "replacement.txt", data: btoa(b.contents) },
            { ...nativeInline, mime: "text/plain", data: "aW5saW5lIGNvbnRlbnRz" },
            nativeFile(a, range("@first", nativeText.indexOf("@first"))),
            { ...nativeFile(b), name: "insertion.txt" },
          ],
          agents: [],
        },
        legacy: {
          text: shownText,
          attachments: [
            symbol(a, shownText, { name: "second", line: 9 }),
            replaced,
            inlined,
            symbol(a, shownText, { name: "first", line: 2 }),
            inserted,
          ],
        },
      },
    },
    ...fallbackCases(a, inlined),
  ];
}

function fallbackCases(
  attachment: ReturnType<typeof file>,
  inlined: Omit<FilePart, "sessionID" | "messageID">,
): readonly SdkCase[] {
  const staleID = "msg_fixture_stale_files";
  const first = symbol(attachment, staleText, { name: "first", line: 2 });
  const second = symbol(attachment, staleText, { name: "second", line: 9 });
  const staleFirst = range("@first", staleText.indexOf("@first"));
  const staleSecond = range("@second", staleText.indexOf("@second"));
  const collisionID = "msg_fixture_file_collision";
  const text = {
    type: "text",
    id: "shared-text",
    text: "File ID collisions",
    synthetic: false,
  } as const;
  const colliding = ["repeated", "shared-text", "repeated", `${collisionID}:file:0`].map(
    (id, index) => ({
      ...inlined,
      id,
      filename: `inline-${index}.txt`,
    }),
  );
  const fallback = colliding.map((part, index) => ({
    ...part,
    id: `${collisionID}:file:${index}`,
  }));
  const collisionView = { text: text.text, parts: [text], attachments: fallback };
  return [
    {
      method: "promptAsync",
      messageID: staleID,
      parts: [{ type: "text", text: staleText }, first, second],
      expected: {
        provenance: true,
        hook: { text: staleText, attachments: [first, second] },
        native: {
          text: staleText,
          files: [nativeFile(attachment, staleSecond), nativeFile(attachment, staleFirst)],
          agents: [],
        },
        legacy: {
          text: staleText,
          attachments: [staleSecond, staleFirst].map((selection, index) => ({
            ...legacyFile(attachment, selection),
            id: `${staleID}:file:${index}`,
            mime: "text/plain",
          })),
        },
      },
    },
    {
      method: "promptAsync",
      messageID: collisionID,
      parts: [text, ...colliding],
      expected: {
        provenance: true,
        hook: collisionView,
        native: {
          text: text.text,
          files: fallback.map(({ filename }) => ({ ...nativeInline, name: filename })),
          agents: [],
        },
        legacy: collisionView,
      },
    },
    {
      method: "promptAsync",
      parts: [{ type: "text", text: dropText }, inlined],
      expected: {
        provenance: true,
        hook: { text: dropText, attachments: [inlined] },
        native: { text: dropText, files: [], agents: [] },
        legacy: { text: dropText, attachments: [] },
      },
    },
  ];
}

export function editProvenanceParts(parts: Part[], directory: string): Part[] | undefined {
  const [text] = parts;
  if (text?.type !== "text") return undefined;
  if (text.text === dropText) return [text];
  if (text.text !== asyncText) return undefined;
  const attachments = parts.filter((part) => part.type === "file");
  const [first, second, , replace, inlined] = attachments;
  assert.ok(first && second && replace && inlined);
  // Leave the replaced file's old symbol source attached; the URI alone chooses what gets loaded.
  const { url } = file(directory, "b");
  const replaced = { ...replace, mime: "text/x-replaced", filename: "replacement.txt", url };
  const inserted = {
    sessionID: replace.sessionID,
    messageID: replace.messageID,
    type: "file",
    id: "insert",
    mime: "text/x-inserted",
    filename: "insertion.txt",
    url,
  } as const;
  return [
    { ...text, id: "provenance-prefix", text: prefix },
    text,
    second,
    replaced,
    inlined,
    first,
    inserted,
  ];
}
