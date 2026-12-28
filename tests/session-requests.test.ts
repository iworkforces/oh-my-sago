import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import type { Hooks } from "@opencode-ai/plugin";
import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { ClientSessionState } from "../src/client/state.js";
import { LegacyHook, NativeSessionHook } from "../src/hooks.js";
import { SessionRequestKind } from "../src/enums.js";
import { registerSessions } from "../src/session/index.js";

type Params = Parameters<NonNullable<Hooks[typeof LegacyHook.ChatParams]>>[0];
type Headers = Parameters<NonNullable<Hooks[typeof LegacyHook.ChatHeaders]>>[0];
type Handler = (event: object) => Promise<void>;

const sessionID = "ses_requests";
const model = { providerID: "p", id: "m" };
const session: SessionInfo = {
  id: sessionID,
  projectID: "project",
  location: { directory: "/project" },
  time: { created: 1, updated: 1 },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};
const user = (id: string, created: number): SessionMessageInfo => ({
  id,
  type: "user",
  time: { created },
  text: id,
});
const listedModel = {
  ...model,
  name: "Model",
  modelID: "m",
  variants: [],
  cost: [],
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  limit: { context: 1, output: 1 },
  status: "active",
  time: { released: 0 },
  enabled: true,
};

/** Registers the session hooks on a host that counts its history reads. */
async function sessionHooks(
  records: SessionMessageInfo[],
  setup: {
    readonly listed?: object;
    readonly provider?: object | undefined;
    readonly tuning?: ReadonlyMap<string, object>;
    readonly hooks?: Hooks;
  } = {},
) {
  const handlers = new Map<string, Handler>();
  const reads: string[] = [];
  const params: Params[] = [];
  const headers: Headers[] = [];
  const hooks: Hooks = setup.hooks ?? {
    [LegacyHook.ChatParams]: async (input) => {
      params.push(structuredClone(input));
      // A hook may change its own input; the headers hook must not see it.
      input.message.agent = "changed";
    },
    [LegacyHook.ChatHeaders]: async (input, output) => {
      headers.push(structuredClone(input));
      output.headers["x-user"] = input.message.id;
    },
  };
  const host = {
    app: { version: "fixture" },
    location: { directory: "/project", project: { directory: "/project" } },
    model: { list: async () => ({ data: [{ ...listedModel, ...setup.listed }] }) },
    provider: {
      list: async () => ({ data: [{ id: "p", name: "P", package: "p", ...setup.provider }] }),
    },
    session: {
      hook: async (name: string, handler: Handler) => {
        handlers.set(name, handler);
        return { dispose: async () => undefined };
      },
      get: async () => session,
      context: async () => {
        reads.push("context");
        return [...records];
      },
    },
  };
  const state = new ClientSessionState();
  await Reflect.apply(registerSessions, undefined, [
    host,
    hooks,
    state,
    { toolMetadata() {}, toolCall() {}, toolResult() {}, command() {} },
    setup.tuning ?? new Map(),
    new Set(),
  ]);
  const run = async (name: string, event: object): Promise<void> => {
    const handler = handlers.get(name);
    assert.ok(handler, name);
    await handler(event);
  };
  const resolve = () =>
    run(NativeSessionHook.ModelResolve, {
      sessionID,
      agent: "build",
      kind: SessionRequestKind.Primary,
      model,
    });
  const context = () =>
    run(NativeSessionHook.Context, {
      sessionID,
      agent: "build",
      model,
      system: [],
      messages: [],
      options: {},
      tools: {},
    });
  const send = async (kind: string = SessionRequestKind.Primary, agent = "build") => {
    const event = { sessionID, agent, model, kind, headers: {} };
    await run(NativeSessionHook.ModelRequest, event);
    return event.headers;
  };
  return { state, reads, params, headers, run, resolve, context, send };
}

interface RequestCase {
  /** What the host lists of the model the request runs on. */
  readonly listed: object;
  /** The model's key in the config, by which the host lists it. */
  readonly key?: string;
  /** What it lists of the model's provider. */
  readonly provider?: object;
  readonly variant?: string;
  /** The options of the request's agent. */
  readonly options: object;
  readonly kind?: string;
  readonly hooks?: Hooks;
}

