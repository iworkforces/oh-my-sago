import type { Part, TextPart } from "@opencode-ai/sdk";
import { PartKind } from "../enums.js";
import { CompatibilityError } from "./value.js";

/**
 * The text parts a command hook left. OmO answers a command it knows by adding its own expansion,
 * inside these tags, next to the bridge's. That part covers the invocation, so the bridge's
 * expansion goes when the hook left it as it was. An edited expansion and every other part stay.
 */
export function commandTextParts(
  name: string,
  initial: Pick<TextPart, "id" | "text">,
  parts: readonly Part[],
): TextPart[] {
  const texts = parts.map((part) => {
    if (part.type !== PartKind.Text)
      throw new CompatibilityError(`command ${name}: ${part.type} part`);
    return part;
  });
  const replaced = texts.some(
    (part) =>
      part.id !== initial.id &&
      part.text.startsWith("<auto-slash-command>") &&
      part.text.endsWith("</auto-slash-command>"),
  );
  if (!replaced) return texts;
  const unchanged = texts.findIndex((part) => part.id === initial.id && part.text === initial.text);
  if (unchanged !== -1) texts.splice(unchanged, 1);
  return texts;
}
