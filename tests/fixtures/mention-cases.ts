import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentPart, FilePart, FilePartInput, SessionPromptData } from "@opencode-ai/sdk";

const name = "same.txt";
const token = `@${name}`;
const expert = "mention-expert";
const agentToken = `@${expert}`;
export const marker = "<!-- OMO_INTERNAL_NOREPLY -->";
const inline = "data:text/plain;base64,aW5saW5lIGNvbnRlbnRz";
const inlinePart = { type: "file", filename: "inline.txt", url: inline } as const;
const nativeInline = { name: "inline.txt", source: { type: "inline" } } as const;

export function testFiles(directory: string): readonly ReturnType<typeof file>[] {
  return [file(directory, "a"), file(directory, "b"), file(directory, "ignored")];
}

function file(directory: string, folder: string) {
  const path = join(directory, folder, name);
  return { path, url: pathToFileURL(path).href, contents: `${folder} file contents` };
}

function range(value: string, start: number) {
  return { value, start, end: start + value.length };
}

type Range = ReturnType<typeof range>;
type Mention = { readonly text: string; readonly start: number; readonly end: number };
type File = ReturnType<typeof file>;
export type LegacyAttachment =
  | Pick<FilePart, "type" | "filename" | "url" | "source">
  | Pick<AgentPart, "type" | "name" | "source">;

type NativeFile = {
  readonly name: string;
  readonly source: { readonly type: "uri"; readonly uri: string } | { readonly type: "inline" };
  readonly mention?: Mention;
  readonly description?: string;
};

export type MentionOutcome = {
  readonly hook: { readonly text: string; readonly attachments: readonly LegacyAttachment[] };
  readonly native: {
    readonly text: string;
    readonly files: readonly NativeFile[];
    readonly agents: readonly { readonly name: string; readonly mention?: Mention }[];
  };
  readonly legacy: { readonly text: string; readonly attachments: readonly LegacyAttachment[] };
};

function mention(selection: Range): Mention {
  return { text: selection.value, start: selection.start, end: selection.end };
}

function legacyFile(attachment: File, selection?: Range) {
  return {
    type: "file",
    filename: name,
    url: attachment.url,
    ...(selection === undefined
      ? {}
      : { source: { type: "file" as const, path: attachment.path, text: selection } }),
  } as const;
}

function nativeFile(attachment: File, selection?: Range) {
  return {
    name,
    source: { type: "uri", uri: attachment.url },
    ...(selection === undefined ? {} : { mention: mention(selection) }),
  } as const;
}

function legacyAgent(source?: Range) {
  return { type: "agent", name: expert, ...(source === undefined ? {} : { source }) } as const;
}

type SdkCase = {
  readonly method: "prompt" | "promptAsync";
  readonly parts: NonNullable<SessionPromptData["body"]>["parts"];
  readonly expected: MentionOutcome;
};

export function sdkCases(directory: string): readonly SdkCase[] {
  const a = file(directory, "a");
  const b = file(directory, "b");
  const ignored = file(directory, "ignored");
  const beforeFirst = "Inspect ";
  const beforeSecond = `${beforeFirst}${token} then `;
  const beforeAgent = `${beforeSecond}${token} with `;
  const repeated = `${beforeAgent}${agentToken}`;
  const first = range(token, beforeFirst.length);
  const second = range(token, beforeSecond.length);
  const agent = range(agentToken, beforeAgent.length);
  const intact = [legacyFile(a, first), legacyFile(b, second), legacyAgent(agent)];
  const heading = "SDK hook edits";
  const beforeKept = `Before ${marker} keep `;
  const beforeEdited = `${beforeKept}@keep.txt and replace `;
  const beforeRemoved = `${beforeEdited}@edit.txt. Add `;
  const tail = `${beforeRemoved}@inline too.`;
  const hookText = `${heading}\n${tail}`;
  const localEdited = range("@edit.txt", beforeEdited.length);
  const localRemoved = range("@inline", beforeRemoved.length);
  const kept = range("@keep.txt", `${heading}\n${beforeKept}`.length);
  const edited = range("@edit.txt", `${heading}\n${beforeEdited}`.length);
  const remove = range("@inline", `${heading}\n${beforeRemoved}`.length);
  const absent = range("@ignored.txt", "Ignored ".length);
  const restored = hookText.replace("@edit.txt", "[redacted]");
  const stored = restored.replace(` ${marker}`, "");
  const storedKept = range("@keep.txt", `${heading}\nBefore keep `.length);
  const ambiguousHeading = "Repeat it";
  const ambiguousTail = `${token} ${token}`;
  const ambiguousText = `${ambiguousHeading}\n${ambiguousTail}`;
  const ambiguous = range(token, ambiguousHeading.length + 1);
  const inputFiles: FilePartInput[] = [
    legacyFile(a, kept),
    legacyFile(b, localEdited),
    legacyFile(ignored, absent),
    legacyFile(b, localRemoved),
  ].map((part) => ({ ...part, mime: "text/plain" }));
  return [
    {
      method: "prompt",
      parts: [
        { type: "text", text: repeated },
        { ...legacyFile(a, first), mime: "text/plain" },
        { ...legacyFile(b, second), mime: "text/plain" },
        legacyAgent(agent),
      ],
      expected: {
        hook: { text: repeated, attachments: intact },
        native: {
          text: repeated,
          files: [nativeFile(a, first), nativeFile(b, second)],
          agents: [{ name: expert, mention: mention(agent) }],
        },
        legacy: { text: repeated, attachments: intact },
      },
    },
    {
      method: "promptAsync",
      parts: [
        { type: "text", text: heading },
        { type: "text", text: "Ignored @ignored.txt", ignored: true },
        { type: "text", text: tail },
        { ...inlinePart, mime: "text/plain" },
        ...inputFiles,
      ],
      expected: {
        hook: {
          text: hookText,
          attachments: [
            inlinePart,
            legacyFile(a, kept),
            legacyFile(b, edited),
            legacyFile(ignored),
            legacyFile(b, remove),
          ],
        },
        native: {
          text: stored,
          files: [nativeInline, nativeFile(a, storedKept), nativeFile(b), nativeFile(ignored)],
          agents: [],
        },
        legacy: {
          text: restored,
          attachments: [inlinePart, legacyFile(a, kept), legacyFile(b), legacyFile(ignored)],
        },
      },
    },
    {
      method: "promptAsync",
      parts: [
        { type: "text", text: ambiguousHeading },
        { type: "text", text: ambiguousTail },
        { ...legacyFile(a, ambiguous), mime: "text/plain" },
      ],
      expected: {
        hook: { text: ambiguousText, attachments: [legacyFile(a)] },
        native: { text: ambiguousText, files: [nativeFile(a)], agents: [] },
        legacy: { text: ambiguousText, attachments: [legacyFile(a)] },
      },
    },
  ];
}