/** The options a request has once its hooks are done with it. */
async function optionsAfter(request: RequestCase): Promise<Readonly<Record<string, unknown>>> {
  const { listed, key: id = model.id, provider, variant, options, kind, hooks } = request;
  const { run } = await sessionHooks([user("first", 2)], {
    listed: { ...listed, id },
    provider,
    tuning: new Map([["build", options]]),
    ...(hooks === undefined ? {} : { hooks }),
  });
  const event = {
    sessionID,
    agent: "build",
    model: { ...model, id, variant },
    system: [],
    messages: [],
    options: {},
    tools: {},
  };
  await run(kind ?? NativeSessionHook.Context, event);
  return event.options;
}

/** Their names. */
async function sentOptions(request: RequestCase) {
  return Object.keys(await optionsAfter(request)).sort();
}

const nativePackage = (name: string): string => `@opencode/ai/providers/${name}`;
const thinking = { type: "enabled", budgetTokens: 2048 };
const sampling = { temperature: 0.1, topK: 20, topP: 0.9 };

test("a primary request reads the history once, as its model resolves, for its params and headers", async () => {
  const records = [user("first", 2)];
  const { reads, params, headers, resolve, context, send } = await sessionHooks(records);
  await resolve();
  await context();
  expect(await send()).toEqual({ "x-user": "first" });
  expect(reads).toHaveLength(1);
  expect(params).toHaveLength(1);
  expect(params[0]?.message).toMatchObject({ id: "first", agent: "build", role: "user" });
  // Each hook gets an input of its own.
  expect(headers).toEqual(params);

  records.push(user("second", 3));
  await resolve();
  await context();
  expect(await send()).toEqual({ "x-user": "second" });
  expect(reads).toHaveLength(2);
});

test("a request sent again, or of another kind, reads its own history", async () => {
  const records = [user("first", 2)];
  const { reads, resolve, context, send } = await sessionHooks(records);
  await resolve();
  await context();
  records.push(user("second", 3));
  expect(await send(SessionRequestKind.Title, "title")).toEqual({ "x-user": "second" });
  expect(await send()).toEqual({ "x-user": "first" });
  // The host sent it again without preparing it again.
  expect(await send()).toEqual({ "x-user": "second" });
  expect(reads).toHaveLength(3);
});

test("a request that never reached its provider leaves nothing for the next one", async () => {
  const records = [user("first", 2)];
  const { state, resolve, context, send } = await sessionHooks(records);
  await resolve();
  await context();
  records.push(user("second", 3));
  await resolve();
  expect(await send()).toEqual({ "x-user": "second" });

  await context();
  records.push(user("third", 4));
  state.delete(sessionID);
  expect(await send()).toEqual({ "x-user": "third" });
});

