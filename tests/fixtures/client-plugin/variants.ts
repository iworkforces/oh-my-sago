import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import type { Config } from "@opencode-ai/sdk";
import { z } from "zod";
import { applySwitch } from "../../../src/session/model.js";
import { type ClientBridge, createClientBridge } from "../../../src/client/index.js";
import { clientMetadata } from "../../../src/client/state.js";
import { type AgentTuning, registerAgents } from "../../../src/domains/agents.js";
import {
  ContentKind,
  NativeAgentName,
  PartKind,
  ReasoningEffort,
  RecordType,
  ToolStateStatus,
} from "../../../src/enums.js";
import {
  addScriptedModel,
  modelVariants,
  type Script,
  testModel,
  variantHeader,
} from "../scripted-provider.js";
import { EventLog } from "./events.js";
import { ClientAgent, type ClientModel, clientVariants } from "./model.js";

type CallOptions = Parameters<Script>[0];
const paramsRequests = new Map<string, CallOptions[]>();

export function observeChatParams(request: CallOptions): void {
  const sessionID = request.headers?.["x-opencode-session-id"];
  if (sessionID !== undefined) paramsRequests.get(sessionID)?.push(request);
}

export const fixtureJson: z.ZodRecord<z.ZodString, z.ZodJSONSchema> = z.record(
  z.string(),
  z.json(),
);
const tunedHooks = new Map<string, unknown[]>();

/** Records what a legacy hook saw of a request in a session `verifyAgentTuning` runs. */
export function observeTunedHook(sessionID: string, seen: Readonly<Record<string, unknown>>): void {
  tunedHooks.get(sessionID)?.push(structuredClone(seen));
}

/** A model and variant as `chat.message` showed them, the host ran them or the provider saw them. */
interface Choice {
  readonly model: string;
  readonly variant: string | undefined;
}

interface ChatModel {
  readonly providerID: string;
  readonly modelID: string;
}

const choice = (providerID: string, modelID: string, variant: unknown): Choice => ({
  model: `${providerID}/${modelID}`,
  variant: typeof variant === "string" ? variant : undefined,
});
const chatMessages = new Map<string, { input: Choice | undefined; message: Choice }[]>();

/** Records the model and variant a `chat.message` hook gets as its input and as its message. */
export function observeChatMessage(
  input: {
    readonly sessionID: string;
    readonly model?: ChatModel | undefined;
    readonly variant?: string | undefined;
  },
  message: { readonly model: ChatModel },
): void {
  chatMessages.get(input.sessionID)?.push({
    input:
      input.model === undefined
        ? undefined
        : choice(input.model.providerID, input.model.modelID, input.variant),
    message: choice(
      message.model.providerID,
      message.model.modelID,
      "variant" in message ? message.variant : undefined,
    ),
  });
}

/**
 * Runs OmO agents that have their own model and tuning in sessions without a model, natively and
 * then through a body shaped like OmO's runtime fallback retry, and reports what the legacy hooks
 * and the provider saw of each request, what a session without an agent shows OmO, and how a
 * started bridge lists the tuned agent.
 */