export const commandConfig = {
  "bridge-mention": { template: "Review: $ARGUMENTS" },
  "bridge-mention-twice": { template: "Compare $ARGUMENTS against $ARGUMENTS" },
} as const;

export function commandCases(directory: string): readonly {
  readonly name: keyof typeof commandConfig;
  readonly input: {
    readonly text: string;
    readonly files: readonly (NativeFile & { readonly uri: string })[];
    readonly agents: readonly { readonly name: string; readonly mention: Mention }[];
  };
  readonly expected: MentionOutcome;
}[] {
  const a = file(directory, "a");
  const text = `${token} with ${agentToken} and @drop and @inline`;
  const argumentFile = range(token, 0);
  const argumentAgent = range(agentToken, `${token} with `.length);
  const inlineAt = `${token} with ${agentToken} and @drop and `.length;
  const input = {
    text,
    files: [
      {
        ...nativeFile(a),
        uri: a.url,
        description: "native file description",
        mention: mention(argumentFile),
      },
      {
        ...nativeInline,
        uri: inline,
        description: "native inline description",
        mention: mention(range("@inline", inlineAt)),
      },
    ],
    agents: [{ name: expert, mention: mention(argumentAgent) }],
  };
  const prefix = "Review: ";
  const shiftedFile = range(token, prefix.length);
  const shiftedAgent = range(agentToken, `${prefix}${token} with `.length);
  const shiftedInline = range("@inline", prefix.length + inlineAt);
  const once = `${prefix}${text} [command hook]`;
  const twice = `Compare ${text} against ${text}`;
  const retained = [legacyFile(a, shiftedFile), inlinePart, legacyAgent(shiftedAgent)];
  const ambiguous = [legacyFile(a), inlinePart, legacyAgent()];
  return [
    {
      name: "bridge-mention",
      input: {
        ...input,
        files: [
          {
            ...nativeInline,
            uri: inline,
            description: "discarded inline description",
            mention: mention(range("@drop", `${token} with ${agentToken} and `.length)),
          },
          ...input.files,
        ],
      },
      expected: {
        hook: { text: once, attachments: [inlinePart, ...retained] },
        native: {
          text: once,
          files: [
            { ...nativeFile(a, shiftedFile), description: "native file description" },
            {
              ...nativeInline,
              description: "native inline description",
              mention: mention(shiftedInline),
            },
          ],
          agents: [{ name: expert, mention: mention(shiftedAgent) }],
        },
        legacy: { text: once, attachments: retained },
      },
    },
    {
      name: "bridge-mention-twice",
      input,
      expected: {
        hook: { text: twice, attachments: ambiguous },
        native: {
          text: twice,
          files: [
            { ...nativeFile(a), description: "native file description" },
            { ...nativeInline, description: "native inline description" },
          ],
          agents: [{ name: expert }],
        },
        legacy: { text: twice, attachments: ambiguous },
      },
    },
  ];
}
