import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentPart,
  FilePart,
  FilePartInput,
  SessionPromptData,
  TextPartInput,
} from "@opencode-ai/sdk";

const name = "same.txt";
export const token = `@${name}`;
export const expert = "mention-expert";
export const agentToken = `@${expert}`;
export const marker = "<!-- OMO_INTERNAL_NOREPLY -->";
export const inline = "data:text/plain;base64,aW5saW5lIGNvbnRlbnRz";
export const inlinePart = { type: "file", filename: "inline.txt", url: inline } as const;
export const nativeInline = { name: "inline.txt", source: { type: "inline" } } as const;

export function testFiles(directory: string): readonly ReturnType<typeof file>[] {
  return [file(directory, "a"), file(directory, "b"), file(directory, "ignored")];
}

export function file(directory: string, folder: string): File {
  const path = join(directory, folder, name);
  return { path, url: pathToFileURL(path).href, contents: `${folder} file contents` };
}

export function range(value: string, start: number): Range {
  return { value, start, end: start + value.length };
}

type Range = { readonly value: string; readonly start: number; readonly end: number };
export type Mention = { readonly text: string; readonly start: number; readonly end: number };
type File = { readonly path: string; readonly url: string; readonly contents: string };
export type LegacyAttachment =
  | (Pick<FilePart, "type" | "filename" | "source"> &
      Partial<Pick<FilePart, "id" | "mime" | "url">>)
  | Pick<AgentPart, "type" | "name" | "source">;

export type NativeFile = {
  readonly name: string;
  readonly source: { readonly type: "uri"; readonly uri: string } | { readonly type: "inline" };
  readonly mention?: Mention;
  readonly description?: string;
  readonly mime?: string;
  readonly data?: string;
};

export type MentionOutcome = {
  readonly provenance?: true;
  readonly hook: LegacyPrompt;
  readonly native: {
    readonly sidecar?: false;
    readonly text: string;
    readonly files: readonly NativeFile[];
    readonly agents: readonly { readonly name: string; readonly mention?: Mention }[];
  };
  readonly legacy: LegacyPrompt;
};

type LegacyPrompt = {
  readonly text: string;
  readonly parts?: readonly TextPartInput[];
  readonly attachments: readonly LegacyAttachment[];
};

export function mention(selection: Range): Mention {
  return { text: selection.value, start: selection.start, end: selection.end };
}

export function legacyFile(
  attachment: File,
  selection?: Range,
): Pick<FilePart, "type" | "filename" | "url" | "source"> {
  return {
    type: "file",
    filename: name,
    url: attachment.url,
    ...(selection === undefined
      ? {}
      : { source: { type: "file" as const, path: attachment.path, text: selection } }),
  } as const;
}

export function nativeFile(attachment: File, selection?: Range): NativeFile {
  return {
    name,
    source: { type: "uri", uri: attachment.url },
    ...(selection === undefined ? {} : { mention: mention(selection) }),
  } as const;
}

export function legacyAgent(source?: Range): Pick<AgentPart, "type" | "name" | "source"> {
  return { type: "agent", name: expert, ...(source === undefined ? {} : { source }) } as const;
}

export type SdkCase = {
  readonly method: "prompt" | "promptAsync";
  readonly messageID?: string;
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
