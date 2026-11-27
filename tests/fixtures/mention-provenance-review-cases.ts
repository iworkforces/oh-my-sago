import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import type { SessionPrompt } from "@opencode/plugin/promise/session";
import { qualifiedVersions } from "../../src/qualification.js";
import {
  file,
  inline,
  legacyFile,
  nativeFile,
  range,
  type MentionOutcome,
  type SdkCase,
} from "./mention-cases.js";

const replacedImageText = "Provenance: a later native hook replaces this image";
const nativeDataSourceText = "Provenance: native source is a data URI";
const staleDataSourceText = "Provenance: URI source unchanged but native data replaced";
const replacement = "data:text/plain,other%20inline%20bytes";
const equivalentText = "Provenance: equivalent native slots for @symbol";
const imageName = "oversize.png";
const normalizedText = "Provenance: native image normalization";

function pngChunk(type: string, bytes: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + bytes.length);
  chunk.writeUInt32BE(bytes.length);
  chunk.write(type, 4);
  bytes.copy(chunk, 8);
  chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function oversizedPng(color: number): string {
  const width = 2048;
  const height = 48;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const row = Buffer.alloc(1 + width * 3);
  for (let i = 1; i < row.length; i += 3) row[i + color] = 255;
  const data = Buffer.concat(Array.from({ length: height }, () => row));
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(data)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

export function nativeSourceReview(event: SessionPrompt): void {
  const [attachment] = event.prompt.files ?? [];
  if (
    attachment !== undefined &&
    [nativeDataSourceText, staleDataSourceText].includes(event.prompt.text)
  )
    attachment.source = { type: "uri", uri: attachment.uri };
}

export function nativeEditReview(event: SessionPrompt): void {
  const [attachment] = event.prompt.files ?? [];
  if (event.prompt.text === replacedImageText && attachment !== undefined)
    attachment.uri = oversizedPng(1);
  if (event.prompt.text === staleDataSourceText && attachment !== undefined)
    attachment.uri = replacement;
  if (event.prompt.text === equivalentText) event.prompt.files?.reverse();
}

/** Only the qualified hosts run private image normalization. Others bind input bytes. */
export function imageExpectation(
  expected: MentionOutcome,
  stored: {
    readonly id: string;
    readonly files?: readonly { readonly data: string; readonly mime: string }[] | undefined;
  },
  version: string,
): MentionOutcome {
  const text = expected.native.text;
  if (
    qualifiedVersions().hosts.has(version) ||
    (text !== normalizedText && text !== replacedImageText)
  )
    return expected;
  const [input] = expected.hook.attachments;
  const [image] = stored.files ?? [];
  assert.ok(input?.type === "file" && input.url !== undefined && image !== undefined);
  assert.match(image.mime, /^image\//);
  const original = Buffer.from(input.url.slice(input.url.indexOf(",") + 1), "base64");
  const matches = Buffer.from(image.data, "base64").equals(original);
  if (text === replacedImageText)
    assert.equal(matches, false, "native replacement must change the image bytes");
  const { url: _url, ...attachment } = input;
  return {
    ...expected,
    native: { ...expected.native, files: [{ name: imageName, source: { type: "inline" } }] },
    legacy: {
      text,
      attachments: [
        matches ? attachment : { ...attachment, id: `${stored.id}:file:0`, mime: image.mime },
      ],
    },
  };
}

export function provenanceReviewCases(directory: string): readonly SdkCase[] {
  const image = {
    type: "file",
    id: "wide-image",
    filename: imageName,
    mime: "image/x-editor",
  } as const;
  const normalized = { name: imageName, source: { type: "inline" }, mime: "image/jpeg" } as const;
  const original = { ...image, url: oversizedPng(0) };
  const replacedID = "msg_fixture_replaced_normalized";
  const staleSourceID = "msg_fixture_stale_data_source";
  const explicit = {
    type: "file",
    id: "native-data-source",
    filename: "inline.txt",
    mime: "text/x-editor",
    url: inline,
  } as const;
  const a = file(directory, "a");
  const malformedText = "Provenance: stay at @file without symbol details";
  const selection = range("@file", malformedText.indexOf("@file"));
  const plain = { ...legacyFile(a, selection), id: "plain", mime: "text/x-editor" };
  const malformed = {
    ...plain,
    mime: "text/x-editor",
    source: {
      type: "symbol",
      path: a.path,
      text: selection,
      name: "",
      kind: -1,
      range: {
        start: { line: 3, character: 0 },
        end: { line: 1, character: 0 },
      },
    },
  } as const;
  const equivalentSpan = range("@symbol", equivalentText.indexOf("@symbol"));
  const equivalent = ["one", "two"].map(
    (name, line) =>
      ({
        ...legacyFile(a, equivalentSpan),
        id: name,
        mime: "text/x-editor",
        source: {
          type: "symbol",
          path: a.path,
          text: equivalentSpan,
          name,
          kind: 12,
          range: {
            start: { line, character: 0 },
            end: { line, character: 1 },
          },
        },
      }) as const,
  );
  return [
    {
      method: "promptAsync",
      parts: [{ type: "text", text: normalizedText }, original],
      expected: {
        provenance: true,
        hook: { text: normalizedText, attachments: [original] },
        native: { text: normalizedText, files: [normalized], agents: [] },
        legacy: { text: normalizedText, attachments: [image] },
      },
    },
    {
      method: "promptAsync",
      messageID: replacedID,
      parts: [{ type: "text", text: replacedImageText }, original],
      expected: {
        provenance: true,
        hook: { text: replacedImageText, attachments: [original] },
        native: { text: replacedImageText, files: [normalized], agents: [] },
        legacy: {
          text: replacedImageText,
          attachments: [{ ...image, id: `${replacedID}:file:0`, mime: "image/jpeg" }],
        },
      },
    },
    {
      method: "promptAsync",
      parts: [{ type: "text", text: nativeDataSourceText }, explicit],
      expected: {
        provenance: true,
        hook: { text: nativeDataSourceText, attachments: [explicit] },
        native: {
          text: nativeDataSourceText,
          files: [{ name: explicit.filename, source: { type: "uri", uri: inline } }],
          agents: [],
        },
        legacy: { text: nativeDataSourceText, attachments: [explicit] },
      },
    },
    {
      method: "promptAsync",
      parts: [{ type: "text", text: malformedText }, malformed],
      expected: {
        provenance: true,
        hook: { text: malformedText, attachments: [plain] },
        native: { text: malformedText, files: [nativeFile(a, selection)], agents: [] },
        legacy: { text: malformedText, attachments: [plain] },
      },
    },
    {
      method: "promptAsync",
      messageID: staleSourceID,
      parts: [{ type: "text", text: staleDataSourceText }, explicit],
      expected: {
        provenance: true,
        hook: { text: staleDataSourceText, attachments: [explicit] },
        native: {
          text: staleDataSourceText,
          files: [
            {
              name: explicit.filename,
              source: { type: "uri", uri: inline },
              data: btoa("other inline bytes"),
            },
          ],
          agents: [],
        },
        legacy: {
          text: staleDataSourceText,
          attachments: [{ ...explicit, id: `${staleSourceID}:file:0`, mime: "text/plain" }],
        },
      },
    },
    {
      method: "promptAsync",
      parts: [{ type: "text", text: equivalentText }, ...equivalent],
      expected: {
        provenance: true,
        hook: { text: equivalentText, attachments: equivalent },
        native: {
          text: equivalentText,
          files: equivalent.map(() => nativeFile(a, equivalentSpan)),
          agents: [],
        },
        legacy: {
          text: equivalentText,
          attachments: equivalent.map(({ id, mime }) => ({
            ...legacyFile(a, equivalentSpan),
            id,
            mime,
          })),
        },
      },
    },
  ];
}
