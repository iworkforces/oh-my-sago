import type { Plugin } from "@opencode/plugin";
import type { SessionPrompt } from "@opencode/plugin/promise/session";
import type { PromptMention } from "@opencode/schema/prompt";
import type { Hooks } from "@opencode-ai/plugin";
import type { Part, UserMessage } from "@opencode-ai/sdk";
import { CompatibilityError, metadata } from "../domains/value.js";
import {
  clientMetadata,
  type ClientSessionState,
  promptOverrides,
  storedOverrides,
} from "../client/state.js";
import { BridgeError, assertNever } from "../client/errors.js";
import { AgentMode, MessageRole, PartKind, RecordType } from "../enums.js";
import { LegacyHook } from "../hooks.js";
import {
  checkedMention,
  joinedPromptText,
  legacyMention,
  nativeAgentMention,
  withMention,
} from "../prompt-mentions.js";
import { applySwitch, resolveSwitch } from "./model.js";
import { encodePromptText, promptTextMetadata, readPromptText } from "../prompt-text.js";
import {
  promptFilesMetadata,
  readDraftFileProvenance,
  type FileProvenance,
} from "../prompt-files.js";
import { acceptPromptFile, projectPromptFiles } from "./prompt-hook-files.js";

type Selection = {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string | undefined;
};

/**
 * The model, with its variant, the host runs a turn on when the session names none: the agent's
 * own if it is available, else the one its latest assistant reply ran. A reply variant equal to
 * the override stored on the user record before it was that turn's alone and is not inherited.
 */
async function hostModel(
  context: Plugin.Context,
  sessionID: string,
  agentModel: Selection | undefined,
): Promise<Selection | undefined> {
  const location = { directory: context.location.directory };
  const models = (await context.model.list({ location })).data;
  const isAvailable = (model: Selection) =>
    models.some((entry) => entry.providerID === model.providerID && entry.id === model.id);
  if (agentModel !== undefined && isAvailable(agentModel)) return agentModel;
  const records = await context.session.context({ sessionID });
  const reply = records.findLast((record) => record.type === RecordType.Assistant);
  if (reply === undefined || !isAvailable(reply.model)) return undefined;
  const asked = records
    .slice(0, records.lastIndexOf(reply))
    .findLast((record) => record.type === RecordType.User);
  const override = storedOverrides(sessionID, asked?.metadata)?.variant;
  const { providerID, id, variant } = reply.model;
  return { providerID, id, variant: variant === override ? undefined : variant };
}

export async function transformPrompt(
  context: Plugin.Context,
  event: SessionPrompt,
  hooks: Hooks,
  state: ClientSessionState,
): Promise<readonly (FileProvenance | undefined)[]> {
  const chatMessageKey = LegacyHook.ChatMessage;
  if (hooks[chatMessageKey] === undefined)
    return readDraftFileProvenance(event.metadata?.[promptFilesMetadata], event.prompt.files ?? []);
  const session = await context.session.get({ sessionID: event.sessionID });
  const location = { directory: context.location.directory };
  // Without a session agent, the host runs the turn as its default agent, the first selectable one
  // it lists. Without a session model, it runs on that agent's model if available, else on the
  // model of the session's latest reply if still available, else the default.
  const listed =
    session.agent === undefined || session.model === undefined
      ? (await context.agent.list({ location })).data
      : [];
  const runsAs =
    session.agent === undefined
      ? listed.find((entry) => entry.mode !== AgentMode.Subagent && !entry.hidden)
      : listed.find((entry) => entry.id === session.agent);
  const agentID = session.agent ?? runsAs?.id ?? "";
  const agentModel = session.model === undefined ? runsAs?.model : undefined;
  const inherited = session.model ?? (await hostModel(context, event.sessionID, agentModel));
  const selected = inherited ?? (await context.model.default({ location })).data;
  if (selected === null)
    throw new BridgeError(404, "No default model is available for this session");
  const model = { providerID: selected.providerID, modelID: selected.id };
  const identity = { sessionID: event.sessionID, messageID: event.messageID };
  const stored = promptOverrides.parse(event.metadata?.[clientMetadata] ?? {});
  // OmO's fallback compares each prompt with the model it last named, variant included. While the
  // session runs that model, the hooks see it as OmO named it. The variant the session kept would
  // pass for the user's choice of another model, and OmO would start its list of fallback models
  // over, on the one that just failed.
  const hidden =
    stored.variant === undefined &&
    session.model?.variant !== undefined &&
    state.leftVariant(event.sessionID, session.model);
  const variant = hidden ? undefined : (stored.variant ?? inherited?.variant);
  const message: UserMessage & { variant?: unknown } = {
    id: event.messageID,
    sessionID: event.sessionID,
    role: MessageRole.User,
    time: { created: Date.now() },
    agent: agentID,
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
  const originalFiles = projectPromptFiles(event, textParts);
  for (const { projected } of originalFiles.values()) parts.push(projected);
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
  const provenance = [];
  const agents = [];
  for (const part of output.parts) {
    switch (part.type) {
      case PartKind.Text:
        break;
      case PartKind.File: {
        const attachment = acceptPromptFile(part, originalFiles, restoreMention);
        files.push(attachment.file);
        provenance.push(attachment.provenance);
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
    agent: updated.agent !== "" && updated.agent !== agentID ? updated.agent : undefined,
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
  // An unchanged inherited variant is not a per-turn override. Neither is one a hook filled in for
  // the kept one it wasn't shown, as OmO's think mode does.
  const override =
    chosen === variant || (hidden && switching.model === undefined) ? stored.variant : chosen;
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
  return provenance;
}
