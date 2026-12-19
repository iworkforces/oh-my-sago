import assert from "node:assert/strict";
import type { Hooks } from "@opencode-ai/plugin";
import type { CommandDefinition } from "@opencode/plugin/promise/command";
import { NativeAgentName } from "../../src/enums.js";
import { expert } from "./mention-cases.js";
import { testModel } from "./scripted-provider.js";

export type CommandInput = Parameters<NonNullable<Hooks["command.execute.before"]>>[0];

/** A second model of the scripted provider, so a command that selects it has somewhere to go. */
export const alternateModel = "scripted-alt";
export const alternate = `${testModel.providerID}/${alternateModel}`;

export const flowCommandConfig = {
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
export function flowCommands(): CommandDefinition[] {
  return [
    {
      name: "fixture-hook-check",
      async execute({ prompt }) {
        const [name = "", count = ""] = prompt.text.split(":");
        assert.equal(hookRuns.get(name) ?? 0, Number(count), `${name}: command hook runs`);
      },
    },
  ];
}
