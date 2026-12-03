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

/** What a script can tell the host about the response while it still works out the answer. */
export interface ScriptResponse {
  /**
   * Streams the answer's first text part now, as a provider that has started responding does.
   * OpenCode 2.4.4 records a step when the first content part arrives, not when it dispatches the
   * call. A script that fails after this fails the stream, not the call.
   */
  begin(): void;
}

export type Script = (
  request: LanguageModelV3CallOptions,
) => Promise<LanguageModelV3GenerateResult>;

/** A script that also controls the response it streams. */
export type StreamScript = (
  request: LanguageModelV3CallOptions,
  response: ScriptResponse,
) => Promise<LanguageModelV3GenerateResult>;

export const testModel = { providerID: "omsago-test", id: "scripted" } as const;
export const gptModel = { providerID: testModel.providerID, id: "gpt-scripted" } as const;
/** OmO's think mode sets no variant for a model whose ID already ends in `-high`. */
export const highModel = { providerID: testModel.providerID, id: "scripted-high" } as const;
export const variantHeader = "x-omsago-variant";
/** The header OpenCode names a provider request's session in. */
export const sessionHeader = "x-opencode-session-id";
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

/** The stream parts of an answer, without the ones `begin` already streamed. */
function streamParts(
  result: LanguageModelV3GenerateResult,
  begun: boolean,
): LanguageModelV3StreamPart[] {
  const parts: LanguageModelV3StreamPart[] = begun
    ? []
    : [{ type: "stream-start", warnings: result.warnings }];
  // `begin` opened text part 0: a text answer continues it, any other answer closes it empty.
  if (begun && result.content[0]?.type !== "text") parts.push({ type: "text-end", id: "0" });
  for (const [index, content] of result.content.entries()) {
    switch (content.type) {
      case "text": {
        const id = String(index);
        if (!begun || index !== 0) parts.push({ type: "text-start", id });
        parts.push({ type: "text-delta", id, delta: content.text }, { type: "text-end", id });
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
  parts.push({ type: "finish", usage: result.usage, finishReason: result.finishReason });
  return parts;
}

/**
 * The stream of an answer that `begin` started: it opens text part 0 now and takes the rest of the
 * answer from the script. An abort or a failing script errors the stream, as a connection that
 * dies mid-response does, so the host sees a failed step and not a finished empty one.
 */
function openStream(
  answering: Promise<LanguageModelV3GenerateResult>,
  signal: AbortSignal | undefined,
): ReadableStream<LanguageModelV3StreamPart> {
  let detach = (): void => undefined;
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      let live = true;
      const fail = (error: unknown): void => {
        if (!live) return;
        detach();
        controller.error(error);
      };
      const finish = (result: LanguageModelV3GenerateResult): void => {
        if (!live) return;
        detach();
        try {
          for (const part of streamParts(result, true)) controller.enqueue(part);
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      };
      const abort = (): void => {
        fail(signal?.reason);
      };
      detach = (): void => {
        live = false;
        signal?.removeEventListener("abort", abort);
      };
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "0" });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted === true) abort();
      answering.then(finish, fail);
    },
    cancel() {
      detach();
    },
  });
}

/** A provider for the scripted model; `settings` gives named variants their own request settings. */
export function scriptedProvider(
  script: StreamScript,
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
    doGenerate: (request) => script(request, { begin: () => undefined }),
    async doStream(request) {
      let begun = false;
      const opening = Promise.withResolvers<void>();
      const answering = script(request, {
        begin() {
          begun = true;
          opening.resolve();
        },
      });
      await Promise.race([answering, opening.promise]);
      if (begun) return { stream: openStream(answering, request.abortSignal) };
      const parts = streamParts(await answering, false);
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
