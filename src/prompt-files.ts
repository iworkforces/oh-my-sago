import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { SessionPrompt } from "@opencode/plugin/promise/session";
import type { FileAttachment } from "@opencode/schema/prompt";
import type { FilePart } from "@opencode-ai/sdk";
import { z } from "zod";
import { metadata, type JsonRecord } from "./domains/value.js";
import { LegacyFileSourceKind, PromptFileSourceKind } from "./enums.js";
import { filePath, fileSourceSchema } from "./prompt-mentions.js";
import type { InlineImageNormalizer } from "./session/prompt-image.js";

export const promptFilesMetadata = "omsago.promptFiles";

const provenanceFields = {
  id: z.string().optional(),
  mime: z.string().min(1).optional(),
  source: fileSourceSchema.optional(),
};
const slot = z.object({ ...provenanceFields, key: z.string(), content: z.string().optional() });
const sidecar = z.object({ messageID: z.string().optional(), files: z.array(slot) });

export type FileProvenance = {
  readonly id?: string | undefined;
  readonly mime?: string | undefined;
  readonly source?: FilePart["source"] | undefined;
};
export type DraftFile = NonNullable<SessionPrompt["prompt"]["files"]>[number];
type StoredFile = typeof FileAttachment.Type;
type FileLocator = readonly [kind: "uri" | "inline", value: string];

function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function fileKey(locator: FileLocator, file: Pick<DraftFile, "name" | "description" | "mention">) {
  const { name, description, mention } = file;
  return digest(
    JSON.stringify([locator, name, description, mention?.start, mention?.end, mention?.text]),
  );
}

function draftKey(file: DraftFile): string {
  return fileKey(["uri", file.uri], file);
}

