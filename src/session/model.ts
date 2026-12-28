import { Model as NativeModel, type Plugin } from "@opencode/plugin";
import type { ModelInfo, SessionMessageInfo } from "@opencode/client";
import type { SessionContext } from "@opencode/plugin/promise/session";
import type { Model, UserMessage } from "@opencode-ai/sdk";
import type { Hooks, ProviderContext } from "@opencode-ai/plugin";
import { BridgeError } from "../client/errors.js";
import { latestUserInfo } from "../client/messages.js";
import type { AgentTuning } from "../domains/agents.js";
import { errorMessage, metadata } from "../domains/value.js";
import {
  DefaultModelVariant,
  ErrorName,
  MessageRole,
  ModelCapabilityFormat,
  ReasoningEffort,
} from "../enums.js";
import type { LegacyHook } from "../hooks.js";

type ModelSelection = { readonly providerID: string; readonly id: string };
type Options = { readonly signal: AbortSignal };

/** An agent and model a prompt path asks to switch to; an explicit variant must be offered. */
export interface SessionSwitch {
  readonly agent?: string | undefined;
  readonly model?: (ModelSelection & { readonly variant?: string | undefined }) | undefined;
  /** A legacy child launch with no explicit prompt variant or reasoning effort. */
  readonly useChildVariantDefaults?: boolean;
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
 * Whether the session, or its agent when the session has no model of its own, selects `variant` for
 * `model`. The host also carries the variant an earlier request resolved into the next ones, which
 * is no selection.
 */
export async function selectsVariant(
  context: Plugin.Context,
  sessionID: string,
  agentID: string,
  model: ModelSelection,
  variant: string,
): Promise<boolean> {
  const session = await context.session.get({ sessionID });
  if (session.model !== undefined)
    return (
      session.model.providerID === model.providerID &&
      session.model.id === model.id &&
      session.model.variant === variant
    );
  const agents = await context.agent.list({ location: { directory: context.location.directory } });
  const configured = agents.data.find((entry) => entry.id === agentID)?.model;
  return (
    configured?.providerID === model.providerID &&
    configured.id === model.id &&
    configured.variant === variant
  );
}

/**
 * Checks every input of a switch before anything changes, since native switches accept unknown
 * agents and models: the agent exists, the model is listed, and an explicit variant is one it
 * offers. Keep the current variant when offered, except on a new OmO child with no selected effort.
 */
export async function resolveSwitch(
  context: Plugin.Context,
  sessionID: string,
  request: SessionSwitch,
  options?: Options,
): Promise<ResolvedSwitch> {
  const location = { directory: context.location.directory };
  const { agent, model, useChildVariantDefaults } = request;
  const definition =
    agent === undefined
      ? undefined
      : (await context.agent.list({ location }, options)).data.find((entry) => entry.id === agent);
  if (agent !== undefined && definition === undefined)
    // OmO retries a background task under `general` when an error reads "Agent not found".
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
  // OmO creates the child with a model before its first prompt assigns the agent. Choose the
  // matching agent's variant, or xhigh, before the host defaults to the bare model.
  let variant = model.variant ?? session.model?.variant;
  if (
    useChildVariantDefaults === true &&
    session.parentID !== undefined &&
    session.agent === undefined &&
    definition !== undefined &&
    model.variant === undefined &&
    (variant === undefined || variant === DefaultModelVariant)
  ) {
    const configured = definition.model;
    const preferred =
      (configured?.providerID === model.providerID && configured.id === model.id
        ? configured.variant
        : undefined) ?? ReasoningEffort.ExtraHigh;
    if (offered(preferred)) variant = preferred;
  }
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

/**
 * The entry for a model the host's enabled-only list omits, as a model-resolve hook can redirect a
 * turn to one: the schema's defaults under the provider, model and variant the request carries.
 */
function requestedModel({ providerID, id, variant }: NativeModel.Ref): NativeModel.Info {
  return {
    ...NativeModel.Info.default(providerID, id),
    variants: variant === undefined ? [] : [{ id: variant }],
  };
}

/** What a request runs on: the legacy model and provider, and the model as the host lists it. */
export interface RequestedModel {
  readonly model: Model;
  readonly provider: ProviderContext;
  readonly listed: ModelInfo | undefined;
}

/**
 * The model and provider a request runs on. A model the list omits is built from the request, but
 * its provider must be listed: any other request is an unknown model.
 */
export async function requestModel(
  context: Plugin.Context,
  selection: NativeModel.Ref,
): Promise<RequestedModel> {
  const location = { directory: context.location.directory };
  const [models, providers] = await Promise.all([
    context.model.list({ location }),
    context.provider.list({ location }),
  ]);
  const owner = providers.data.find((provider) => provider.id === selection.providerID);
  if (owner === undefined)
    throw new BridgeError(404, `Unknown model ${selection.providerID}/${selection.id}`);
  const listed = models.data.find(
    (model) => model.id === selection.id && model.providerID === selection.providerID,
  );
  const selected = listed ?? requestedModel(selection);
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
  return { model, provider, listed };
}

const textVerbosity = "textVerbosity";
const maxTokens = "maxTokens";
const isSettings = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/**
 * Merges the request agent's legacy options into a request's options before the prompt overrides,
 * which win over them. As in OpenCode v1 they sit above the model's settings and below the selected
 * variant's, so a key the variant sets keeps its value. An agent's `textVerbosity` replaces the
 * host's default unless the model or variant sets one. Its `maxTokens` stays within the output
 * limit the host already set for the request, or else the model's, when the model reports one.
 */
export async function seedAgentOptions(
  context: Plugin.Context,
  request: Pick<SessionContext, "agent" | "model" | "options">,
  tuning: AgentTuning,
): Promise<void> {
  const options = tuning.get(request.agent);
  if (options === undefined) return;
  const models = await context.model.list({ location: { directory: context.location.directory } });
  const model = models.data.find(
    (entry) => entry.providerID === request.model.providerID && entry.id === request.model.id,
  );
  if (model === undefined) return;
  const selected = model.variants.find((entry) => entry.id === request.model.variant);
  const sets = (settings: unknown, key: string) =>
    isSettings(settings) && settings[key] !== undefined;
  const hostLimit = request.options.maxTokens;
  const outputLimit = hostLimit ?? (model.limit.output > 0 ? model.limit.output : undefined);
  for (const [key, value] of Object.entries(options)) {
    if (sets(selected?.settings, key)) continue;
    if (key === textVerbosity && sets(model.settings, key)) continue;
    request.options[key] =
      key === maxTokens && typeof value === "number" && outputLimit !== undefined
        ? Math.min(value, outputLimit)
        : value;
  }
}

/** The legacy `chat.params` and `chat.headers` input. */
export type RequestInput = Parameters<NonNullable<Hooks[typeof LegacyHook.ChatParams]>>[0];

/** A session's records and the legacy message a request on them answers. */
export interface RequestHistory {
  readonly records: readonly SessionMessageInfo[];
  /** The latest user record's message. The request names its own agent and model. */
  readonly message: Omit<UserMessage, "agent" | "model">;
}

export async function requestHistory(
  context: Plugin.Context,
  sessionID: string,
): Promise<RequestHistory> {
  const [session, records] = await Promise.all([
    context.session.get({ sessionID }),
    context.session.context({ sessionID }),
  ]);
  const message = latestUserInfo(session, records) ?? {
    id: `${sessionID}:request`,
    sessionID,
    role: MessageRole.User,
    time: { created: session.time.created },
  };
  return { records, message };
}

/**
 * The legacy `chat.params` and `chat.headers` input for a request: its agent and the model it runs
 * on, which may be the agent's when the session selected none, with the latest user message's
 * identity. It reads only what the caller doesn't already know.
 */
export async function requestContext(
  context: Plugin.Context,
  request: Pick<SessionContext, "sessionID" | "model" | "agent">,
  known: {
    readonly selection?: RequestedModel | undefined;
    readonly message?: RequestHistory["message"] | undefined;
  } = {},
): Promise<RequestInput> {
  const [{ model, provider }, message] = await Promise.all([
    known.selection ?? requestModel(context, request.model),
    known.message ?? requestHistory(context, request.sessionID).then((history) => history.message),
  ]);
  const { agent } = request;
  const { variant } = request.model;
  return {
    sessionID: request.sessionID,
    agent,
    model,
    provider,
    message: {
      ...message,
      agent,
      model: { providerID: model.providerID, modelID: model.id },
      ...(variant === undefined ? {} : { variant }),
    },
  };
}
