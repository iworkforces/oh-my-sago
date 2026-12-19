import type { Part, TextPartInput } from "@opencode-ai/sdk";
import { NativeAgentName, PartKind } from "../../src/enums.js";
import {
  agentToken,
  expert,
  file,
  inline,
  inlinePart,
  type LegacyAttachment,
  legacyAgent,
  legacyFile,
  mention,
  type MentionOutcome,
  nativeFile,
  nativeInline,
  range,
  token,
} from "./mention-cases.js";
import {
  addedPart,
  alternate,
  type CommandCase,
  type CommandInput,
  type CommandOutput,
  plain,
} from "./mention-command-flow.js";

/** The part OmO adds to the output of its `goal` command, and consumes in `chat.message`. */
export const goalMarker = "<omo-native-goal-command>";
const note = "Reminder: keep going";

/** OmO consumes the marker only from a synthetic part whose text is exactly the marker. */
export function consumeGoalMarker(parts: Part[]): void {
  const at = parts.findIndex(
    (part) => part.type === PartKind.Text && part.text === goalMarker && part.synthetic === true,
  );
  if (at !== -1) parts.splice(at, 1);
}

export const goalCommandConfig = {
  "bridge-goal": { template: "Goal: $ARGUMENTS" },
  "bridge-goal-quoted": { template: "$ARGUMENTS" },
  "bridge-goal-lookalike": { template: "Goal: $ARGUMENTS" },
  "bridge-goal-mention": { template: "Goal: $ARGUMENTS" },
  "bridge-synthetic-note": { template: "Note: $ARGUMENTS" },
  "bridge-annotation-invalid": {
    template: "$ARGUMENTS",
    agent: NativeAgentName.Plan,
    model: alternate,
  },
} as const;

/** A part whose annotations are not JSON is refused after the hook ran and before any switch. */
export const goalRejectedCommands = [["bridge-annotation-invalid", /text annotations/, 1]] as const;

export function goalHook(input: CommandInput, output: CommandOutput): void {
  const [initial] = output.parts;
  if (initial?.type !== PartKind.Text) return;
  switch (input.command) {
    case "bridge-goal":
    case "bridge-goal-quoted":
    case "bridge-goal-mention":
      output.parts.push(addedPart(initial, goalMarker, true));
      break;
    case "bridge-goal-lookalike":
      output.parts.push(addedPart(initial, goalMarker));
      break;
    case "bridge-synthetic-note":
      output.parts.push(addedPart(initial, note, true));
      break;
    case "bridge-annotation-invalid":
      output.parts.push({
        ...addedPart(initial, "Reminder"),
        metadata: { invalid: () => undefined },
      });
      break;
  }
}

function textPart(text: string, synthetic?: true): TextPartInput {
  return { type: PartKind.Text, text, ...(synthetic === undefined ? {} : { synthetic }) };
}

/** The hook gets the visible part and OmO's marker as two parts; the stored turn has no marker. */
function consumed(
  visible: string,
  attachments: readonly LegacyAttachment[],
  native: Omit<MentionOutcome["native"], "text"> = { files: [], agents: [] },
): MentionOutcome {
  return {
    hook: {
      text: `${visible}\n${goalMarker}`,
      parts: [textPart(visible), textPart(goalMarker, true)],
      attachments,
    },
    native: { ...native, text: visible },
    legacy: { text: visible, parts: [textPart(visible)], attachments },
  };
}

function goalMention(directory: string): CommandCase<"bridge-goal-mention"> {
  const a = file(directory, "a");
  const prefix = "Goal: ";
  const beforeAgent = `${token} with `;
  const text = `${beforeAgent}${agentToken} and @drop and @inline`;
  const inlineAt = `${beforeAgent}${agentToken} and @drop and `.length;
  const shiftedFile = range(token, prefix.length);
  const shiftedAgent = range(agentToken, prefix.length + beforeAgent.length);
  const shiftedInline = range("@inline", prefix.length + inlineAt);
  return {
    name: "bridge-goal-mention",
    input: {
      text,
      files: [
        {
          ...nativeFile(a),
          uri: a.url,
          description: "native file description",
          mention: mention(range(token, 0)),
        },
        {
          ...nativeInline,
          uri: inline,
          description: "native inline description",
          mention: mention(range("@inline", inlineAt)),
        },
      ],
      agents: [{ name: expert, mention: mention(range(agentToken, beforeAgent.length)) }],
    },
    expected: consumed(
      prefix + text,
      [legacyFile(a, shiftedFile), inlinePart, legacyAgent(shiftedAgent)],
      {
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
    ),
  };
}

export function goalCommandCases(
  directory: string,
): readonly CommandCase<keyof typeof goalCommandConfig>[] {
  const input = { text: "ship it", files: [], agents: [] };
  return [
    { name: "bridge-goal", input, expected: consumed("Goal: ship it", []) },
    {
      name: "bridge-goal-quoted",
      input: { ...input, text: goalMarker },
      expected: consumed(goalMarker, []),
    },
    {
      // The model's texts are one set across cases, so this turn must not repeat a consumed text.
      name: "bridge-goal-lookalike",
      input: { ...input, text: "keep it" },
      expected: plain(`Goal: keep it\n${goalMarker}`),
    },
    {
      name: "bridge-synthetic-note",
      input,
      expected: {
        hook: {
          text: `Note: ship it\n${note}`,
          parts: [textPart("Note: ship it"), textPart(note, true)],
          attachments: [],
        },
        native: { text: `Note: ship it\n${note}`, files: [], agents: [] },
        legacy: {
          text: `Note: ship it\n${note}`,
          parts: [textPart("Note: ship it"), textPart(note, true)],
          attachments: [],
        },
      },
    },
    goalMention(directory),
  ];
}

/** What the hook saw of each turn that lost a part afterwards: the model must never be sent it. */
export function consumedTexts(directory: string): string[] {
  return goalCommandCases(directory).flatMap(({ expected: { hook, native } }) =>
    hook.text === native.text ? [] : [hook.text],
  );
}