test("a request leaves out the options of its agent that the API it goes to doesn't know", async () => {
  const options = { other: true, reasoningEffort: "high", textVerbosity: "high", thinking };
  const openai = ["other", "reasoningEffort", "textVerbosity"];
  const known: Record<string, readonly string[]> = {
    openai,
    "openai/responses": openai,
    "openai/chat": openai,
    "azure/responses": openai,
    "azure/chat": openai,
    "openai-compatible-responses": openai,
    "amazon-bedrock/mantle/responses": openai,
    anthropic: ["other", "thinking"],
    "anthropic-compatible": ["other", "thinking"],
    "google-vertex/messages": ["other", "thinking"],
    // It serves every maker's models, and this one can be anyone's.
    "amazon-bedrock": ["other"],
    "amazon-bedrock/mantle/messages": ["other", "thinking"],
    google: ["other"],
    "google/interactions": ["other"],
    "google-vertex": ["other"],
    "google-vertex/gemini": ["other"],
    mistral: ["other", "reasoningEffort"],
    "google-vertex/mistral": ["other", "reasoningEffort"],
    groq: ["other", "reasoningEffort"],
    cerebras: ["other", "reasoningEffort"],
    // Its servers may take anything.
    "openai-compatible": Object.keys(options),
  };
  const sent = Object.keys(known).map(async (name) => [
    name,
    await sentOptions({ listed: { package: nativePackage(name) }, options }),
  ]);
  expect(Object.fromEntries(await Promise.all(sent))).toEqual(known);
  expect(await sentOptions({ listed: { package: "aisdk:@acme/openai" }, options })).toEqual(
    Object.keys(options),
  );
  // Bedrock hands all of them to the model. Only Claude knows `thinking`, and none knows the others.
  const claude = ["other", "thinking"];
  const makers = [
    { family: "claude-opus", kept: claude },
    { family: "gpt-sol", kept: ["other"] },
    { family: "nova", kept: ["other"] },
    // The host knows no maker of a model that only a config names, but its id does.
    { modelID: "eu.anthropic.claude-sonnet-4-5-20250929-v1:0", kept: claude },
    { modelID: "eu.zai.glm-5.4", kept: ["other"] },
  ];
  for (const { kept, ...maker } of makers) {
    const listed = { ...maker, package: nativePackage("amazon-bedrock") };
    expect(await sentOptions({ listed, options }), JSON.stringify(maker)).toEqual(kept);
  }
  // A model that names no package goes through its provider's.
  const provider = { package: nativePackage("openai") };
  expect(await sentOptions({ listed: {}, provider, options })).toEqual(openai);
});

