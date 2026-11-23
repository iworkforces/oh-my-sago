import type { TextPartInput } from "@opencode-ai/sdk";
import {
  agentToken,
  file,
  legacyAgent,
  legacyFile,
  marker,
  mention,
  nativeFile,
  range,
  type SdkCase,
  token,
} from "./mention-cases.js";

export const annotationSecret = "annotation-secret";
export const ignoredInputText = "ignored annotated input";
export const ignoredHookText = "ignored hook output";
export const rewritePrefix = "Inserted by chat.message";
export const rewrittenID = "continuation";
export const discardedID = "identical-discarded";
export const instructionID = "ordinary-instruction";

export function annotationCases(directory: string): readonly SdkCase[] {
  const a = file(directory, "a");
  const b = file(directory, "b");
  const repeated = `Continue ${marker} with ${token} and ${agentToken}`;
  const localFile = repeated.indexOf(token);
  const localAgent = repeated.indexOf(agentToken);
  const dropped = "@discarded.txt";
  const input = `${repeated}\n${repeated}\nRemove ${dropped}\nFinish the instruction`;
  const fileBefore = range(token, repeated.length + 1 + localFile);
  const agentBefore = range(agentToken, repeated.length + 1 + localAgent);
  const droppedBefore = range(dropped, input.indexOf(dropped));
  const continuation: TextPartInput = {
    type: "text",
    id: rewrittenID,
    text: repeated,
    synthetic: true,
    metadata: { compaction_continue: true, nested: [null, { secret: annotationSecret }] },
    time: { start: 42.25 },
  };
  const other: TextPartInput = {
    type: "text",
    id: discardedID,
    text: repeated,
    metadata: { discarded: true },
    time: { start: 1, end: 2 },
  };
  const deleted = { type: "text", id: "remove-mention", text: `Remove ${dropped}` } as const;
  const instruction = {
    type: "text",
    id: instructionID,
    text: "Finish the instruction",
    synthetic: false,
    ignored: false,
  } as const;
  const ignoredInput = {
    type: "text",
    id: "ignored-input",
    text: ignoredInputText,
    ignored: true,
    metadata: { tag: annotationSecret },
  } as const;
  const ignoredOutput = {
    type: "text",
    id: "ignored-output",
    text: ignoredHookText,
    ignored: true,
    time: { start: 77, end: 80 },
  } as const;
  const prefix = { type: "text", text: rewritePrefix } as const;
  const restored = [prefix.text, instruction.text, continuation.text].join("\n");
  const stored = restored.replace(` ${marker}`, "");
  const fileAfter = range(token, restored.indexOf(token));
  const agentAfter = range(agentToken, restored.indexOf(agentToken));
  const storedFile = range(token, stored.indexOf(token));
  const storedAgent = range(agentToken, stored.indexOf(agentToken));
  const attachments = [
    legacyFile(a, fileBefore),
    legacyFile(b, droppedBefore),
    legacyAgent(agentBefore),
  ];
  const asyncParts: TextPartInput[] = [
    {
      type: "text",
      id: "async-note",
      text: "Async annotated instruction",
      time: { start: 12, end: 13 },
    },
    { type: "text", text: "Second asynchronous instruction", metadata: {} },
  ];
  const asyncText = asyncParts.map((part) => part.text).join("\n");
  return [
    {
      method: "prompt",
      parts: [
        other,
        continuation,
        deleted,
        instruction,
        ignoredInput,
        { ...legacyFile(a, fileBefore), mime: "text/plain" },
        { ...legacyFile(b, droppedBefore), mime: "text/plain" },
        legacyAgent(agentBefore),
      ],
      expected: {
        hook: {
          text: input,
          parts: [other, continuation, deleted, instruction, ignoredInput],
          attachments,
        },
        native: {
          text: stored,
          files: [nativeFile(a, storedFile), nativeFile(b)],
          agents: [{ name: "mention-expert", mention: mention(storedAgent) }],
        },
        legacy: {
          text: restored,
          parts: [
            prefix,
            instruction,
            { ...continuation, metadata: { ...continuation.metadata, rewritten: true } },
            ignoredInput,
            ignoredOutput,
          ],
          attachments: [legacyFile(a, fileAfter), legacyFile(b), legacyAgent(agentAfter)],
        },
      },
    },
    {
      method: "promptAsync",
      parts: asyncParts,
      expected: {
        hook: { text: asyncText, parts: asyncParts, attachments: [] },
        native: { text: asyncText, files: [], agents: [] },
        legacy: { text: asyncText, parts: asyncParts, attachments: [] },
      },
    },
  ];
}