export async function verifyAgentTuning(
  context: Plugin.Context,
  bridge: ClientBridge,
  tuning: AgentTuning,
): Promise<z.output<typeof fixtureJson>> {
  const location = { directory: context.location.directory };
  const turn = async (agent: string | undefined, send: (sessionID: string) => Promise<void>) => {
    const { id: sessionID } = await context.session.create({
      location,
      ...(agent === undefined ? {} : { agent }),
      title: agent ?? "client default agent",
    });
    const requests: CallOptions[] = [];
    const hooks: unknown[] = [];
    paramsRequests.set(sessionID, requests);
    tunedHooks.set(sessionID, hooks);
    try {
      await send(sessionID);
      await context.session.wait({ sessionID });
    } finally {
      paramsRequests.delete(sessionID);
      tunedHooks.delete(sessionID);
    }
    const session = await context.session.get({ sessionID });
    // An unchanged inherited agent never becomes the session's own.
    assert.equal(session.agent, agent);
    return {
      sessionModel: session.model,
      hooks,
      provider: requests.map((request) => ({
        variant: request.headers?.[variantHeader],
        temperature: request.temperature,
        topP: request.topP,
        maxOutputTokens: request.maxOutputTokens,
        options: request.providerOptions?.[testModel.providerID],
      })),
    };
  };
  const native = (text: string) => async (sessionID: string) => {
    await context.session.prompt({ sessionID, text, resume: true });
  };
  const legacy = (body: Record<string, unknown>) => async (sessionID: string) => {
    const admitted = await bridge.input.client.session.promptAsync({
      path: { id: sessionID },
      body: { ...body, parts: [{ type: ContentKind.Text, text: "agent tuning from OmO" }] },
    });
    assert.equal(admitted.response.status, 204, JSON.stringify(admitted.error));
  };
  const reported = {
    agent: await turn(ClientAgent.Tuned, native("agent tuning")),
    variant: await turn(ClientAgent.TunedVariant, native("agent tuning with a variant")),
    // A prompt's own settings win over the agent's, and its explicit provider option over its
    // top-level effort.
    override: await turn(
      ClientAgent.Tuned,
      legacy({
        temperature: 0.45,
        reasoningEffort: ReasoningEffort.Max,
        options: { textVerbosity: "medium", reasoningEffort: ReasoningEffort.High },
      }),
    ),
    // OmO's runtime fallback retries on the fallback model with its effort at the top level.
    fallback: await turn(
      ClientAgent.Tuned,
      legacy({
        model: { providerID: testModel.providerID, modelID: testModel.id },
        variant: ReasoningEffort.High,
        reasoningEffort: ReasoningEffort.ExtraHigh,
      }),
    ),
  };
  // Without a session agent, OmO's chat.message names the default agent the turn runs as.
  const defaultAgent = (await turn(undefined, native("agent tuning as the default agent"))).hooks;
  // A started bridge lists an agent's temperature and top_p apart and its other tuning as options.
  const listing = createClientBridge(context, { emit: () => Promise.resolve() });
  let listed: unknown;
  try {
    await listing.start(new EventLog().sink, { notices: false, agentTuning: tuning });
    const agents = await listing.input.client.app.agents();
    const agent = agents.data?.find(({ name }) => name === ClientAgent.Tuned);
    assert.ok(agent, JSON.stringify(agents.error ?? agents.data));
    listed = { temperature: agent.temperature, topP: agent.topP, options: agent.options };
  } finally {
    await listing.close();
  }
  // Other keys OmO doesn't send are still refused.
  const { id: refused } = await context.session.create({ location, agent: ClientAgent.Tuned });
  const unexpected = { parts: [], fallbackModel: testModel.id };
  const unknown = await bridge.input.client.session.promptAsync({
    path: { id: refused },
    body: unexpected,
  });
  assert.equal(unknown.response.status, 400, JSON.stringify(unknown.error));
  return fixtureJson.parse(JSON.parse(JSON.stringify({ ...reported, defaultAgent, listed })));
}