test("a request has only the sampling and thinking options that its model takes", async () => {
  const efforts = ["none", "high"].map((id) => ({ id, settings: { reasoningEffort: id } }));
  const thoughts = [
    { id: "none", settings: { thinking: { type: "disabled" } } },
    { id: "high", settings: { thinking: { type: "adaptive" } } },
  ];
  const { capabilities } = listedModel;
  const fixed = { ...capabilities, temperature: false };
  const gpt = { family: "gpt-luna", variants: efforts };
  const claude = { family: "claude-sonnet", variants: thoughts };
  /** Claude at a variant that is set up in another way. */
  const claudeAt = (variant: object) => ({ ...claude, variants: [{ id: "high", ...variant }] });
  const inferenceProfile = {
    modelID: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123",
    package: nativePackage("amazon-bedrock"),
  };
  /** Claude at a variant that is set up in the request body, as on Bedrock. */
  const claudeWith = (additionalModelRequestFields: object) =>
    claudeAt({ body: { additionalModelRequestFields } });
  const high = { variant: "high", options: sampling };
  const all = Object.keys(sampling);
  // Claude takes no top_p beside a temperature.
  const either = ["temperature", "topK"];
  const cases: Record<string, { readonly keeps: readonly string[] } & RequestCase> = {
    "GPT at its variant's effort": { keeps: [], listed: gpt, ...high },
    "GPT at its agent's effort": {
      keeps: ["reasoningEffort"],
      listed: { family: "gpt" },
      options: { ...sampling, reasoningEffort: "low" },
    },
    "GPT at the effort of its settings": {
      keeps: [],
      listed: { family: "gpt", settings: { reasoningEffort: "medium" } },
      options: sampling,
    },
    "GPT at an effort that its variant names as OpenAI does, as on SAP AI Core": {
      keeps: [],
      listed: {
        family: "gpt",
        variants: [{ id: "high", settings: { modelParams: { reasoning_effort: "high" } } }],
      },
      ...high,
    },
    "GPT at its API's default effort": { keeps: [], listed: gpt, options: sampling },
    "GPT without reasoning": { keeps: all, listed: gpt, variant: "none", options: sampling },
    "GPT without reasoning on a ChatGPT plan": {
      keeps: [],
      listed: gpt,
      provider: { settings: { baseURL: "https://chatgpt.com/backend-api/codex" } },
      variant: "none",
      options: sampling,
    },
    "GPT without reasoning whose agent is set up for Claude": {
      keeps: ["temperature", "thinking", "topK", "topP"],
      listed: gpt,
      variant: "none",
      options: { ...sampling, thinking },
    },
    "GPT that offers no effort": { keeps: all, listed: { family: "gpt" }, options: sampling },
    "GPT that takes no temperature": {
      keeps: [],
      listed: { family: "gpt", capabilities: fixed },
      options: sampling,
    },
    "open-weight GPT": { keeps: all, listed: { ...gpt, family: "gpt-oss" }, ...high },
    "another maker's model on OpenAI's API": {
      keeps: all,
      listed: { ...gpt, family: "grok", package: nativePackage("azure/chat") },
      ...high,
    },
    "an unknown model on OpenAI's API": {
      keeps: [],
      listed: { package: nativePackage("openai"), variants: efforts },
      ...high,
    },
    "an unknown model on another API": { keeps: all, listed: { variants: efforts }, ...high },
    "Claude that thinks by its variant": { keeps: [], listed: claude, ...high },
    "Claude that thinks by its agent": {
      keeps: ["thinking"],
      listed: claude,
      options: { ...sampling, thinking },
    },
    "Claude that thinks, with a top_p it takes then": {
      keeps: ["topP"],
      listed: claude,
      variant: "high",
      options: { ...sampling, topP: 0.95 },
    },
    "Claude whose variant says so in the body": {
      keeps: [],
      listed: claudeWith({ thinking: { type: "adaptive" } }),
      ...high,
    },
    "Claude whose variant says so in another setting, as on OpenRouter": {
      keeps: [],
      listed: claudeAt({ settings: { reasoning: { effort: "high" } } }),
      ...high,
    },
    "Claude whose variant sets something else": {
      keeps: either,
      listed: claudeAt({ settings: { serviceTier: "auto" } }),
      ...high,
    },
    "Claude that thinks by no setting": { keeps: either, listed: claude, options: sampling },
    "Claude told not to think": {
      keeps: either,
      listed: claude,
      variant: "none",
      options: sampling,
    },
    "Claude at an effort, which makes it think behind an OpenAI-compatible server": {
      keeps: [],
      listed: { ...claude, variants: efforts },
      ...high,
    },
    "Claude at the effort of an agent that is set up for GPT": {
      keeps: ["reasoningEffort"],
      listed: claude,
      options: { ...sampling, reasoningEffort: "high" },
    },
    "Claude with a top_p and no temperature": {
      keeps: ["topP"],
      listed: claude,
      options: { topP: 0.9 },
    },
    "Claude that takes no temperature": {
      keeps: [],
      listed: { family: "claude-opus", capabilities: fixed },
      options: { ...sampling, topP: 0.95 },
    },
    "an unknown model on Anthropic's API": {
      keeps: [],
      listed: { package: nativePackage("anthropic"), variants: thoughts },
      ...high,
    },
    // The models that take no temperature think without a budget of tokens.
    "Claude that takes no temperature and no budget to think with": {
      keeps: [],
      listed: { family: "claude-sonnet", capabilities: fixed },
      options: { thinking },
    },
    "Claude that takes no temperature, told not to think": {
      keeps: ["thinking"],
      listed: { family: "claude-sonnet", capabilities: fixed },
      options: { thinking: { type: "disabled" } },
    },
    "Claude with a budget beside the thinking in its variant's body": {
      keeps: [],
      listed: claudeWith({ thinking: { type: "adaptive" } }),
      variant: "high",
      options: { ...sampling, thinking },
    },
    "Claude with a budget beside a body that turns thinking off": {
      keeps: either,
      listed: claudeWith({ thinking: { type: "disabled" } }),
      variant: "high",
      options: { ...sampling, thinking },
    },
    "Claude with a budget beside a body that only sets an effort": {
      keeps: ["thinking"],
      listed: claudeWith({ output_config: { effort: "high" } }),
      variant: "high",
      options: { ...sampling, thinking },
    },
    // A model that only a config names has no family and says nothing about a temperature.
    "Claude 4.8 by its id": {
      keeps: [],
      listed: { modelID: "us.anthropic.claude-opus-4-8-v1:0" },
      options: { ...sampling, thinking },
    },
    "a later Claude by its id": {
      keeps: [],
      listed: { modelID: "anthropic/claude-sonnet-5.6" },
      options: { ...sampling, thinking },
    },
    "Claude 4 by its id, with a date behind the version": {
      keeps: ["thinking"],
      listed: { modelID: "claude-opus-4-20250514" },
      options: { ...sampling, thinking },
    },
    "Claude 4.6 by an id without a point in its version": {
      keeps: ["thinking"],
      listed: { modelID: "claude-opus-46" },
      options: { ...sampling, thinking },
    },
    "Claude 4.8 by an id without a point in its version": {
      keeps: [],
      listed: { modelID: "claude-opus-48" },
      options: { ...sampling, thinking },
    },
    // An API can know a model by a name of the user's own. The config's key or the name on screen then
    // says which model it is.
    "Claude 4.8 behind an inference profile, by its key": {
      keeps: [],
      key: "anthropic-claude-opus-4.8",
      listed: inferenceProfile,
      options: { ...sampling, thinking },
    },
    "Claude 4.5 behind an inference profile, by its key": {
      keeps: ["thinking"],
      key: "anthropic-claude-sonnet-4.5",
      listed: inferenceProfile,
      options: { ...sampling, thinking },
    },
    // It may be one that refuses the budget, so it stays as unknown as its ARN leaves it.
    "Claude behind an inference profile, by a key without a version": {
      keeps: all,
      key: "claude-opus",
      listed: inferenceProfile,
      options: { ...sampling, thinking },
    },
    "Claude 4.8 behind an inference profile, by its name, as its key only has a context size": {
      keeps: [],
      key: "claude-opus-1m",
      listed: { ...inferenceProfile, name: "Claude Opus 4.8 (1M)" },
      options: { ...sampling, thinking },
    },
    "Claude 4.8 behind an alias, by its name": {
      keeps: [],
      listed: { modelID: "opus", name: "Claude Opus 4.8", package: nativePackage("anthropic") },
      options: { ...sampling, thinking },
    },
    "GPT-4 behind a deployment, by its key": {
      keeps: all,
      key: "gpt-4.1",
      listed: {
        modelID: "gpt-production",
        package: nativePackage("azure/responses"),
        variants: efforts,
      },
      options: { ...sampling, textVerbosity: "high" },
    },
    "GPT by its id": {
      keeps: [],
      listed: { modelID: "openai/gpt-6-luna", variants: efforts },
      options: sampling,
    },
    "GPT-4 by its id, at the efforts that the host gives every such model": {
      keeps: all,
      listed: { modelID: "gpt-4.1", package: nativePackage("openai"), variants: efforts },
      options: sampling,
    },
    "a fine-tuned GPT-4 by its id": {
      keeps: all,
      listed: {
        modelID: "ft:gpt-4.1-mini-2025-04-14:acme::x1",
        package: nativePackage("openai"),
        variants: efforts,
      },
      options: sampling,
    },
    "GPT-4, which takes one verbosity": {
      keeps: [],
      listed: { modelID: "openai/gpt-4.1" },
      options: { textVerbosity: "high" },
    },
    "Codex before 5.3, which takes one verbosity": {
      keeps: [],
      listed: { family: "gpt-codex", modelID: "gpt-5.2-codex" },
      options: { textVerbosity: "low" },
    },
    "Codex from 5.3 on": {
      keeps: ["textVerbosity"],
      listed: { family: "gpt-codex", modelID: "gpt-5.3-codex" },
      options: { textVerbosity: "low" },
    },
    "open-weight GPT by its id": {
      keeps: all,
      listed: { modelID: "openai/gpt-oss-120b", variants: efforts },
      ...high,
    },
    "another maker's model that is named after Claude": {
      keeps: ["temperature", "thinking", "topK", "topP"],
      listed: {
        modelID: "qwen3.5-27b-claude-4.8-opus-distilled",
        name: "Qwen3.5 27B Claude 4.8 Opus Distilled",
      },
      options: { ...sampling, thinking },
    },
    "Kimi that takes no temperature": {
      keeps: [],
      listed: { family: "kimi-pro", capabilities: fixed },
      options: sampling,
    },
    "Kimi on a server that takes a temperature": {
      keeps: all,
      listed: { family: "kimi" },
      options: sampling,
    },
    "Gemini at an effort": { keeps: all, listed: { ...gpt, family: "gemini-flash" }, ...high },
  };
  const kept = Object.entries(cases).map(async ([name, request]) => [
    name,
    await sentOptions(request),
  ]);
  expect(Object.fromEntries(await Promise.all(kept))).toEqual(
    Object.fromEntries(Object.entries(cases).map(([name, { keeps }]) => [name, keeps])),
  );
});

