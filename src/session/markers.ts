import type { SessionPrompt } from "@opencode/plugin/promise/session";
import type { PromptMention } from "@opencode/schema/prompt";
import { z } from "zod";
import { ignoredMetadata } from "../drift.js";
import { checkedMention, offsetMention, withMention } from "../prompt-mentions.js";

/** Prompt metadata listing the OmO markers taken out of a stored user prompt's text. */
export const markerMetadata = "omsago.markers";
const markerEditsMetadata = "omsago.markerEdits";
const storedList = z.array(z.string());
const storedEdits = z.array(z.object({ offset: z.number().int().nonnegative(), text: z.string() }));

// OmO reads these comments from legacy history to recognize its notices.
const marker = /\s*<!--\s*OMO_[A-Z_]+\s*-->/g;

export function markerEdits(text: string): {
  readonly text: string;
  readonly markers: string[];
  readonly edits: { offset: number; text: string }[];
} {
  let clean = "";
  let cursor = 0;
  const edits = [];
  const markers = [];
  for (const match of text.matchAll(marker)) {
    const removed = match[0];
    clean += text.slice(cursor, match.index);
    edits.push({ offset: clean.length, text: removed });
    markers.push(removed.trim());
    cursor = match.index + removed.length;
  }
  if (edits.length === 0) return { text, markers, edits };
  const suffix = text.slice(cursor);
  const retained = suffix.trimEnd();
  clean += retained;
  const trailing = suffix.slice(retained.length);
  if (trailing.length > 0) edits.push({ offset: clean.length, text: trailing });
  return { text: clean, markers, edits };
}

export function hideMarkers(text: string): { text: string; markers: string[] } {
  const { text: clean, markers } = markerEdits(text);
  return { text: clean, markers };
}

export function stripPromptMarkers(event: SessionPrompt): void {
  const original = event.prompt.text;
  const { text, markers, edits } = markerEdits(original);
  if (edits.length === 0) return;
  const rebase = (candidate: PromptMention | undefined): PromptMention | undefined => {
    const mention = checkedMention(candidate, original);
    if (mention === undefined) return undefined;
    let removed = 0;
    for (const edit of edits) {
      const start = edit.offset + removed;
      if (start >= mention.end) break;
      removed += edit.text.length;
      if (start + edit.text.length > mention.start) return undefined;
    }
    return checkedMention(offsetMention(mention, -removed), text);
  };
  const { files, agents, skills } = event.prompt;
  event.prompt.text = text;
  if (files !== undefined)
    event.prompt.files = files.map((file) => withMention(file, rebase(file.mention)));
  if (agents !== undefined)
    event.prompt.agents = agents.map((agent) => withMention(agent, rebase(agent.mention)));
  if (skills !== undefined)
    event.prompt.skills = skills.map((skill) => withMention(skill, rebase(skill.mention)));
  event.metadata = { ...event.metadata, [markerMetadata]: markers, [markerEditsMetadata]: edits };
}

/** The markers a stored prompt was saved without; a value that is not a string list reads as none. */
export function storedMarkers(
  sessionID: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const stored = metadata?.[markerMetadata];
  if (stored === undefined) return [];
  const parsed = storedList.safeParse(stored);
  if (parsed.success) return parsed.data;
  ignoredMetadata(sessionID, markerMetadata);
  return [];
}

export function showMarkers(
  sessionID: string,
  text: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): string {
  return restoreMarkers(sessionID, text, metadata).text;
}

export function restoreMarkers(
  sessionID: string,
  text: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): {
  readonly text: string;
  readonly mention: (candidate: PromptMention | undefined) => PromptMention | undefined;
} {
  const markers = storedMarkers(sessionID, metadata);
  const parsed = storedEdits.safeParse(metadata?.[markerEditsMetadata]);
  const edits =
    markers.length > 0 &&
    parsed.success &&
    parsed.data.every(
      (edit, index, all) =>
        edit.offset <= text.length && edit.offset >= (all[index - 1]?.offset ?? 0),
    )
      ? parsed.data
      : [];
  let cursor = 0;
  let restored = "";
  for (const edit of edits) {
    restored += text.slice(cursor, edit.offset) + edit.text;
    cursor = edit.offset;
  }
  return {
    text: edits.length === 0 ? [text, ...markers].join("\n") : restored + text.slice(cursor),
    mention(candidate: PromptMention | undefined): PromptMention | undefined {
      const mention = checkedMention(candidate, text);
      if (mention === undefined) return undefined;
      let inserted = 0;
      for (const edit of edits) {
        if (edit.offset >= mention.end) break;
        if (edit.offset > mention.start) return undefined;
        inserted += edit.text.length;
      }
      return offsetMention(mention, inserted);
    },
  };
}
