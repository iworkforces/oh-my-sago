import type { Plugin } from "@opencode/plugin";
import { metadata, type JsonRecord } from "../domains/value.js";
import { PartKind } from "../enums.js";
import { draftFileProvenance, promptFilesMetadata } from "../prompt-files.js";
import {
  joinedPromptText,
  nativeAgentMention,
  nativeFileMention,
  rebaseFileSource,
} from "../prompt-mentions.js";
import { encodePromptText, promptTextMetadata } from "../prompt-text.js";
import { hideMarkers, markerEdits } from "../session/markers.js";
import { reminderBlock } from "../session/messages.js";
import { assertNever } from "./errors.js";
import type { PromptPart } from "./requests.js";

type NativePrompt = Parameters<Plugin.Context["session"]["prompt"]>[0];
type PromptText = Extract<PromptPart, { type: typeof PartKind.Text }>;
type NativeParts = {
  readonly text: string;
  readonly files: NonNullable<NativePrompt["files"]>;
  readonly annotations: JsonRecord;
  readonly agents: NonNullable<NativePrompt["agents"]>;
  readonly annotatedParts: readonly PromptText[] | undefined;
};

export function withoutPromptNotices(
  parts: readonly PromptText[],
  text: string,
  discarded: ReadonlySet<string>,
): { readonly text: string; readonly annotations: ReturnType<typeof encodePromptText> } {
  const hidden = markerEdits(text);
  const originalOffset = (offset: number, afterMarker: boolean): number => {
    let original = offset;
    for (const edit of hidden.edits) {
      if (edit.offset > offset || (!afterMarker && edit.offset === offset)) break;
      original += edit.text.length;
    }
    return original;
  };
  const cuts = [...hidden.text.matchAll(reminderBlock)].flatMap((match) => {
    if (!discarded.has(match[0])) return [];
    const start = originalOffset(match.index, true);
    const end = originalOffset(match.index + match[0].length, false);
    return [{ start, end, markers: hideMarkers(text.slice(start, end)).markers }];
  });
  let offset = 0;
  const retained = parts.flatMap((part) => {
    if (part.ignored === true) return [part];
    const end = offset + part.text.length;
    let cursor = offset;
    let kept = "";
    let changed = false;
    for (const cut of cuts) {
      if (cut.end <= cursor) continue;
      if (cut.start >= end) break;
      kept += text.slice(cursor, Math.max(cursor, cut.start));
      cursor = Math.min(cut.end, end);
      changed = true;
    }
    kept += text.slice(cursor, end);
    offset = end + 1;
    if (!changed) return [part];
    if (kept.trim() === "") return [];
    if (hideMarkers(kept).text.trim() === "") return [{ type: PartKind.Text, text: kept }];
    return [{ ...part, text: kept }];
  });
  const markers = cuts.flatMap((cut) => cut.markers);
  if (markers.length > 0) retained.push({ type: PartKind.Text, text: markers.join("\n") });
  const joined = joinedPromptText(retained).text;
  return { text: joined, annotations: encodePromptText(retained, joined) };
}

export function promptParts(parts: readonly PromptPart[], messageID?: string): NativeParts {
  const texts = parts.filter((part) => part.type === PartKind.Text);
  const joined = joinedPromptText(texts);
  // Ignored-only input without annotations retains the established joined hook projection.
  const annotatedParts = texts.some(
    (part) =>
      part.metadata !== undefined || part.time !== undefined || part.synthetic !== undefined,
  )
    ? texts
    : undefined;

  const files = [];
  const fileProvenance = [];
  const agents = [];
  for (const part of parts) {
    switch (part.type) {
      case PartKind.Text:
        break;
      case PartKind.File: {
        const mention = joined.resolve(nativeFileMention(part.source, part.url));
        files.push({
          uri: part.url,
          ...(part.filename === undefined ? {} : { name: part.filename }),
          ...(mention === undefined ? {} : { mention }),
        });
        fileProvenance.push({
          id: part.id,
          mime: part.mime === "" ? undefined : part.mime,
          source: rebaseFileSource(part.source, part.url, mention),
        });
        break;
      }
      case PartKind.Agent: {
        const mention = joined.resolve(nativeAgentMention(part.source));
        agents.push({ name: part.name, ...(mention === undefined ? {} : { mention }) });
        break;
      }
      default:
        assertNever(part);
    }
  }
  return {
    text: joined.text,
    files,
    agents,
    annotatedParts,
    annotations: {
      ...(files.length === 0
        ? {}
        : { [promptFilesMetadata]: draftFileProvenance(files, fileProvenance) }),
      ...(annotatedParts === undefined
        ? {}
        : {
            [promptTextMetadata]: metadata(
              encodePromptText(annotatedParts, joined.text, messageID),
            ),
          }),
    },
  };
}