export async function verifyChatParams(
  context: Plugin.Context,
  bridge: ClientBridge,
  model: ClientModel,
): Promise<void> {
  const location = { directory: context.location.directory };
  const { id: sessionID } = await context.session.create({ location, title: "legacy chat.params" });
  const partial = await context.session.create({ location, title: "partial switch" });
  const alternate = (await context.agent.list({ location })).data.find(
    (agent) => agent.id !== partial.agent,
  );
  assert.ok(alternate);
  const refusal = new Error("fixture model write rejected");
  const rejecting = {
    ...context,
    session: {
      ...context.session,
      async switchModel() {
        throw refusal;
      },
    },
  } satisfies Plugin.Context;
  await assert.rejects(
    applySwitch(rejecting, partial.id, { agent: alternate.id, model: testModel }),
    (error: unknown) =>
      error instanceof Error &&
      error.cause === refusal &&
      error.message.includes(`switched to agent ${alternate.id}`),
  );
  assert.equal((await context.session.get({ sessionID: partial.id })).agent, alternate.id);
  const requests: CallOptions[] = [];
  paramsRequests.set(sessionID, requests);
  const prompt = (paramsProbe: "delete" | "replace", text: string) => {
    const body = {
      variant: ReasoningEffort.High,
      temperature: 0.45,
      topP: 0.72,
      topK: 8,
      maxOutputTokens: 111,
      options: {
        paramsProbe,
        reasoningEffort: ReasoningEffort.High,
        fixtureOriginal: true,
      },
      params: { seed: 123 },
      parts: [{ type: ContentKind.Text, text }],
    };
    return bridge.input.client.session.promptAsync({ path: { id: sessionID }, body });
  };
  try {
    const hold = model.hold();
    try {
      const first = await prompt("delete", "params delete CLIENT_HOLD");
      assert.equal(first.response.status, 204, JSON.stringify(first.error));
      await hold.entered;
      const queued = await prompt("replace", "params replace");
      assert.equal(queued.response.status, 204, JSON.stringify(queued.error));
    } finally {
      hold.release();
    }
    await context.session.wait({ sessionID });
    await context.session.prompt({ sessionID, text: "native after params", resume: true });
    await context.session.wait({ sessionID });
    await context.session.generate({ sessionID, prompt: "auxiliary after params" });
    await context.session.compact({ sessionID });
    await context.session.wait({ sessionID });
  } finally {
    paramsRequests.delete(sessionID);
  }
  const actual = requests.map((request) => ({
    variant: request.headers?.[variantHeader],
    temperature: request.temperature,
    topP: request.topP,
    topK: request.topK,
    seed: request.seed,
    options: request.providerOptions?.[testModel.providerID],
  }));
  const removed = {
    // OpenCode 2.3.2 composes the native variant before chat.params can clear or change it.
    variant: ReasoningEffort.High,
    temperature: undefined,
    topP: undefined,
    topK: undefined,
    seed: 123,
  };
  const unmodified = {
    variant: undefined,
    temperature: 0.25,
    topP: undefined,
    topK: undefined,
    seed: undefined,
    options: undefined,
  };
  assert.deepEqual(actual, [
    { ...removed, options: { fixtureOriginal: true } },
    { ...removed, options: { fixtureReplacement: true } },
    unmodified,
    unmodified,
    unmodified,
  ]);
  assert.deepEqual(
    requests.slice(0, 2).map((request) => request.maxOutputTokens),
    [111, 111],
  );
}

export async function verifyLiveVariants(
  context: Plugin.Context,
  bridge: ClientBridge,
  model: ClientModel,
): Promise<void> {
  const location = { directory: context.location.directory };
  const xhigh = { ...testModel, variant: ReasoningEffort.ExtraHigh };
  const native = await context.session.create({ location, title: "native variant before prompt" });
  const beforeNative = model.variants.length;
  await context.session.switchModel({ sessionID: native.id, model: xhigh });
  await context.session.prompt({
    sessionID: native.id,
    text: "CLIENT_VARIANT CLIENT_THINK",
    resume: true,
  });
  await context.session.wait({ sessionID: native.id });
  const nativePrompt = model.variants
    .slice(beforeNative)
    .map(({ variant, reasoningEffort }) => ({ variant, reasoningEffort }));

  const active = await context.session.create({ location, title: "native variant during read" });
  const beforeActive = model.variants.length;
  const client = bridge.input.client;
  const body = {
    variant: ReasoningEffort.High,
    system: "fixture-system variant-system",
    maxOutputTokens: 99,
    parts: [{ type: ContentKind.Text, text: "CLIENT_VARIANT CLIENT_HOLD CLIENT_READ" }],
  };
  const hold = model.hold();
  try {
    const admitted = await client.session.promptAsync({ path: { id: active.id }, body });
    assert.equal(admitted.response.status, 204, JSON.stringify(admitted.error));
    await hold.entered;
    await context.session.switchModel({ sessionID: active.id, model: xhigh });
  } finally {
    hold.release();
  }
  await context.session.wait({ sessionID: active.id });
  const records = await context.session.context({ sessionID: active.id });
  assert.equal(records.filter((record) => record.type === RecordType.User).length, 1);
  const history = await client.session.messages({ path: { id: active.id } });
  assert.ok(
    history.data?.some((message) =>
      message.parts.some(
        (part) =>
          part.type === PartKind.Tool &&
          part.tool === "read" &&
          part.state.status === ToolStateStatus.Completed,
      ),
    ) === true,
    "The held turn did not complete a native read",
  );
  const activeToolLoop = model.variants
    .slice(beforeActive)
    .map(({ variant, reasoningEffort, system }) => ({ variant, reasoningEffort, system }));
  assert.deepEqual(
    { nativePrompt, activeToolLoop },
    {
      nativePrompt: [{ variant: "xhigh", reasoningEffort: "xhigh" }],
      activeToolLoop: [
        { variant: "high", reasoningEffort: "high", system: true },
        { variant: "xhigh", reasoningEffort: "xhigh", system: true },
      ],
    },
    "Provider requests after selecting xhigh natively",
  );
}

