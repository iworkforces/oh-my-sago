import type { ModelInfo } from "@opencode/client";
import type { SessionContext } from "@opencode/plugin/promise/session";
import type { Model } from "@opencode-ai/sdk";
import { ReasoningEffort } from "../enums.js";
import { isSettings } from "./model.js";

// OmO sets an agent's options for the model it configures, and then a category, a fallback or the
// user runs that agent on another one. OpenCode v1's provider packages left out what their API
// refuses. OpenCode 2 sends every option it is given, and one refused option fails the request.

type ModelRequest = Pick<SessionContext, "model" | "options">;

/**
 * Bedrock's own API serves every maker's models. It hands the model an option it has no parameter for,
 * and the model refuses it.
 */
const bedrock = "amazon-bedrock";
/** APIs that refuse an option they have no parameter for, by the host's packages that speak them. */
const apis = [
  {
    packages: [
      "openai",
      "openai/responses",
      "openai/chat",
      "azure/responses",
      "azure/chat",
      // GitHub Copilot.
      "openai-compatible-responses",
      "amazon-bedrock/mantle/responses",
    ],
    /** What a model on this API is taken for when neither the catalog nor its id names its maker. */
    family: "gpt",
    unknown: ["thinking"],
  },
  {
    packages: [
      "anthropic",
      "anthropic-compatible",
      "google-vertex/messages",
      "amazon-bedrock/mantle/messages",
    ],
    family: "claude",
    unknown: ["reasoningEffort", "textVerbosity"],
  },
  { packages: [bedrock], unknown: ["reasoningEffort", "textVerbosity"] },
  {
    packages: ["google", "google/interactions", "google-vertex", "google-vertex/gemini"],
    family: "gemini",
    unknown: ["reasoningEffort", "textVerbosity", "thinking"],
  },
  {
    packages: ["mistral", "google-vertex/mistral", "groq", "cerebras"],
    unknown: ["textVerbosity", "thinking"],
  },
];
const sampling = ["temperature", "topP", "topK"];
/** OpenAI's efforts, from the lowest up. */
const efforts: readonly unknown[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/**
 * The API of a ChatGPT plan. Unlike OpenAI's own, it takes no sampling options at any effort and no
 * output limit, so the host sends it none.
 */
const chatgpt = "https://chatgpt.com/";

/** GPT models that only take their default verbosity: before GPT-5, its chat model, Codex up to 5.2. */
const oneVerbosity = /^gpt-(?:[34]|5-chat|5(?:\.[12])?-codex)/;

/**
 * Claude's version in its maker's name: 4.8, or 4-8, or 48. A date can follow. A number below 3, or one
 * that goes on with a letter, is something else, such as the context size in `claude-opus-1m`.
 */
const claudeVersion = /^claude-(?:[a-z]+-)?([3-9])(?:[.-]?(\d{1,2}))?(?![a-z\d])/;

/**
 * The maker's name for a Claude or GPT, from all that a model is called: by its API, in the config and
 * on screen. A gateway, a cloud or fine-tuning puts something in front. A name of the user's own, such
 * as an Azure deployment's or a proxy's alias, may not say which model it is, but another one can. The
 * last two only count with a version: a Claude of any age can be behind `claude-opus`.
 */
function makersName(...called: readonly string[]): string {
  const names = called.map((name) => {
    const plain = name.toLowerCase().replaceAll(" ", "-");
    return /(?:^|[./:]-?|anthropic-+|openai-)((?:claude|gpt)-.*)$/.exec(plain)?.[1] ?? "";
  });
  const gptVersion = /^gpt-(?:oss|[3-9])/;
  const telling = names.find((name) => gptVersion.test(name) || claudeVersion.test(name));
  return telling ?? names[0] ?? "";
}

/**
 * Fills in what the catalog does not say of a model that only a config names: its family, and that a
 * Claude from 4.7 on takes no temperature. Its name tells, or else the API that serves it.
 */
function identify(
  model: ModelInfo,
  name: string,
  family = "",
): ModelInfo & { readonly family: string } {
  const version = claudeVersion.exec(name);
  const [major, minor] = [Number(version?.[1]), Number(version?.[2])];
  const adaptive = major > 4 || (major === 4 && minor >= 7);
  return {
    ...model,
    family: model.family ?? (name || family),
    capabilities: { ...model.capabilities, ...(adaptive ? { temperature: false } : {}) },
  };
}

/**
 * Whether settings turn reasoning on, or undefined when they say nothing about it under `keys`. Some
 * packages, such as Bedrock's, keep that further down.
 */
function reasoning(settings: unknown, keys: readonly string[]): boolean | undefined {
  if (!isSettings(settings)) return undefined;
  const said = keys.map((key) => settings[key]).find((value) => value !== undefined);
  if (isSettings(said))
    return (
      said["type"] !== "disabled" &&
      said["enabled"] !== false &&
      said["effort"] !== ReasoningEffort.None
    );
  if (said !== undefined) return said !== ReasoningEffort.None;
  return first(Object.values(settings), keys);
}

/** What the first of these settings to say something about reasoning says. */
function first(places: readonly unknown[], keys: readonly string[]): boolean | undefined {
  return places.map((place) => reasoning(place, keys)).find((on) => on !== undefined);
}

/**
 * Whether Claude refuses the token budget that OmO gives its agents to think with. Claude 4.7 and later,
 * the models that take no temperature either, only think adaptively. An older one takes no budget beside
 * another kind of thinking, and Bedrock's package adds it to what a variant has in the request body.
 */
function refusesBudget({ model: { variant }, options }: ModelRequest, model: ModelInfo): boolean {
  const { thinking } = options;
  if (!isSettings(thinking) || thinking["type"] !== "enabled") return false;
  const body = model.variants.find(({ id }) => id === variant)?.body;
  return model.capabilities.temperature === false || reasoning(body, ["thinking"]) !== undefined;
}

/**
 * An agent's options with the closest effort that the catalog offers for this GPT or Grok, its own or one
 * below, or without any when there is none. OmO steps an effort down too, but by what all models of a
 * generation take together: `gpt-5.1` for one refuses `xhigh`, and Grok 4.20 refuses every effort.
 */
function withOfferedEffort(
  options: ModelRequest["options"],
  { family = "", variants }: ModelInfo,
): ModelRequest["options"] {
  const { reasoningEffort: asked, ...others } = options;
  const offers = (effort: unknown): boolean =>
    variants.some(({ settings }) => settings?.["reasoningEffort"] === effort);
  if (asked === undefined || offers(asked) || !/^(?:gpt|grok)/.test(family)) return options;
  const lower = efforts.slice(0, Math.max(0, efforts.indexOf(asked))).findLast(offers);
  return lower === undefined ? others : { ...others, reasoningEffort: lower };
}

/**
 * The sampling options that a model refuses on this request.
 * - GPT, Claude and Kimi take none when the catalog says that the model takes no temperature. The host
 *   itself leaves out the temperature alone.
 * - GPT takes them at effort `none` alone. The open-weight models and those before GPT-5 always do.
 * - Claude takes no `top_p` beside a temperature. While it thinks it takes only a `top_p` of 0.95 or
 *   more: https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
 */
function refusedSampling(
  request: ModelRequest,
  model: ReturnType<typeof identify>,
): readonly string[] {
  const { family } = model;
  const gpt = /^gpt(?!-(?:oss|[34]))/.test(family);
  const kimi = family.startsWith("kimi");
  if (!gpt && !kimi && !family.startsWith("claude")) return [];
  if (model.capabilities.temperature === false) return sampling;
  if (kimi) return [];
  // Behind an OpenAI-compatible server, an effort is what makes Claude think.
  const keys = [...(gpt ? [] : ["thinking"]), "reasoningEffort", "reasoning_effort", "reasoning"];
  const { settings, body, variants } = model;
  const variant = variants.find(({ id }) => id === request.model.variant);
  const reasons = first([request.options, variant?.settings, variant?.body, settings, body], keys);
  if (gpt) {
    // A model with efforts to choose from reasons unless it is told not to.
    const byDefault = variants.some((entry) => first([entry.settings, entry.body], keys) === true);
    return (reasons ?? byDefault) ? sampling : [];
  }
  const { temperature, topP } = request.options;
  if (reasons !== true) return temperature === undefined ? [] : ["topP"];
  return topP !== undefined && topP >= 0.95 ? ["temperature", "topK"] : sampling;
}

/**
 * Takes the options that its model, or the API its model is served by, refuses out of a request, and
 * steps an effort down to one that is offered.
 */
export function dropRefusedOptions(
  request: ModelRequest,
  listed: ModelInfo,
  { id, npm, url }: Model["api"],
): void {
  const speaks = (name: string): boolean => npm === `@opencode/ai/providers/${name}`;
  const api = apis.find(({ packages }) => packages.some(speaks));
  const name = makersName(id, listed.id, listed.name);
  const model = identify(listed, name, api?.family);
  const drop = (refused: readonly string[]): void => {
    request.options = Object.fromEntries(
      Object.entries(request.options).filter(([key]) => !refused.includes(key)),
    );
  };
  drop(api?.unknown ?? []);
  if (oneVerbosity.test(name)) drop(["textVerbosity"]);
  // xAI ignores an option it doesn't know, but refuses an effort for a model that takes none.
  if (api?.family === "gpt" || speaks("xai"))
    request.options = withOfferedEffort(request.options, listed);
  // Of the models on Bedrock's own API, only Claude knows `thinking`.
  if (model.family.startsWith("claude") ? refusesBudget(request, model) : speaks(bedrock))
    drop(["thinking"]);
  // The options that are left say whether the model reasons.
  drop(url.startsWith(chatgpt) ? ["maxTokens", ...sampling] : refusedSampling(request, model));
}
