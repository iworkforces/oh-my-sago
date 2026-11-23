import type { Plugin } from "@opencode/plugin";
import type { SessionPrompt } from "@opencode/plugin/promise/session";
import type { PromptMention } from "@opencode/schema/prompt";
import type { Hooks } from "@opencode-ai/plugin";
import type { Part, UserMessage } from "@opencode-ai/sdk";
import { CompatibilityError, metadata } from "../domains/value.js";
import { clientMetadata, promptOverrides } from "../client/state.js";
import { BridgeError, assertNever } from "../client/errors.js";
import { MessageRole, PartKind, PromptFileSourceKind } from "../enums.js";
import { LegacyHook } from "../hooks.js";
import {
  checkedMention,
  joinedPromptText,
  legacyFileSource,
  legacyMention,
  nativeAgentMention,
  nativeFileMention,
  withMention,
} from "../prompt-mentions.js";
import { applySwitch, resolveSwitch } from "./model.js";
import { encodePromptText, promptTextMetadata, readPromptText } from "../prompt-text.js";

export async function transformPrompt(
  context: Plugin.Context,
  event: SessionPrompt,
  hooks: Hooks,
): Promise<void> {
  const chatMessageKey = LegacyHook.ChatMessage;
  if (hooks[chatMessageKey] === undefined) return;
  const session = await context.session.get({ sessionID: event.sessionID });
  const selected =
    session.model ??
    (await context.model.default({ location: { directory: context.location.directory } })).data;
  if (selected === null)
    throw new BridgeError(404, "No default model is available for this session");
  const model = { providerID: selected.providerID, modelID: selected.id };
  const identity = { sessionID: event.sessionID, messageID: event.messageID };
  const stored = promptOverrides.parse(event.metadata?.[clientMetadata] ?? {});
  const variant = stored.variant ?? session.model?.variant;
  const message: UserMessage & { variant?: unknown } = {
    id: event.messageID,
    sessionID: event.sessionID,
    role: MessageRole.User,
    time: { created: Date.now() },
    agent: session.agent ?? "",
    model,
    ...(variant === undefined ? {} : { variant }),
  };
  const annotated = readPromptText(
    event.metadata?.[promptTextMetadata],
    event.prompt.text,
    identity,
  );
  const textParts = annotated ?? [
    { ...identity, type: PartKind.Text, id: `${event.messageID}:text`, text: event.prompt.text },
  ];
  const originalText = joinedPromptText(textParts.map((part) => ({ ...part })));
  const parts: Part[] = [...textParts];
  const originalFiles = new Map(
    (event.prompt.files ?? []).map((file, index) => {
      const mention = checkedMention(file.mention, originalText.text);
      const uri =
        file.source?.type === PromptFileSourceKind.Uri
          ? file.source.uri
          : file.source === undefined
            ? file.uri
            : undefined;
      const source = legacyFileSource(uri, mention);
      const id: string = `${event.messageID}:file:${index}`;
      return [id, { file, source, mention, uri }] as const;
    }),
  );
  for (const [id, { file, source }] of originalFiles) {
    parts.push({
      ...identity,
      id,
      type: PartKind.File,
      mime: "application/octet-stream",
      url: file.uri,
      ...(file.name === undefined ? {} : { filename: file.name }),
      ...(source === undefined ? {} : { source }),
    });
  }
  for (const [index, agent] of (event.prompt.agents ?? []).entries()) {
    const mention = checkedMention(agent.mention, originalText.text);
    parts.push({
      ...identity,
      id: `${event.messageID}:agent:${index}`,
      type: PartKind.Agent,
      name: agent.name,
      ...(mention === undefined ? {} : { source: legacyMention(mention) }),
    });
  }
  const output = { message, parts };
  await hooks[chatMessageKey](
    {
      sessionID: event.sessionID,
      agent: message.agent,
      model,
      messageID: event.messageID,
      ...(variant === undefined ? {} : { variant }),
    },
    output,
  );
  const accepted = output.parts.filter((part) => part.type === PartKind.Text);
  const joined = joinedPromptText(accepted);
  const fromOriginal = (mention: PromptMention | undefined) => {
    const source = originalText.source(mention);
    return source === undefined ? undefined : joined.fromPart(source.mention, source.part);
  };
  const restoreMention = (
    mention: PromptMention | undefined,
    original: PromptMention | undefined,
  ): PromptMention | undefined => {
    // Unchanged coordinates came from the projected input text part, not a newly added part.
    return mention !== undefined &&
      mention.start === original?.start &&
      mention.end === original.end &&
      mention.text === original.text
      ? fromOriginal(mention)
      : joined.resolve(mention);
  };
  const files = [];
  const agents = [];
  for (const part of output.parts) {
    switch (part.type) {
      case PartKind.Text:
        break;
      case PartKind.File: {
        const candidate = originalFiles.get(part.id);
        const original = candidate?.file.uri === part.url ? candidate : undefined;
        const mention = restoreMention(
          part.source === undefined
            ? original?.source === undefined
              ? original?.mention
              : undefined
            : nativeFileMention(part.source, original === undefined ? part.url : original.uri),
          original?.mention,
        );
        const { name: _name, ...rest } = original?.file ?? {};
        files.push(
          withMention(
            {
              ...rest,
              uri: part.url,
              ...(part.filename === undefined ? {} : { name: part.filename }),
            },
            mention,
          ),
        );
        break;
      }
      case PartKind.Agent: {
        const original = event.prompt.agents?.find(
          (agent, index) =>
            part.id === `${event.messageID}:agent:${index}` && part.name === agent.name,
        );
        const mention = restoreMention(
          nativeAgentMention(part.source),
          checkedMention(original?.mention, event.prompt.text),
        );
        agents.push(withMention({ ...original, name: part.name }, mention));
        break;
      }
      case PartKind.Compaction:
      case PartKind.Patch:
      case PartKind.Reasoning:
      case PartKind.Retry:
      case PartKind.Snapshot:
      case PartKind.StepFinish:
      case PartKind.StepStart:
      case PartKind.Subtask:
      case PartKind.Tool:
        throw new CompatibilityError(`chat.message part ${part.type}`);
      default:
        assertNever(part);
    }
  }
  const annotations =
    annotated !== undefined ||
    accepted.some(
      (part) =>
        part.metadata !== undefined ||
        part.time !== undefined ||
        part.synthetic !== undefined ||
        part.ignored !== undefined,
    )
      ? metadata(encodePromptText(accepted, joined.text, event.messageID))
      : undefined;
  const updated = output.message;
  const switching = await resolveSwitch(context, event.sessionID, {
    agent: updated.agent !== "" && updated.agent !== session.agent ? updated.agent : undefined,
    model:
      updated.model.providerID !== selected.providerID || updated.model.modelID !== selected.id
        ? { providerID: updated.model.providerID, id: updated.model.modelID }
        : undefined,
  });
  await applySwitch(context, event.sessionID, switching);
  event.prompt.text = joined.text;
  event.prompt.files = files;
  event.prompt.agents = agents;
  if (event.prompt.skills !== undefined)
    event.prompt.skills = event.prompt.skills.map((skill) =>
      withMention(skill, fromOriginal(skill.mention)),
    );
  if (annotations !== undefined)
    event.metadata = { ...event.metadata, [promptTextMetadata]: annotations };
  const chosen = typeof updated.variant === "string" ? updated.variant : undefined;
  // An unchanged inherited variant is not a per-turn override.
  const override = chosen === variant ? stored.variant : chosen;
  if (updated.system !== undefined || updated.tools !== undefined || override !== stored.variant) {
    const { variant: _variant, ...overrides } = stored;
    event.metadata = {
      ...event.metadata,
      [clientMetadata]: {
        ...overrides,
        ...(updated.system === undefined ? {} : { system: updated.system }),
        ...(updated.tools === undefined ? {} : { tools: updated.tools }),
        ...(override === undefined ? {} : { variant: override }),
      },
    };
  }
}
