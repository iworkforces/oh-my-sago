import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import { applySwitch } from "../../../src/session/model.js";
import type { ClientBridge } from "../../../src/client/index.js";
import {
  ContentKind,
  PartKind,
  ReasoningEffort,
  RecordType,
  ToolStateStatus,
} from "../../../src/enums.js";
import { type Script, testModel, variantHeader } from "../scripted-provider.js";
import type { ClientModel } from "./model.js";

type CallOptions = Parameters<Script>[0];
const paramsRequests = new Map<string, CallOptions[]>();

export function observeChatParams(request: CallOptions): void {
  const sessionID = request.headers?.["x-opencode-session-id"];
  if (sessionID !== undefined) paramsRequests.get(sessionID)?.push(request);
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
