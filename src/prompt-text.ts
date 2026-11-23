import { createHash, randomUUID } from "node:crypto";
import type { TextPart } from "@opencode-ai/sdk";
import { z } from "zod";
import { CompatibilityError, jsonRecord } from "./domains/value.js";
import { PartKind } from "./enums.js";

export const promptTextMetadata = "omsago.promptText";
type PromptTextFields = {
  readonly synthetic: z.ZodOptional<z.ZodBoolean>;
  readonly ignored: z.ZodOptional<z.ZodBoolean>;
  readonly metadata: z.ZodOptional<typeof jsonRecord>;
  readonly time: z.ZodOptional<
    z.ZodObject<{ start: z.ZodNumber; end: z.ZodOptional<z.ZodNumber> }, z.core.$strict>
  >;
};
export const promptTextFields: PromptTextFields = {
  synthetic: z.boolean().optional(),
  ignored: z.boolean().optional(),
  metadata: jsonRecord.optional(),
  time: z.strictObject({ start: z.number(), end: z.number().optional() }).optional(),
};

const textAnnotations = z.object(promptTextFields);
type SlotSchema = z.ZodObject<
  PromptTextFields & {
    id: z.ZodString;
    length: z.ZodOptional<z.ZodNumber>;
    hidden: z.ZodOptional<z.ZodString>;
  },
  z.core.$strict
>;
const slot: SlotSchema = z.strictObject({
  ...promptTextFields,
  id: z.string().min(1),
  length: z.number().int().nonnegative().optional(),
  hidden: z.string().optional(),
});
type LayoutSchema = z.ZodObject<
  { digest: z.ZodString; parts: z.ZodArray<SlotSchema> },
  z.core.$strict
>;
const layout: LayoutSchema = z.strictObject({
  digest: z.string(),
  parts: z.array(slot),
});
type TextInput = {
  readonly id?: string | undefined;
  readonly text: string;
  readonly synthetic?: boolean | undefined;
  readonly ignored?: boolean | undefined;
  readonly metadata?: unknown;
  readonly time?: unknown;
};
type Identity = Pick<TextPart, "sessionID" | "messageID">;

function digest(text: string): string {
  return createHash("sha256").update(text, "utf16le").digest("hex");
}

function attachmentID(id: string, messageID: string | undefined): boolean {
  return (
    messageID !== undefined &&
    (id.startsWith(`${messageID}:file:`) || id.startsWith(`${messageID}:agent:`))
  );
}

/** Visible parts occupy slots in the rendered text; ignored parts have no model-facing slot. */
export function encodePromptText(
  parts: readonly TextInput[],
  text: string,
  messageID?: string,
): z.output<LayoutSchema> {
  const counts = new Map<string, number>();
  for (const { id } of parts) {
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return {
    digest: digest(text),
    parts: parts.map((part) => {
      const parsed = textAnnotations.safeParse(part);
      if (!parsed.success) throw new CompatibilityError("chat.message text annotations");
      let id = part.id;
      if (id === undefined || id === "" || counts.get(id) !== 1 || attachmentID(id, messageID)) {
        do {
          id = randomUUID();
        } while (counts.has(id));
        counts.set(id, 1);
      }
      return {
        ...parsed.data,
        id,
        ...(part.ignored === true ? { hidden: part.text } : { length: part.text.length }),
      };
    }),
  };
}

/** Reverse the layout only against the exact text that was encoded, after marker restoration. */
export function readPromptText(
  stored: unknown,
  text: string,
  identity: Identity,
): TextPart[] | undefined {
  const parsed = layout.safeParse(stored);
  if (!parsed.success || parsed.data.digest !== digest(text)) return undefined;
  const ids = new Set(parsed.data.parts.map((part) => part.id));
  if (ids.size !== parsed.data.parts.length) return undefined;
  const parts: TextPart[] = [];
  let end: number | undefined;
  for (const { length, hidden, id, ...annotations } of parsed.data.parts) {
    let content: string;
    if (annotations.ignored === true) {
      if (hidden === undefined || length !== undefined) return undefined;
      content = hidden;
    } else {
      if (length === undefined || hidden !== undefined) return undefined;
      if (end !== undefined && text[end] !== "\n") return undefined;
      const start = end === undefined ? 0 : end + 1;
      end = start + length;
      if (end > text.length) return undefined;
      content = text.slice(start, end);
    }
    let key = id;
    if (attachmentID(key, identity.messageID)) {
      key = `${identity.messageID}:text:${parts.length}`;
      while (ids.has(key)) key += ":";
      ids.add(key);
    }
    const { synthetic, ignored, metadata, time } = annotations;
    parts.push({
      ...identity,
      id: key,
      type: PartKind.Text,
      text: content,
      ...(synthetic === undefined ? {} : { synthetic }),
      ...(ignored === undefined ? {} : { ignored }),
      ...(metadata === undefined ? {} : { metadata }),
      ...(time === undefined
        ? {}
        : { time: { start: time.start, ...(time.end === undefined ? {} : { end: time.end }) } }),
    });
  }
  return (end ?? 0) === text.length ? parts : undefined;
}
