import assert from "node:assert/strict";
import { join } from "node:path";
import type { Hooks } from "@opencode-ai/plugin";
import { Skill } from "@opencode/schema/skill";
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
import {
  countHookRun,
  flowCommandCases,
  flowCommandConfig,
  flowHook,
} from "./mention-command-flow.js";
import { goalCommandCases, goalCommandConfig, goalHook } from "./mention-command-goal.js";

export const commandConfig = {
  "bridge-mention": { template: "Review: $ARGUMENTS" },
  "bridge-mention-twice": { template: "Compare $ARGUMENTS against $ARGUMENTS" },
  "bridge-mention-trim": { template: " \n$ARGUMENTS \t" },
  "bridge-mention-append": { template: "  Inspect these changes" },
  "bridge-mention-edit": { template: "$ARGUMENTS" },
  "bridge-mention-truncate": { template: "$ARGUMENTS" },
  "bridge-reject-subtask": { template: "$ARGUMENTS", subtask: true },
  "bridge-reject-shell": { template: "!`echo fixture`" },
  "bridge-reject-file": { template: "@{fixture.txt}" },
  ...flowCommandConfig,
  ...goalCommandConfig,
} as const;

const mentionSkill = "mention-fixture-skill";

export function mentionSkillInfo(directory: string): Skill.Info {
  return Skill.Info.make({
    id: Skill.ID.make(mentionSkill),
    name: Skill.Name.make(mentionSkill),
    path: Skill.Info.fields.path.make(join(directory, "SKILL.md")),
    content: "Fixture skill.",
  });
}

export const commandBefore: NonNullable<Hooks["command.execute.before"]> = async (
  input,
  output,
) => {
  countHookRun(input);
  const [text] = output.parts;
  assert.ok(output.parts.length === 1 && text?.type === "text");
  if (input.command === "bridge-mention") text.text += " [command hook]";
  if (input.command === "bridge-mention-edit") text.text = text.text.replace(/ tail$/, " edit");
  if (input.command === "bridge-mention-truncate") text.text = text.text.replace(/ tail$/, "");
  flowHook(input, output);
  goalHook(input, output);
};

export const commandTextCases = {
  positional: { template: "Compare $1 against $2", text: 'main "release candidate" urgent' },
  missing: { template: "First: $1, missing: <$3>", text: "'main branch'" },
  zero: { template: "Keep $0", text: "context" },
  raw: { template: " \tRaw <$ARGUMENTS> \n", text: "  'one two'   $1  " },
  append: { template: "Review changes", text: "only the API" },
  whitespace: { template: " \nNo extra context \t", text: "  \t" },
  image: { template: "Attachment: $1; instruction: $2", text: "[Image  3] check   details" },
} as const;

export function commandTextConfig(
  prefix: "native" | "bridge",
): Record<string, { readonly template: string }> {
  return Object.fromEntries(
    Object.entries(commandTextCases).map(([name, { template }]) => [
      `${prefix}-text-${name}`,
      { template },
    ]),
  );
}

export function commandCases(directory: string): readonly {
  readonly name: keyof typeof commandConfig;
  readonly input: {
    readonly text: string;
    readonly files: readonly (NativeFile & { readonly uri: string })[];
    readonly agents: readonly { readonly name: string; readonly mention: Mention }[];
    readonly skills?: readonly { readonly id: string; readonly mention: Mention }[];
  };
  readonly expected: MentionOutcome;
  readonly skills?: readonly { readonly id: string; readonly mention?: Mention }[];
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
  const skillToken = `@${mentionSkill}`;
  const beforeAgent = `${token} with `;
  const beforeSkill = `${beforeAgent}${agentToken} and `;
  const mentions = `${beforeSkill}${skillToken}`;
  const raw = `${mentions} tail`;
  const skill = (at: number) => ({ id: mentionSkill, mention: mention(range(skillToken, at)) });
  const paddedInput = {
    text: `  ${raw}  `,
    files: [{ ...nativeFile(a, range(token, 2)), uri: a.url }],
    agents: [{ name: expert, mention: mention(range(agentToken, 2 + beforeAgent.length)) }],
    skills: [skill(2 + beforeSkill.length)],
  };
  const appendPrefix = "Inspect these changes\n\n  ";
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
    ...(
      [
        { name: "bridge-mention-trim", text: raw, offset: 0 },
        { name: "bridge-mention-append", text: appendPrefix + raw, offset: appendPrefix.length },
        { name: "bridge-mention-edit", text: `${mentions} edit` },
        { name: "bridge-mention-truncate", text: mentions },
      ] as const
    ).map(({ name, text: output, ...options }) => {
      const offset = "offset" in options ? options.offset : undefined;
      const fileRange = offset === undefined ? undefined : range(token, offset);
      const agentRange =
        offset === undefined ? undefined : range(agentToken, offset + beforeAgent.length);
      const attachments = [legacyFile(a, fileRange), legacyAgent(agentRange)];
      return {
        name,
        input: paddedInput,
        expected: {
          hook: { text: output, attachments },
          native: {
            text: output,
            files: [nativeFile(a, fileRange)],
            agents: [{ name: expert, ...(agentRange && { mention: mention(agentRange) }) }],
          },
          legacy: { text: output, attachments },
        },
        skills: [offset === undefined ? { id: mentionSkill } : skill(offset + beforeSkill.length)],
      };
    }),
    ...flowCommandCases(),
    ...goalCommandCases(directory),
  ];
}
