import type { AISDKHooks } from "@opencode/plugin/promise/aisdk";
import { Model, Plugin, Provider } from "@opencode/plugin";
import { assertNever } from "../../src/client/errors.js";
import { ReasoningEffort } from "../../src/enums.js";
import { NativeAiSdkHook, NativeSessionHook } from "../../src/hooks.js";

type LanguageModelV3 = NonNullable<AISDKHooks[typeof NativeAiSdkHook.Language]["language"]>;
type LanguageModelV3CallOptions = Parameters<LanguageModelV3["doGenerate"]>[0];
type LanguageModelV3GenerateResult = Awaited<ReturnType<LanguageModelV3["doGenerate"]>>;
type LanguageModelV3StreamPart =
  Awaited<ReturnType<LanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

export type Script = (
  request: LanguageModelV3CallOptions,
) => Promise<LanguageModelV3GenerateResult>;

export const testModel = { providerID: "omsago-test", id: "scripted" } as const;
export const gptModel = { providerID: testModel.providerID, id: "gpt-scripted" } as const;
/** OmO's think mode sets no variant for a model whose ID already ends in `-high`. */
export const highModel = { providerID: testModel.providerID, id: "scripted-high" } as const;
export const variantHeader = "x-omsago-variant";
/** A GPT-5 model OmO recognizes; its `high` and `xhigh` variants send that reasoning effort. */
export const effortModel = { providerID: testModel.providerID, id: "gpt-5.6-sol" } as const;

type VariantSettings = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** Variants named `names`; `settings` gives a named variant its own request settings. */
export function modelVariants(
  names: readonly string[],
  settings: VariantSettings = {},
): Model.Info["variants"] {
  return names.map((id) => ({
    id: Model.VariantID.make(id),
    headers: { [variantHeader]: id },
    ...(settings[id] === undefined ? {} : { settings: { ...settings[id] } }),
  }));
}

const efforts = [ReasoningEffort.High, ReasoningEffort.ExtraHigh] as const;
export const effortVariants = modelVariants(
  efforts,
  Object.fromEntries(efforts.map((level) => [level, { reasoningEffort: level }])),
);

export function answer(text: string): LanguageModelV3GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  };
}

export function aborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
      },
      { once: true },
    );
  });
}

/** Adds another model the scripted provider answers for. */
export async function addScriptedModel(
  context: Plugin.Context,
  id: string,
  variants: Model.Info["variants"] = [],
): Promise<() => Promise<void>> {
  const providerID = Provider.ID.make(testModel.providerID);
  const { dispose } = await context.provider.transform((editor) => {
    editor.models.set(providerID, [
      ...(editor.get(providerID)?.models.values() ?? []),
      {
        ...Model.Info.default(providerID, Model.ID.make(id)),
        package: "aisdk:omsago-test",
        variants,
      },
    ]);
  });
  return dispose;
}

/** OpenCode offers `patch` instead of `edit` and `write` only to a GPT model. */
export async function addGptModel(context: Plugin.Context): Promise<() => Promise<void>> {
  return await addScriptedModel(context, gptModel.id);
}

/** A provider for the scripted model; `settings` gives named variants their own request settings. */
export function scriptedProvider(
  script: Script,
  variants: readonly string[] = [],
  settings: VariantSettings = {},
): Plugin.Plugin {
  const providerID = Provider.ID.make(testModel.providerID);
  const modelID = Model.ID.make(testModel.id);
  const model: LanguageModelV3 = {
    specificationVersion: "v3",
    provider: testModel.providerID,
    modelId: testModel.id,
    supportedUrls: {},
    doGenerate: script,
    async doStream(request) {
      const result = await script(request);
      const parts: LanguageModelV3StreamPart[] = [
        { type: "stream-start", warnings: result.warnings },
      ];
      for (const [index, content] of result.content.entries()) {
        switch (content.type) {
          case "text": {
            const id = String(index);
            parts.push(
              { type: "text-start", id },
              { type: "text-delta", id, delta: content.text },
              { type: "text-end", id },
            );
            break;
          }
          case "tool-call":
            parts.push(content);
            break;
          case "file":
          case "reasoning":
          case "source":
          case "tool-approval-request":
          case "tool-result":
            throw new UnsupportedScriptContent(content.type);
          default:
            assertNever(content);
        }
      }
      parts.push({
        type: "finish",
        usage: result.usage,
        finishReason: result.finishReason,
      });
      return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
  return Plugin.define({
    id: "omsago-test-provider",
    async setup(context) {
      await context.provider.transform((editor) => {
        editor.add({
          info: {
            id: providerID,
            name: providerID,
            activation: "enabled",
            package: "aisdk:omsago-test",
          },
          models: [
            {
              ...Model.Info.default(providerID, modelID),
              package: "aisdk:omsago-test",
              variants: modelVariants(variants, settings),
            },
          ],
        });
      });
      await context.aisdk.hook(
        NativeAiSdkHook.Sdk,
        (event) => {
          event.sdk = { languageModel: () => model };
        },
        { providerID },
      );
      await context.aisdk.hook(
        NativeAiSdkHook.Language,
        (event) => {
          event.language = model;
        },
        { providerID },
      );
      await context.session.hook(NativeSessionHook.Title, (event) => {
        event.result = "omsago test";
      });
    },
  });
}

class UnsupportedScriptContent extends Error {
  readonly contentType: string;
  constructor(contentType: string) {
    super(`The scripted test provider cannot stream ${contentType}.`);
    this.name = "UnsupportedScriptContent";
    this.contentType = contentType;
  }
}