test("GPT and Grok get the closest effort below their agent's that the catalog offers", async () => {
  const gpt = { family: "gpt", package: nativePackage("azure/responses") };
  const azure = nativePackage("azure/chat");
  const grok = { family: "grok", package: nativePackage("xai") };
  const cases = [
    { asks: "xhigh", offers: ["low", "medium", "high", "xhigh"], gets: "xhigh" },
    { asks: "xhigh", offers: ["low", "medium", "high"], gets: "high" },
    { asks: "max", offers: ["none", "low", "medium", "high", "xhigh"], gets: "xhigh" },
    { asks: "minimal", offers: ["none", "low", "medium", "high"], gets: "none" },
    // It runs at its default.
    { asks: "medium", offers: ["high"], gets: undefined },
    // What GPT-6.3 Astra's variant `persistent` sets.
    { asks: "disabled", offers: ["low", "disabled"], gets: "disabled" },
    { asks: "disabled", offers: ["low", "high"], gets: undefined },
    // The catalog offers none for a model that refuses every effort, such as Grok 4.20.
    { asks: "low", offers: [], gets: undefined },
    { asks: "high", offers: [], gets: undefined, listed: grok },
    { asks: "high", offers: [], gets: undefined, listed: { ...grok, package: azure } },
    { asks: "high", offers: ["low", "medium", "high"], gets: "high", listed: grok },
    // DeepSeek on Azure takes one that the catalog doesn't offer.
    { asks: "high", offers: [], gets: "high", listed: { family: "deepseek", package: azure } },
    // The host gives a model that only a config names the efforts of any such model.
    {
      asks: "xhigh",
      offers: ["low", "medium", "high"],
      gets: "xhigh",
      listed: { family: undefined },
    },
    // Its servers may take any effort.
    {
      asks: "xhigh",
      offers: ["low", "medium", "high"],
      gets: "xhigh",
      listed: { package: nativePackage("openai-compatible") },
    },
  ];
  const sent = cases.map(async (request) => {
    const { asks, offers, listed } = request;
    const variants = offers.map((effort) => ({
      id: `at ${effort}`,
      settings: { reasoningEffort: effort },
    }));
    const { reasoningEffort } = await optionsAfter({
      listed: { ...gpt, ...listed, variants },
      options: { reasoningEffort: asks },
    });
    return { ...request, gets: reasoningEffort };
  });
  expect(await Promise.all(sent)).toEqual(cases);
});

