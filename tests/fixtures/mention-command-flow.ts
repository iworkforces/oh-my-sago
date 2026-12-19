import assert from "node:assert/strict";
import type { Hooks } from "@opencode-ai/plugin";
import type { Plugin } from "@opencode/plugin";
import type { CommandDefinition } from "@opencode/plugin/promise/command";
import { NativeAgentName, PartKind } from "../../src/enums.js";
import { expert, type Mention, type MentionOutcome, type NativeFile } from "./mention-cases.js";
import { testModel } from "./scripted-provider.js";

export type CommandInput = Parameters<NonNullable<Hooks["command.execute.before"]>>[0];
export type CommandOutput = Parameters<NonNullable<Hooks["command.execute.before"]>>[1];
type Initial = Extract<CommandOutput["parts"][number], { type: typeof PartKind.Text }>;

export type CommandCase<Name extends string> = {
  readonly name: Name;
  readonly input: {
    readonly text: string;
    readonly files: readonly (NativeFile & { readonly uri: string })[];
    readonly agents: readonly { readonly name: string; readonly mention: Mention }[];
  };
  readonly expected: MentionOutcome;
};

/** A second model of the scripted provider, so a command that selects it has somewhere to go. */
export const alternateModel = "scripted-alt";
export const alternate = `${testModel.providerID}/${alternateModel}`;

export const flowCommandConfig = {
  "bridge-upstream": { template: "Compare with @{upstream}: $ARGUMENTS" },
  // A user's own command named like OmO's `git` is checked like any other.
  git: { template: "git rev-parse --abbrev-ref @{upstream} @{fixture.txt}" },
  "bridge-reject-upstream-file": { template: "Compare @{upstream} with @{fixture.txt}" },
  "bridge-reject-upstream-shell": { template: "Compare @{upstream} with !`echo fixture`" },
  "bridge-reject-upstream-subtask": { template: "Compare with @{upstream}", subtask: true },
  "bridge-reject-upstream-longer": { template: "Compare with @{upstream-extra}" },
  "bridge-reject-file-switch": {
    template: "@{fixture.txt}",
    agent: NativeAgentName.Plan,
    model: alternate,
  },
  "bridge-reject-subtask-switch": {
    template: "$ARGUMENTS",
    subtask: true,
    agent: NativeAgentName.Plan,
    model: alternate,
  },
  "bridge-implicit-subtask": { template: "$ARGUMENTS", agent: expert },
  "bridge-implicit-subtask-model": { template: "$ARGUMENTS", agent: expert, model: alternate },
  "bridge-unknown-agent": { template: "$ARGUMENTS", agent: "bridge-missing" },
  "bridge-inline-agent": { template: "Inline: $ARGUMENTS", agent: NativeAgentName.Plan },
  "bridge-subtask-false": { template: "Inline: $ARGUMENTS", agent: expert, subtask: false },
  "bridge-omo-block": { template: "Check: $ARGUMENTS" },
  "bridge-omo-block-edited": { template: "Check: $ARGUMENTS" },
  "bridge-omo-inplace": { template: "/bridge-omo-inplace $ARGUMENTS" },
  "bridge-omo-typed": { template: "Check: $ARGUMENTS" },
  "bridge-hook-extra": { template: "Check: $ARGUMENTS" },
  "bridge-hook-quote": { template: "Check: $ARGUMENTS" },
  "bridge-hook-repeat": { template: "Check: $ARGUMENTS" },
} as const;

/** Commands the bridge refuses, the error it gives, and how many times the hook ran before it. */
export const rejectedCommands = [
  ["bridge-reject-upstream-file", /shell or file expansion/, 0],
  ["bridge-reject-upstream-shell", /shell or file expansion/, 0],
  ["bridge-reject-upstream-subtask", /subtask/, 0],
  ["bridge-reject-upstream-longer", /shell or file expansion/, 0],
  ["git", /shell or file expansion/, 0],
  ["bridge-reject-file-switch", /shell or file expansion/, 0],
  ["bridge-reject-subtask-switch", /subtask/, 0],
  ["bridge-implicit-subtask", /subtask/, 0],
  ["bridge-implicit-subtask-model", /subtask/, 0],
  ["bridge-unknown-agent", /Unknown agent bridge-missing/, 0],
] as const;

/** Commands that switch the agent and still run inline, with the agent they leave the session on. */
export const inlineControls = [
  ["bridge-inline-agent", NativeAgentName.Plan],
  ["bridge-subtask-false", expert],
] as const;

const hookRuns = new Map<string, number>();

export function countHookRun(input: CommandInput): void {
  hookRuns.set(input.command, (hookRuns.get(input.command) ?? 0) + 1);
}