async function inlineDigest(
  { uri, name }: DraftFile,
  normalizeImage: InlineImageNormalizer | undefined,
): Promise<string | undefined> {
  if (/^media:[a-f0-9]{64}$/.test(uri)) return uri.slice(6);
  const comma = uri.indexOf(",");
  if (!uri.startsWith("data:") || comma < 0) return undefined;
  const encoded = uri.slice(comma + 1);
  const base64 = uri
    .slice(5, comma)
    .split(";")
    .some((part) => part.toLowerCase() === "base64");
  let bytes: Buffer;
  try {
    bytes = base64 ? Buffer.from(encoded, "base64") : Buffer.from(decodeURIComponent(encoded));
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  return digest(normalizeImage === undefined ? bytes : await normalizeImage(bytes, name));
}

async function expectedStoredBinding(
  file: DraftFile,
  normalizeImage: InlineImageNormalizer | undefined,
) {
  const path = filePath(file.uri);
  if (path !== undefined)
    return { key: fileKey(["uri", file.uri], { ...file, name: file.name ?? basename(path) }) };
  const content = await inlineDigest(file, normalizeImage);
  // A native explicit URI describes inline data but does not select what gets loaded.
  if (file.source?.type === PromptFileSourceKind.Uri)
    return { key: fileKey(["uri", file.source.uri], file), content: content ?? "unbound" };
  return { key: fileKey(["inline", content ?? "unbound"], file) };
}

function storedKey(file: StoredFile): string {
  const locator: FileLocator =
    file.source.type === PromptFileSourceKind.Uri
      ? ["uri", file.source.uri]
      : ["inline", digest(Buffer.from(file.data, "base64"))];
  return fileKey(locator, file);
}

export function draftFileProvenance(
  files: readonly DraftFile[],
  entries: readonly FileProvenance[],
): JsonRecord {
  return metadata({
    files: files.map((file, index) => ({ ...entries[index], key: draftKey(file) })),
  });
}

export function readDraftFileProvenance(
  stored: unknown,
  files: readonly DraftFile[],
): readonly (FileProvenance | undefined)[] {
  const parsed = sidecar.safeParse(stored);
  if (
    !parsed.success ||
    parsed.data.messageID !== undefined ||
    parsed.data.files.length !== files.length
  )
    return [];
  return parsed.data.files.map(({ key, content, ...entry }, index) => {
    const file = files[index];
    return file !== undefined && content === undefined && key === draftKey(file)
      ? entry
      : undefined;
  });
}

export async function finishFileProvenance(
  event: SessionPrompt,
  entries: readonly (FileProvenance | undefined)[],
  normalizeImage: InlineImageNormalizer | undefined,
): Promise<void> {
  const { [promptFilesMetadata]: draft, ...other } = event.metadata ?? {};
  if (draft === undefined && entries.length === 0) return;
  const files = event.prompt.files ?? [];
  const hints = files.map((file, index): FileProvenance => {
    const { id, mime, source } = entries[index] ?? {};
    const fallbackPath =
      filePath(file.uri) ??
      (file.source?.type === PromptFileSourceKind.Uri ? filePath(file.source.uri) : undefined);
    return {
      id: id === `${event.messageID}:file:${index}` ? undefined : id,
      mime,
      source:
        file.mention !== undefined &&
        (source?.type === LegacyFileSourceKind.Symbol || source?.path !== fallbackPath)
          ? source
          : undefined,
    };
  });
  if (
    !hints.some(
      ({ id, mime, source }) => id !== undefined || mime !== undefined || source !== undefined,
    )
  ) {
    if (draft !== undefined) event.metadata = other;
    return;
  }
  const slots = await Promise.all(
    files.map(async (file, index) => ({
      ...hints[index],
      ...(await expectedStoredBinding(file, normalizeImage)),
    })),
  );
  event.metadata = {
    ...other,
    [promptFilesMetadata]: metadata({ messageID: event.messageID, files: slots }),
  };
}

export function readStoredFileProvenance(
  stored: unknown,
  record: { readonly id: string; readonly files?: readonly StoredFile[] | undefined },
): readonly (FileProvenance | undefined)[] {
  const parsed = sidecar.safeParse(stored);
  const { id, files = [] } = record;
  if (!parsed.success || parsed.data.messageID !== id || parsed.data.files.length !== files.length)
    return [];
  const matches = files.map((file, index) => {
    const key = storedKey(file);
    const storedFile = parsed.data.files[index];
    if (storedFile === undefined) return { key, entry: undefined };
    const { key: expected, content, ...entry } = storedFile;
    return {
      key,
      entry:
        key === expected &&
        (content === undefined || content === digest(Buffer.from(file.data, "base64")))
          ? entry
          : undefined,
    };
  });
  // Equivalent stored positions cannot disambiguate differing legacy references. Keep their
  // ordered IDs, but report only the native mention when the symbol details disagree.
  const sources = new Map<string, string | undefined>();
  const ambiguous = new Set<string>();
  for (const { key, entry } of matches) {
    const source = JSON.stringify(entry?.source);
    if (sources.has(key) && sources.get(key) !== source) ambiguous.add(key);
    else sources.set(key, source);
  }
  return matches.map(({ key, entry }) =>
    entry === undefined || !ambiguous.has(key) ? entry : { ...entry, source: undefined },
  );
}

export function filePartIDs(
  messageID: string,
  parts: readonly ({ readonly id?: string | undefined } | undefined)[],
  textIDs: ReadonlySet<string>,
): string[] {
  const counts = new Map<string, number>();
  for (const entry of parts) {
    const id = entry?.id;
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return parts.map((part, index) => {
    const id = part?.id;
    const base = `${messageID}:file:${index}`;
    let fallback = base;
    while (textIDs.has(fallback)) fallback += ":";
    return id === undefined ||
      id.trim() === "" ||
      counts.get(id) !== 1 ||
      textIDs.has(id) ||
      id.startsWith(`${messageID}:agent:`) ||
      (id.startsWith(`${messageID}:file:`) && id !== base)
      ? fallback
      : id;
  });
}
