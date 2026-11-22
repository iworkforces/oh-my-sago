import type { Plugin } from "@opencode/plugin";
import { PartKind } from "../enums.js";
import { joinedPromptText, nativeAgentMention, nativeFileMention } from "../prompt-mentions.js";
import { assertNever } from "./errors.js";
import type { PromptPart } from "./requests.js";

type NativePrompt = Parameters<Plugin.Context["session"]["prompt"]>[0];
type NativeParts = {
  readonly text: string;
  readonly files: NonNullable<NativePrompt["files"]>;
  readonly agents: NonNullable<NativePrompt["agents"]>;
};

export function promptParts(parts: readonly PromptPart[]): NativeParts {
  const joined = joinedPromptText(parts.filter((part) => part.type === PartKind.Text));

  const files = [];
  const agents = [];
  for (const part of parts) {
    switch (part.type) {
      case PartKind.Text:
        break;
      case PartKind.File: {
        const mention = joined.resolve(nativeFileMention(part.source, part.url));
        files.push({
          uri: part.url,
          ...(part.filename === undefined ? {} : { name: part.filename }),
          ...(mention === undefined ? {} : { mention }),
        });
        break;
      }
      case PartKind.Agent: {
        const mention = joined.resolve(nativeAgentMention(part.source));
        agents.push({ name: part.name, ...(mention === undefined ? {} : { mention }) });
        break;
      }
      default:
        assertNever(part);
    }
  }
  return { text: joined.text, files, agents };
}