const previous = { providerID: testModel.providerID, id: "history-previous" } as const;
const retired = { providerID: testModel.providerID, id: "history-retired" } as const;
/** OmO-style agents on `previous`, on `retired`, and on `previous` with a variant of its own. */
const HistoryAgent = {
  Previous: "client-history-previous",
  Retired: "client-history-retired",
  Configured: "client-history-configured",
} as const;
const label = ({ providerID, id }: { readonly providerID: string; readonly id: string }) =>
  `${providerID}/${id}`;
const on = (model: { readonly providerID: string; readonly id: string }, variant?: string) =>
  choice(model.providerID, model.id, variant);
const only = <T>(items: readonly T[], what: string): T => {
  const [item] = items;
  assert.ok(items.length === 1 && item !== undefined, `Expected one ${what}, saw ${items.length}`);
  return item;
};

/**
 * Runs turns in sessions that name no model, after a reply on another one, and reads each turn four
 * ways: the model and variant `chat.message` got as input and as its message, the model the host
 * ran as the reply's record, and the variant the provider saw. The four must agree: the session's
 * model, else an agent's listed model, else the model of the session's latest reply while it is
 * listed, else the default. A turn's variant override is no later turn's.
 */
export async function verifyHistoryModels(
  context: Plugin.Context,
  bridge: ClientBridge,
): Promise<void> {
  const location = { directory: context.location.directory };
  await using scope = new AsyncDisposableStack();
  scope.defer(await addScriptedModel(context, previous.id, modelVariants(clientVariants)));
  await using retiring = new AsyncDisposableStack();
  retiring.defer(await addScriptedModel(context, retired.id));
  const agents = await registerAgents(
    context,
    z.custom<Config>().parse({
      agent: {
        [HistoryAgent.Previous]: { model: label(previous) },
        [HistoryAgent.Retired]: { model: label(retired) },
        [HistoryAgent.Configured]: { model: label(previous), variant: ReasoningEffort.High },
      },
    }),
    [],
  );
  scope.defer(agents.dispose);
  const listed = async () => (await context.model.list({ location })).data.map(label);
  assert.ok((await listed()).includes(label(retired)), "The retired model is listed");
  const fallback = on(testModel);
  const defaulted = (await context.model.default({ location })).data;
  assert.equal(defaulted === null ? undefined : label(defaulted), fallback.model);
  const create = async (agent: string | undefined, title: string) =>
    (await context.session.create({ location, ...(agent === undefined ? {} : { agent }), title }))
      .id;
  const native = (sessionID: string, text: string) => async () => {
    await context.session.prompt({ sessionID, text, resume: true });
  };
  const withVariant = (sessionID: string, text: string, variant: string) => async () => {
    const body = { variant, parts: [{ type: ContentKind.Text, text }] };
    const admitted = await bridge.input.client.session.promptAsync({
      path: { id: sessionID },
      body,
    });
    assert.equal(admitted.response.status, 204, JSON.stringify(admitted.error));
  };
  const turn = async (sessionID: string, send: () => Promise<void>) => {
    const hooks: { input: Choice | undefined; message: Choice }[] = [];
    const requests: CallOptions[] = [];
    chatMessages.set(sessionID, hooks);
    paramsRequests.set(sessionID, requests);
    try {
      await send();
      await context.session.wait({ sessionID });
    } finally {
      chatMessages.delete(sessionID);
      paramsRequests.delete(sessionID);
    }
    const reply = (await context.session.context({ sessionID })).findLast(
      (record) => record.type === RecordType.Assistant,
    );
    assert.ok(reply !== undefined, "The turn left no assistant reply");
    return {
      ...only(hooks, "chat.message call"),
      reply: choice(reply.model.providerID, reply.model.id, reply.model.variant),
      header: only(requests, "provider request").headers?.[variantHeader],
    };
  };
  const agree = (expected: Choice) => ({
    input: expected,
    message: expected,
    reply: expected,
    header: expected.variant,
  });
  // Inheriting a selection for a turn never saves it: the session keeps no model, records no
  // switch, and the turn's prompt stores no override.
  const unpinned = async (sessionID: string) => {
    const records = await context.session.context({ sessionID });
    assert.deepEqual(
      {
        model: (await context.session.get({ sessionID })).model,
        switches: records.filter((record) => record.type === RecordType.ModelSwitched).length,
        override: records.findLast((record) => record.type === RecordType.User)?.metadata?.[
          clientMetadata
        ],
      },
      { model: undefined, switches: 0, override: undefined },
    );
  };

  const history = await create(HistoryAgent.Previous, "history model");
  const override = await turn(
    history,
    withVariant(history, "reply on the agent's model", ReasoningEffort.High),
  );
  await context.session.switchAgent({ sessionID: history, agent: NativeAgentName.Build });
  const inherited = await turn(history, native(history, "reply on the latest reply's model"));
  await unpinned(history);
  await context.session.switchAgent({ sessionID: history, agent: HistoryAgent.Retired });
  const agentModel = await turn(history, native(history, "reply on another agent's model"));
  await unpinned(history);
  await context.session.switchModel({
    sessionID: history,
    model: { ...previous, variant: ReasoningEffort.Low },
  });
  const sessionModel = await turn(history, native(history, "reply on the session's model"));

  // A variant an agent configures is no prompt's override: the next turn's hook inherits it from
  // the latest reply, nothing saves it, and the request, which nothing selects it for, drops it.
  const high = on(previous, ReasoningEffort.High);
  const onVariant = async (title: string) => {
    const sessionID = await create(HistoryAgent.Configured, title);
    const own = await turn(sessionID, native(sessionID, "reply on the agent's own variant"));
    assert.deepEqual(own, agree(high));
    await context.session.switchAgent({ sessionID, agent: NativeAgentName.Build });
    return sessionID;
  };
  const carrying = await onVariant("history variant");
  const carried = await turn(carrying, native(carrying, "reply after the agent's variant"));
  await unpinned(carrying);
  const lapsed = await turn(carrying, native(carrying, "reply after the carried variant"));
  const overriding = await onVariant("history variant overridden");
  const won = await turn(
    overriding,
    withVariant(overriding, "reply on the prompt's variant", ReasoningEffort.Low),
  );
  assert.deepEqual(
    { carried, lapsed, won },
    {
      // The hook inherits the reply's variant; nothing selects it, so the request drops it.
      carried: { ...agree(on(previous)), input: high, message: high },
      // The dropped variant is not carried on: the next turn runs without one.
      lapsed: agree(on(previous)),
      // A prompt's own variant wins over the inherited one.
      won: agree(on(previous, ReasoningEffort.Low)),
    },
  );

  const gone = await create(HistoryAgent.Previous, "history model gone");
  await turn(gone, native(gone, "reply on the previous model"));
  await context.session.switchAgent({ sessionID: gone, agent: HistoryAgent.Retired });
  await turn(gone, native(gone, "reply on the retired model"));
  await retiring.disposeAsync();
  assert.ok(!(await listed()).includes(label(retired)), "The retired model left the list");
  await context.session.switchAgent({ sessionID: gone, agent: NativeAgentName.Build });
  const unavailable = await turn(gone, native(gone, "reply after the latest model left"));
  await unpinned(gone);

  const blank = await create(undefined, "no history");
  const fresh = await turn(blank, native(blank, "first reply"));
  assert.deepEqual(
    { override, inherited, agentModel, sessionModel, unavailable, fresh },
    {
      // The agent's own model, with the variant the prompt asked for.
      override: agree(on(previous, ReasoningEffort.High)),
      // No agent model: the latest reply's model, without the reply's variant.
      inherited: agree(on(previous)),
      // An agent's model is ahead of the latest reply's.
      agentModel: agree(on(retired)),
      // The session's model, with its variant, is ahead of both.
      sessionModel: agree(on(previous, ReasoningEffort.Low)),
      // The latest reply's model is no longer listed: the default, not an older reply's model.
      unavailable: agree(fallback),
      // No reply yet: the default.
      fresh: agree(fallback),
    },
  );
}
