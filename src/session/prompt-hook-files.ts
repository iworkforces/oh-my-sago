import type { SessionPrompt } from "@opencode/plugin/promise/session";
import type { PromptMention } from "@opencode/schema/prompt";
import type { FilePart, TextPart } from "@opencode-ai/sdk";
import { PartKind, PromptFileSourceKind } from "../enums.js";
import {
  filePartIDs,
  promptFilesMetadata,
  readDraftFileProvenance,
  type DraftFile,
  type FileProvenance,
} from "../prompt-files.js";
import {
  checkedMention,
  filePath,
  legacyFileSource,
  nativeFileMention,
  rebaseFileSource,
  withMention,
} from "../prompt-mentions.js";

const unknownMime = "application/octet-stream";
type OriginalFile = {
  readonly file: DraftFile;
  readonly projected: FilePart;
  readonly uri: string | undefined;
  readonly mention: PromptMention | undefined;
  readonly mime: string | undefined;
  readonly legacyID: string | undefined;
  readonly hasSource: boolean;
};

export function projectPromptFiles(
  event: SessionPrompt,
  texts: readonly TextPart[],
): ReadonlyMap<string, OriginalFile> {
  const files = event.prompt.files ?? [];
  const stored = readDraftFileProvenance(event.metadata?.[promptFilesMetadata], files);
  const hints = files.map((_, index) => stored[index]);
  const ids = filePartIDs(event.messageID, hints, new Set(texts.map((part) => part.id)));
  return new Map(
    files.map((file, index): [string, OriginalFile] => {
      const hint = hints[index];
      const id = ids[index] ?? `${event.messageID}:file:${index}`;
      const mention = checkedMention(file.mention, event.prompt.text);
      const uri =
        filePath(file.uri) !== undefined
          ? file.uri
          : file.source?.type === PromptFileSourceKind.Uri
            ? file.source.uri
            : file.source === undefined
              ? file.uri
              : undefined;
      const source = legacyFileSource(uri, mention, hint?.source);
      const projected = {
        sessionID: event.sessionID,
        messageID: event.messageID,
        id,
        type: PartKind.File,
        mime: hint?.mime ?? unknownMime,
        url: file.uri,
        ...(file.name === undefined ? {} : { filename: file.name }),
        ...(source === undefined ? {} : { source }),
      } satisfies FilePart;
      return [
        id,
        {
          file,
          projected,
          uri,
          mention,
          mime: hint?.mime,
          legacyID: hint?.id,
          hasSource: source !== undefined,
        },
      ];
    }),
  );
}

export function acceptPromptFile(
  part: FilePart,
  originalFiles: ReadonlyMap<string, OriginalFile>,
  restoreMention: (
    mention: PromptMention | undefined,
    original: PromptMention | undefined,
  ) => PromptMention | undefined,
): { readonly file: DraftFile; readonly provenance: FileProvenance } {
  const candidate = originalFiles.get(part.id);
  const original = candidate?.file.uri === part.url ? candidate : undefined;
  const uri = original === undefined ? part.url : original.uri;
  const mention = restoreMention(
    part.source === undefined
      ? original?.hasSource !== true
        ? original?.mention
        : undefined
      : nativeFileMention(part.source, uri),
    original?.mention,
  );
  const { name: _name, ...rest } = original?.file ?? {};
  return {
    file: withMention(
      { ...rest, uri: part.url, ...(part.filename === undefined ? {} : { name: part.filename }) },
      mention,
    ),
    provenance: {
      id: original !== undefined && original.legacyID === undefined ? undefined : part.id,
      mime:
        part.mime === "" ||
        (original !== undefined && original.mime === undefined && part.mime === unknownMime)
          ? undefined
          : part.mime,
      source: rebaseFileSource(part.source, uri, mention),
    },
  };
}
