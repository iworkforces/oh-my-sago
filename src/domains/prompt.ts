import type { CommandInvocation } from "@opencode/plugin/promise/command";
import type { Plugin } from "@opencode/plugin";
import type { PromptMention } from "@opencode/schema/prompt";
import {
  checkedMention,
  offsetMention,
  unchangedMention,
  withMention,
} from "../prompt-mentions.js";

type NativePrompt = Pick<
  Parameters<Plugin.Context["session"]["prompt"]>[0],
  "text" | "files" | "agents" | "skills"
>;

export function promptInput(
  prompt: CommandInvocation["prompt"],
  expanded: { readonly text: string; readonly argumentsAt: number | undefined },
  text: string,
): NativePrompt {
  const { argumentsAt } = expanded;
  const argumentsSpan =
    argumentsAt === undefined
      ? undefined
      : {
          text: prompt.text,
          start: argumentsAt,
          end: argumentsAt + prompt.text.length,
        };
  const verbatim = unchangedMention(argumentsSpan, expanded.text, text);
  const rebase = (candidate: PromptMention | undefined) => {
    const mention = checkedMention(candidate, prompt.text);
    return mention === undefined || verbatim === undefined
      ? undefined
      : offsetMention(mention, verbatim.start);
  };
  return {
    text,
    ...(prompt.files === undefined
      ? {}
      : {
          files: prompt.files.map(({ uri, source, name, description, mention }) =>
            withMention(
              {
                uri,
                ...(source === undefined ? {} : { source }),
                ...(name === undefined ? {} : { name }),
                ...(description === undefined ? {} : { description }),
                mention,
              },
              rebase(mention),
            ),
          ),
        }),
    ...(prompt.agents === undefined
      ? {}
      : {
          agents: prompt.agents.map((agent) => withMention(agent, rebase(agent.mention))),
        }),
    ...(prompt.skills === undefined
      ? {}
      : {
          skills: prompt.skills.map((skill) => withMention(skill, rebase(skill.mention))),
        }),
  };
}
