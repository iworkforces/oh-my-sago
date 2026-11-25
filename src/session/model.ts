import type { Plugin } from "@opencode/plugin";
import type { SessionRequest } from "@opencode/plugin/promise/session";
import type { Model, UserMessage } from "@opencode-ai/sdk";
import type { Hooks, ProviderContext } from "@opencode-ai/plugin";
import { BridgeError } from "../client/errors.js";
import { latestUserInfo } from "../client/messages.js";
import { errorMessage, metadata } from "../domains/value.js";
import { ErrorName, MessageRole, ModelCapabilityFormat } from "../enums.js";
import type { LegacyHook } from "../hooks.js";

type ModelSelection = { readonly providerID: string; readonly id: string };
type Options = { readonly signal: AbortSignal };

/** An agent and model a prompt path asks to switch to; an explicit variant must be offered. */
export interface SessionSwitch {
  readonly agent?: string | undefined;
  readonly model?: (ModelSelection & { readonly variant?: string | undefined }) | undefined;
}

/** The exact switches a validated `SessionSwitch` makes. */
export interface ResolvedSwitch {
  readonly agent?: string;
  readonly model?: ModelSelection & { readonly variant?: string };
}

export async function offersVariant(
  context: Plugin.Context,
  model: ModelSelection,
  variant: string,
  options?: Options,
): Promise<boolean> {
  const models = await context.model.list(
    { location: { directory: context.location.directory } },
    options,
  );
  return models.data.some(
    (entry) =>
      entry.providerID === model.providerID &&
      entry.id === model.id &&
      entry.variants.some((offered) => offered.id === variant),
  );
}

/**
 * Checks every input of a switch before anything changes, since native switches accept unknown
 * agents and models: the agent exists, the model is listed, and an explicit variant is one it
 * offers. Without an explicit variant, the session's current one is kept when the model offers it.
 */
export async function resolveSwitch(
  context: Plugin.Context,
  sessionID: string,
  request: SessionSwitch,
  options?: Options,
): Promise<ResolvedSwitch> {
  const location = { directory: context.location.directory };
  const { agent, model } = request;
  if (
    agent !== undefined &&
    !(await context.agent.list({ location }, options)).data.some((entry) => entry.id === agent)
  )
    throw new BridgeError(404, `Unknown agent ${agent}`);
  if (model === undefined) return agent === undefined ? {} : { agent };
  const [session, models] = await Promise.all([
    context.session.get({ sessionID }, options),
    context.model.list({ location }, options),
  ]);
  const listed = models.data.find(
    (entry) => entry.providerID === model.providerID && entry.id === model.id,
  );
  if (listed === undefined)
    throw new BridgeError(404, `Unknown model ${model.providerID}/${model.id}`);
  const offered = (variant: string): boolean =>
    listed.variants.some((entry) => entry.id === variant);
  if (model.variant !== undefined && !offered(model.variant))
    throw new BridgeError(
      400,
      `Model ${model.providerID}/${model.id} does not offer variant ${model.variant}`,
    );
  const variant = model.variant ?? session.model?.variant;
  return {
    ...(agent === undefined ? {} : { agent }),
    model: {
      providerID: model.providerID,
      id: model.id,
      ...(variant !== undefined && offered(variant) ? { variant } : {}),
    },
  };
}

export async function applySwitch(
  context: Plugin.Context,
  sessionID: string,
  resolved: ResolvedSwitch,
  options?: Options,
): Promise<void> {
  if (resolved.agent !== undefined) {
    options?.signal.throwIfAborted();
    await context.session.switchAgent({ sessionID, agent: resolved.agent }, options);
  }
  if (resolved.model === undefined) return;
  options?.signal.throwIfAborted();
  try {
    await context.session.switchModel({ sessionID, model: resolved.model }, options);
  } catch (cause) {
    if (
      resolved.agent === undefined ||
      (cause instanceof Error && cause.name === ErrorName.SessionNotFound)
    )
      throw cause;
    // The host has separate writes. Rolling the agent back could undo a concurrent switch.
    throw new Error(
      `Session ${sessionID} switched to agent ${resolved.agent}, but the switch to model ${resolved.model.providerID}/${resolved.model.id} was not confirmed: ${errorMessage(cause)}`,
      { cause },
    );
  }
}

