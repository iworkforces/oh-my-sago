import { isAbsolute, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentPart, FilePart } from "@opencode-ai/sdk";
import type { PromptMention } from "@opencode/schema/prompt";
import { z } from "zod";
import { LegacyFileSourceKind } from "./enums.js";

type FileSource = NonNullable<FilePart["source"]>;
const span = z.object({ value: z.string(), start: z.number(), end: z.number() });
const position = z.object({
  line: z.number().int().nonnegative(),
  character: z.number().int().nonnegative(),
});
const sourceLocation = { path: z.string().min(1), text: span };
export const fileSourceSchema: z.ZodType<FileSource> = z.union([
  z.object({
    ...sourceLocation,
    type: z.literal(LegacyFileSourceKind.Symbol),
    name: z.string().min(1),
    kind: z.number().int().nonnegative(),
    range: z
      .object({ start: position, end: position })
      .refine(
        ({ start, end }) =>
          start.line < end.line || (start.line === end.line && start.character <= end.character),
      ),
  }),
  z
    .object({
      ...sourceLocation,
      type: z.enum([LegacyFileSourceKind.File, LegacyFileSourceKind.Symbol]),
    })
    .transform(({ path, text }) => ({ type: LegacyFileSourceKind.File, path, text })),
]);

export function nativeAgentMention(source: unknown): PromptMention | undefined {
  const parsed = span.safeParse(source);
  if (!parsed.success) return undefined;
  const { start, end, value } = parsed.data;
  return { start, end, text: value };
}

export function nativeFileMention(
  source: unknown,
  uri: string | undefined,
): PromptMention | undefined {
  const valid = sourceForURI(source, uri);
  return valid === undefined ? undefined : nativeAgentMention(valid.text);
}

function sourceForURI(source: unknown, uri: string | undefined): FileSource | undefined {
  const parsed = fileSourceSchema.safeParse(source);
  if (!parsed.success) return undefined;
  const { path } = parsed.data;
  const local = filePath(uri);
  // The URL supplies the file, not the legacy source. Conflicting provenance drops only the span.
  return local !== undefined && isAbsolute(path) && normalize(path) === normalize(local)
    ? parsed.data
    : undefined;
}

export function checkedMention(
  mention: PromptMention | undefined,
  text: string,
): PromptMention | undefined {
  if (
    mention === undefined ||
    !Number.isSafeInteger(mention.start) ||
    !Number.isSafeInteger(mention.end) ||
    mention.start < 0 ||
    mention.start >= mention.end ||
    mention.end > text.length ||
    text.slice(mention.start, mention.end) !== mention.text
  )
    return undefined;
  return mention;
}

export function offsetMention(mention: PromptMention, offset: number): PromptMention {
  return { text: mention.text, start: mention.start + offset, end: mention.end + offset };
}

export function unchangedMention(
  mention: PromptMention | undefined,
  original: string,
  output: string,
): PromptMention | undefined {
  const checked = checkedMention(mention, output);
  if (checked === undefined || checkedMention(checked, original) === undefined) return undefined;
  if (output.startsWith(original)) return checked;
  // Never relocate by searching. On a rewrite, competing occurrences make a stale range unsafe.
  const unique = (text: string) =>
    text.indexOf(checked.text) === checked.start &&
    text.indexOf(checked.text, checked.start + 1) === -1;
  return unique(original) && unique(output) ? checked : undefined;
}

type TextPart = {
  readonly id?: string | undefined;
  readonly text: string;
  readonly ignored?: boolean | undefined;
};

type JoinedPrompt = {
  readonly text: string;
  source(
    mention: PromptMention | undefined,
  ): { part: TextPart; mention: PromptMention } | undefined;
  resolve(mention: PromptMention | undefined): PromptMention | undefined;
  fromPart(mention: PromptMention | undefined, original: TextPart): PromptMention | undefined;
};

export function joinedPromptText(parts: readonly TextPart[]): JoinedPrompt {
  const texts: string[] = [];
  let next = 0;
  const segments = parts.map((part) => {
    const offset = part.ignored === true ? undefined : next;
    if (offset !== undefined) {
      texts.push(part.text);
      next += part.text.length + 1;
    }
    return { part, offset };
  });
  return {
    text: texts.join("\n"),
    source(mention) {
      if (mention === undefined) return undefined;
      for (const { part, offset } of segments) {
        if (offset === undefined) continue;
        const local = checkedMention(offsetMention(mention, -offset), part.text);
        if (local !== undefined) return { part, mention: local };
      }
      return undefined;
    },
    // A legacy source can address the joined text or a part, but cannot name that part.
    resolve(mention) {
      if (mention === undefined) return undefined;
      const offsets = new Set<number>();
      for (const segment of segments) {
        const { offset, part } = segment;
        const local = checkedMention(mention, part.text) !== undefined;
        if (offset === undefined) {
          if (local) return undefined;
          continue;
        }
        if (local) offsets.add(offset);
        if (checkedMention(offsetMention(mention, -offset), part.text) !== undefined)
          offsets.add(0);
        if (offsets.size > 1) return undefined;
      }
      const [offset] = offsets;
      return offset === undefined ? undefined : offsetMention(mention, offset);
    },
    fromPart(mention, original) {
      const matches = segments.filter(({ part }) => part.id === original.id);
      const segment = matches.length === 1 ? matches[0] : undefined;
      if (segment?.offset === undefined) return undefined;
      const checked = unchangedMention(mention, original.text, segment.part.text);
      return checked === undefined ? undefined : offsetMention(checked, segment.offset);
    },
  };
}

export function withMention<T extends { readonly mention?: PromptMention | undefined }>(
  attachment: T,
  mention: PromptMention | undefined,
): Omit<T, "mention"> & { mention?: PromptMention } {
  const { mention: _mention, ...fields } = attachment;
  return { ...fields, ...(mention === undefined ? {} : { mention }) };
}

export function legacyMention(mention: PromptMention): NonNullable<AgentPart["source"]> {
  return { start: mention.start, end: mention.end, value: mention.text };
}

export function legacyFileSource(
  uri: string | undefined,
  mention: PromptMention | undefined,
  provenance?: FileSource,
): FileSource | undefined {
  if (mention === undefined) return undefined;
  const validated = sourceForURI(provenance, uri);
  if (
    validated?.text.start === mention.start &&
    validated.text.end === mention.end &&
    validated.text.value === mention.text
  )
    return validated;
  const path = filePath(uri);
  return path === undefined
    ? undefined
    : { type: LegacyFileSourceKind.File, path, text: legacyMention(mention) };
}

export function rebaseFileSource(
  source: unknown,
  uri: string | undefined,
  mention: PromptMention | undefined,
): FileSource | undefined {
  const valid = sourceForURI(source, uri);
  return valid === undefined || mention === undefined
    ? undefined
    : { ...valid, text: legacyMention(mention) };
}

export function filePath(uri: string | undefined): string | undefined {
  if (uri === undefined) return undefined;
  const url = URL.parse(uri);
  if (url?.protocol !== "file:") return undefined;
  try {
    return fileURLToPath(url);
  } catch (error) {
    if (error instanceof TypeError || error instanceof URIError) return undefined;
    throw error;
  }
}
