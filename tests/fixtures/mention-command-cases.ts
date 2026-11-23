import {
  agentToken,
  expert,
  file,
  inline,
  inlinePart,
  legacyAgent,
  legacyFile,
  mention,
  type Mention,
  type MentionOutcome,
  nativeFile,
  nativeInline,
  type NativeFile,
  range,
  token,
} from "./mention-cases.js";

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
          sidecar: false,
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
          sidecar: false,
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