export async function requestModel(
  context: Plugin.Context,
  selection: ModelSelection,
): Promise<{ model: Model; provider: ProviderContext }> {
  const location = { directory: context.location.directory };
  const [models, providers] = await Promise.all([
    context.model.list({ location }),
    context.provider.list({ location }),
  ]);
  const selected = models.data.find(
    (model) => model.id === selection.id && model.providerID === selection.providerID,
  );
  const owner = providers.data.find((provider) => provider.id === selection.providerID);
  if (selected === undefined || owner === undefined)
    throw new BridgeError(404, `Unknown model ${selection.providerID}/${selection.id}`);
  const cost = selected.cost.find((tier) => tier.tier === undefined);
  const options = metadata({
    ...owner.settings,
    ...owner.body,
    ...selected.settings,
    ...selected.body,
  });
  const baseURL = options["baseURL"];
  const model: Model = {
    id: selected.id,
    providerID: selected.providerID,
    name: selected.name,
    api: {
      id: selected.modelID,
      npm: selected.package ?? owner.package,
      url: typeof baseURL === "string" ? baseURL : "",
    },
    capabilities: {
      temperature: selected.capabilities.temperature === true,
      reasoning: selected.variants.length > 0,
      attachment: selected.capabilities.input.some(
        (format) => format !== ModelCapabilityFormat.Text,
      ),
      toolcall: selected.capabilities.tools,
      input: {
        text: selected.capabilities.input.includes(ModelCapabilityFormat.Text),
        audio: selected.capabilities.input.includes(ModelCapabilityFormat.Audio),
        image: selected.capabilities.input.includes(ModelCapabilityFormat.Image),
        video: selected.capabilities.input.includes(ModelCapabilityFormat.Video),
        pdf: selected.capabilities.input.includes(ModelCapabilityFormat.Pdf),
      },
      output: {
        text: selected.capabilities.output.includes(ModelCapabilityFormat.Text),
        audio: selected.capabilities.output.includes(ModelCapabilityFormat.Audio),
        image: selected.capabilities.output.includes(ModelCapabilityFormat.Image),
        video: selected.capabilities.output.includes(ModelCapabilityFormat.Video),
        pdf: selected.capabilities.output.includes(ModelCapabilityFormat.Pdf),
      },
    },
    cost:
      cost === undefined
        ? { input: 0, output: 0, cache: { read: 0, write: 0 } }
        : { input: cost.input, output: cost.output, cache: { ...cost.cache } },
    limit: selected.limit,
    status: selected.status,
    options,
    headers: { ...owner.headers, ...selected.headers },
  };
  const provider: ProviderContext = {
    source: "custom",
    options,
    info: {
      id: owner.id,
      name: owner.name,
      source: "custom",
      env: [],
      options,
      models: { [model.id]: model },
    },
  };
  return { model, provider };
}

export async function requestContext(
  context: Plugin.Context,
  request: Pick<SessionRequest, "sessionID" | "model"> & { readonly agent?: string },
  selection?: Awaited<ReturnType<typeof requestModel>>,
): Promise<Parameters<NonNullable<Hooks[typeof LegacyHook.ChatParams]>>[0]> {
  const [{ model, provider }, session, records] = await Promise.all([
    selection ?? requestModel(context, request.model),
    context.session.get({ sessionID: request.sessionID }),
    context.session.context({ sessionID: request.sessionID }),
  ]);
  const message: UserMessage = latestUserInfo(session, records) ?? {
    id: `${request.sessionID}:request`,
    sessionID: request.sessionID,
    role: MessageRole.User,
    time: { created: session.time.created },
    agent: session.agent ?? "",
    model: { providerID: model.providerID, modelID: model.id },
  };
  const { variant } = request.model;
  return {
    sessionID: request.sessionID,
    agent: request.agent ?? session.agent ?? "",
    model,
    provider,
    message: { ...message, ...(variant === undefined ? {} : { variant }) },
  };
}
