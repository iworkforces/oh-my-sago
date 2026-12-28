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
  /** What it lists of the model's provider. */
  readonly provider?: object;
  readonly variant?: string;
  /** The options of the request's agent. */
  readonly options: object;
  readonly kind?: string;
  readonly hooks?: Hooks;
}

/** The names of the options a request has once its hooks are done with it. */
async function sentOptions(request: RequestCase) {
  const { listed, provider, variant, options, kind, hooks } = request;
  const { run } = await sessionHooks([user("first", 2)], {
    listed,
    provider,
    tuning: new Map([["build", options]]),
    ...(hooks === undefined ? {} : { hooks }),
  });
  const event = {
    sessionID,
    agent: "build",
    model: { ...model, variant },
    system: [],
    messages: [],
    options: {},
    tools: {},
  };
  await run(kind ?? NativeSessionHook.Context, event);
  return Object.keys(event.options).sort();
}

const nativePackage = (name: string): string => `@opencode/ai/providers/${name}`;
const thinking = { type: "enabled", budgetTokens: 2048 };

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
  const options = { other: true, textVerbosity: "high", thinking };
  const known: Record<string, readonly string[]> = {
    openai: ["other", "textVerbosity"],
    "openai/responses": ["other", "textVerbosity"],
    "openai/chat": ["other", "textVerbosity"],
    "azure/responses": ["other", "textVerbosity"],
    "azure/chat": ["other", "textVerbosity"],
    "openai-compatible-responses": ["other", "textVerbosity"],
    anthropic: ["other", "thinking"],
    "anthropic-compatible": ["other", "thinking"],
    google: ["other"],
    "google-vertex/gemini": ["other"],
    // One package for the APIs of two makers, and servers that may take anything.
    "google-vertex": Object.keys(options),
    "amazon-bedrock": Object.keys(options),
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
  // A model that names no package goes through its provider's.
  const provider = { package: nativePackage("openai") };
  expect(await sentOptions({ listed: {}, provider, options })).toEqual(["other", "textVerbosity"]);
});