/** Commands the fixture plugin adds: `name:count` asserts the command hook ran `count` times for `name`. */
export function flowCommands(
  context: Plugin.Context,
  received: ReadonlySet<string>,
): CommandDefinition[] {
  return [
    {
      name: "fixture-hook-check",
      async execute({ prompt }) {
        const [name = "", count = ""] = prompt.text.split(":");
        assert.equal(hookRuns.get(name) ?? 0, Number(count), `${name}: command hook runs`);
      },
    },
    {
      name: "fixture-unsent-check",
      async execute({ prompt }) {
        assert.ok(!received.has(prompt.text), `the model was sent ${JSON.stringify(prompt.text)}`);
      },
    },
    {
      name: "fixture-command-wait",
      async execute({ sessionID }) {
        await context.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) });
      },
    },
  ];
}

/** What OmO's hook makes of a command: its own expansion inside the tags it recognizes. */
export function omoBlock(command: string, args: string): string {
  return `<auto-slash-command>\n# /${command} Command\n\n**User Arguments**: ${args}\n</auto-slash-command>`;
}

/** A part the way OmO adds one, with no ID of its own. */
export function addedPart(initial: Initial, text: string, synthetic?: true): Initial {
  return {
    id: "",
    sessionID: initial.sessionID,
    messageID: initial.messageID,
    type: PartKind.Text,
    text,
    ...(synthetic === undefined ? {} : { synthetic }),
  };
}

const identityFields = [
  "messageID",
  "messageId",
  "eventID",
  "eventId",
  "invocationID",
  "invocationId",
  "commandID",
  "commandId",
];
const dispatched = new Set<string>();

/**
 * OmO answers a dispatch once. It keys it by the first identity field the hook input carries, else
 * by command and arguments, which here never expires, so a repeat without an identity is skipped.
 */
function firstDispatch(input: CommandInput): boolean {
  const fields: Record<string, unknown> = { ...input };
  const identity = identityFields
    .map((field) => fields[field])
    .find((value) => typeof value === "string" && value !== "");
  const key =
    typeof identity === "string"
      ? `${input.sessionID}:event:${identity}`
      : `${input.sessionID}:fallback:${input.command}:${input.arguments}`;
  if (dispatched.has(key)) return false;
  dispatched.add(key);
  return true;
}

/** Hook edits that mimic OmO, which adds a part, and other hooks, which edit or append. */
export function flowHook(input: CommandInput, output: CommandOutput): void {
  const [initial] = output.parts;
  if (initial?.type !== PartKind.Text) return;
  switch (input.command) {
    case "bridge-omo-block":
      if (firstDispatch(input))
        output.parts.unshift(addedPart(initial, omoBlock(input.command, input.arguments)));
      break;
    case "bridge-omo-block-edited":
      output.parts.unshift(addedPart(initial, omoBlock(input.command, input.arguments)));
      initial.text += " [extra]";
      break;
    case "bridge-omo-inplace":
      initial.text = `<auto-slash-command>\n${initial.text}\n</auto-slash-command>`;
      break;
    case "bridge-hook-extra":
      output.parts.push(addedPart(initial, "Extra instruction"));
      break;
    case "bridge-hook-quote":
      output.parts.push(addedPart(initial, "Explain the <auto-slash-command> tag."));
      break;
    case "bridge-hook-repeat":
      output.parts.push(addedPart(initial, initial.text));
      break;
  }
}

/** An outcome with one text part and no attachments, as the command hook left it. */
export function plain(text: string): MentionOutcome {
  return {
    hook: { text, attachments: [] },
    native: { text, files: [], agents: [] },
    legacy: { text, attachments: [] },
  };
}

export function flowCommandCases(): readonly CommandCase<keyof typeof flowCommandConfig>[] {
  const input = { text: "ship it", files: [], agents: [] };
  const typedTags = "<auto-slash-command>mine</auto-slash-command>";
  return [
    {
      name: "bridge-upstream",
      input,
      expected: plain("Compare with @{upstream}: ship it"),
    },
    {
      name: "bridge-omo-block",
      input,
      expected: plain(omoBlock("bridge-omo-block", "ship it")),
    },
    {
      name: "bridge-omo-block-edited",
      input,
      expected: plain(`${omoBlock("bridge-omo-block-edited", "ship it")}\nCheck: ship it [extra]`),
    },
    {
      name: "bridge-omo-inplace",
      input,
      expected: plain("<auto-slash-command>\n/bridge-omo-inplace ship it\n</auto-slash-command>"),
    },
    {
      name: "bridge-omo-typed",
      input: { ...input, text: typedTags },
      expected: plain(`Check: ${typedTags}`),
    },
    {
      name: "bridge-hook-extra",
      input,
      expected: plain("Check: ship it\nExtra instruction"),
    },
    {
      name: "bridge-hook-quote",
      input,
      expected: plain("Check: ship it\nExplain the <auto-slash-command> tag."),
    },
    {
      name: "bridge-hook-repeat",
      input,
      expected: plain("Check: ship it\nCheck: ship it"),
    },
  ];
}