test("no kind of request sends an option its API refuses, whether its agent or a hook sets it", async () => {
  // OpenAI's own API takes an output limit, but not the API of a ChatGPT plan.
  const sent = {
    "https://api.openai.com/v1": ["maxTokens", "other"],
    "https://chatgpt.com/backend-api/codex": ["other"],
  };
  const listed = {
    family: "gpt-luna",
    package: nativePackage("openai"),
    variants: [{ id: "high", settings: { reasoningEffort: "high" } }],
  };
  const setting: Hooks = {
    [LegacyHook.ChatParams]: async (_input, output) => {
      output.temperature = 0.2;
      output.maxOutputTokens = 1000;
      output.options["thinking"] = thinking;
      output.options["other"] = true;
    },
  };
  const { Context, Generate, Compaction } = NativeSessionHook;
  const options = { ...sampling, maxTokens: 1000, thinking, other: true };
  for (const kind of [Context, Generate, Compaction])
    for (const [baseURL, kept] of Object.entries(sent)) {
      const request = { listed, provider: { settings: { baseURL } }, variant: "high", kind };
      expect(await sentOptions({ ...request, options, hooks: {} }), kind).toEqual(kept);
      expect(await sentOptions({ ...request, options: {}, hooks: setting }), kind).toEqual(kept);
    }
});
