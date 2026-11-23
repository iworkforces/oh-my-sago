import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import type { ClientBridge } from "../../../src/client/index.js";
import {
  ContentKind,
  PartKind,
  ReasoningEffort,
  RecordType,
  ToolStateStatus,
} from "../../../src/enums.js";
import { testModel } from "../scripted-provider.js";
import type { ClientModel } from "./model.js";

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
