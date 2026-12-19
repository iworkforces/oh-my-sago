import type { TextPart } from "@opencode-ai/sdk";
import type { CommandInvocation } from "@opencode/plugin/promise/command";
import type { Plugin } from "@opencode/plugin";
import type { PromptMention } from "@opencode/schema/prompt";
import {
  checkedMention,
  joinedPromptText,
  offsetMention,
  unchangedMention,
  withMention,
} from "../prompt-mentions.js";
import type { ExpandedCommand } from "./command-expansion.js";

type NativePrompt = Pick<
  Parameters<Plugin.Context["session"]["prompt"]>[0],
  "text" | "files" | "agents" | "skills"
>;

export function promptInput(
  prompt: CommandInvocation["prompt"],
  expanded: ExpandedCommand,
  parts: readonly TextPart[],
): NativePrompt {
  const { text } = joinedPromptText(parts);
  const { argumentSpan } = expanded;
  const projected =
    argumentSpan === undefined
      ? undefined
      : offsetMention(
          {
            text: prompt.text.slice(argumentSpan.start, argumentSpan.end),
            start: argumentSpan.start,
            end: argumentSpan.end,
          },
          argumentSpan.offset,
        );
  const verbatim = unchangedMention(projected, expanded.text, text);
  const rebase = (candidate: PromptMention | undefined) => {
    const mention = checkedMention(candidate, prompt.text);
    return mention === undefined ||
      verbatim === undefined ||
      argumentSpan === undefined ||
      mention.start < argumentSpan.start ||
      mention.end > argumentSpan.end
      ? undefined
      : offsetMention(mention, argumentSpan.offset);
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
