import type { GenerationOptionsFields } from "@opencode/ai/effect";
import { Model, type Plugin } from "@opencode/plugin";
import type { SessionContext, SessionRequest } from "@opencode/plugin/promise/session";
import type { Hooks } from "@opencode-ai/plugin";
import type { HookName } from "oh-my-opencode";
import type { ClientSessionState, Turn } from "../client/state.js";
import type { AgentTuning } from "../domains/agents.js";
import type { LegacyObserver } from "../domains/tools.js";
import { forSession } from "../client/toast-session.js";
import { driftedContract } from "../drift.js";
import { ContentKind, NativeTool, SessionRequestKind } from "../enums.js";
import { LegacyHook, NativeSessionHook } from "../hooks.js";
import {
  offersVariant,
  requestContext,
  requestHistory,
  requestModel,
  type RequestedModel,
  seedAgentOptions,
  selectsVariant,
} from "./model.js";
import { restrictOmoToolPrompt } from "./omo-tool-prompt.js";
import { stripPromptMarkers } from "./markers.js";
import { cleanInternalPrompts, transformMessages } from "./messages.js";
import { transformPrompt } from "./prompt.js";
import { dropRefusedOptions } from "./refused-options.js";
import { finishFileProvenance } from "../prompt-files.js";
import { promptImageNormalizer } from "./prompt-image.js";

type SystemPart = SessionRequest["system"][number];

const generationKey = {
  temperature: "temperature",
  topP: "topP",
  topK: "topK",
  maxTokens: "maxTokens",
  frequencyPenalty: "frequencyPenalty",
  presencePenalty: "presencePenalty",
  seed: "seed",
  stop: "stop",
} as const satisfies { readonly [Key in keyof GenerationOptionsFields]-?: Key };
const generationKeys = new Set<string>(Object.values(generationKey));

/** Legacy plugins run a prompt that starts with a command's slash name, outside code, as it. */
const slashCommand = /^\/([a-zA-Z@][\w.:@/-]*)/;
const codeBlock = /```[\s\S]*?```/g;

/** OmO's hook that replaces todowrite's description with its own pinned text. */
export const todoDescriptionHook: HookName = "todo-description-override";
/** Corrections to OmO's pinned todowrite description, each replacing a passage of that text. */
const todoCorrections = [
  [
    "\n- `priority`: string, one of `high`, `medium`, `low`\n\n" +
      "`priority` is a string field. Never send numeric priorities such as `0`, `1`, `2`, or labels such as `P0`, `P1`, `P2`.",
    "",
  ],
  [
    "One in_progress at a time. Complete it before starting the next.",
    "Send the full list on every call. Mark items in_progress only when they start. Independent work may have multiple in_progress items; keep queued or blocked items pending.",
  ],
] as const;

const parallelTodoPolicy = [
  "For parallel work, this Todo policy supersedes OmO's generic one-in-progress rule in agent, ultrawork, and task-tool guidance. Follow explicit user instructions about Todo tracking.",
  "At parallel launch, publish one full todowrite snapshot. Mark only items that actually start as in_progress; multiple independently started items may be in_progress. Keep queued or blocked items pending. Publish the full list immediately at each later actual start and each known completion, without waiting for siblings. Preserve all other items and their statuses.",
  "If you track this work with task_create or task_update, also publish todowrite at these checkpoints. Do not assume the task tools update the native Todo list.",
].join("\n");

/** Gives each unchanged text its original part, using each part at most once; new text is plain. */
function systemParts(original: readonly SystemPart[], texts: readonly string[]): SystemPart[] {
  const unused = [...original];
  return texts.map((text) => {
    const index = unused.findIndex((part) => part.text === text);
    const [part] = index === -1 ? [] : unused.splice(index, 1);
    return part ?? { type: ContentKind.Text, text };
  });
}

export async function registerSessions(
  context: Plugin.Context,
  hooks: Hooks,
  state: ClientSessionState,
  observer: LegacyObserver,
  tuning: AgentTuning,
  disabledHooks: ReadonlySet<string>,
): Promise<() => Promise<void>> {
  // A passage missing from OmO's own description means OmO changed it; nothing replaced it otherwise.
  const pinnedTodo = !disabledHooks.has(todoDescriptionHook);
  await using stack = new AsyncDisposableStack();
  const request = async (
    event: SessionRequest,
    tools?: SessionContext["tools"],
    selection?: RequestedModel,
  ): Promise<void> => {
    let system = event.system;
    const systemTransformKey = LegacyHook.SystemTransform;
    if (hooks[systemTransformKey] !== undefined) {
      const output = { system: event.system.map((part) => part.text) };
      const { model } = selection ?? (await requestModel(context, event.model));
      await hooks[systemTransformKey](
        { sessionID: event.sessionID, model: structuredClone(model) },
        output,
      );
      const offered = new Set(Object.keys(tools ?? {}));
      system = systemParts(
        event.system,
        output.system.map((text) => restrictOmoToolPrompt(text, offered)),
      );
    }
    // transformMessages assigns event.messages only after its hook and repair succeed, so a failure
    // in either transform leaves the request as the host built it.
    await transformMessages(event, hooks);
    event.messages = cleanInternalPrompts(event.sessionID, event.messages);
    event.system = system;
  };
  stack.defer(
    (
      await context.session.hook(NativeSessionHook.Prompt, (event) => {
        const normalizeImage = promptImageNormalizer(context.app.version);
        return forSession(event.sessionID, async () => {
          const command = slashCommand.exec(event.prompt.text.replace(codeBlock, "").trim())?.[1];
          const since = Date.now();
          const provenance = await transformPrompt(context, event, hooks, state).finally(() => {
            if (command !== undefined) observer.command(event.sessionID, command, since);
          });
          stripPromptMarkers(event);
          await finishFileProvenance(event, provenance, normalizeImage);
        });
      })
    ).dispose,
  );
  stack.defer(
    (
      await context.session.hook(NativeSessionHook.ModelResolve, async (event) => {
        if (event.kind !== SessionRequestKind.Primary) return;
        const { sessionID } = event;
        // The host resolves the model right before it reads the history it sends, so this one read
        // also names the message the whole request answers.
        const variant = await state.variant(sessionID, () => requestHistory(context, sessionID));
        const carried = event.model.variant;
        // A turn's variant override must not outlive it through the model the host carries over.
        if (
          variant === undefined &&
          carried !== undefined &&
          !(await selectsVariant(context, sessionID, event.agent, event.model, carried))
        ) {
          event.model = Model.Ref.make({ providerID: event.model.providerID, id: event.model.id });
          return;
        }
        if (
          variant === undefined ||
          variant === event.model.variant ||
          !(await offersVariant(context, event.model, variant))
        )
          return;
        event.model = Model.Ref.make({
          providerID: event.model.providerID,
          id: event.model.id,
          variant: Model.VariantID.make(variant),
        });
      })
    ).dispose,
  );
  const primary = async (event: SessionContext, turn?: Turn): Promise<void> => {
    const selection = await requestModel(context, event.model);
    const { listed, model } = selection;
    if (listed !== undefined) seedAgentOptions(event, listed, tuning);
    state.apply(event, turn);
    await request(event, event.tools, selection);
    const chatParamsKey = LegacyHook.ChatParams;
    if (hooks[chatParamsKey] !== undefined) {
      const input = await requestContext(context, event, { selection, message: turn?.message });
      // The headers hook gets an input of its own, as the params hook may change this one.
      if (turn !== undefined) state.keepInput(event.sessionID, structuredClone(input));
      const { temperature, topP, topK, maxTokens, ...rest } = event.options;
      const entries = Object.entries(rest);
      const output = {
        temperature: temperature ?? 1,
        topP: topP ?? 1,
        topK: topK ?? 0,
        maxOutputTokens: maxTokens,
        options: Object.fromEntries(entries.filter(([key]) => !generationKeys.has(key))),
      } satisfies Parameters<NonNullable<Hooks[typeof LegacyHook.ChatParams]>>[1];
      await hooks[chatParamsKey](input, output);
      // Native model and variant defaults were resolved before this hook and are not writable here.
      const options: SessionRequest["options"] = Object.fromEntries([
        ...entries.filter(([key]) => generationKeys.has(key)),
        ...Object.entries(output.options).filter(([key]) => !generationKeys.has(key)),
      ]);
      if (
        Object.hasOwn(output, generationKey.temperature) &&
        (temperature !== undefined || output.temperature !== 1)
      )
        options.temperature = output.temperature;
      if (Object.hasOwn(output, generationKey.topP) && (topP !== undefined || output.topP !== 1))
        options.topP = output.topP;
      if (Object.hasOwn(output, generationKey.topK) && (topK !== undefined || output.topK !== 0))
        options.topK = output.topK;
      if (output.maxOutputTokens !== undefined) options.maxTokens = output.maxOutputTokens;
      event.options = options;
    }
    if (listed !== undefined) dropRefusedOptions(event, listed, model.api);
  };
  // Only a primary request's own `context` hook takes the turn its model resolution recorded.
  stack.defer(
    (
      await context.session.hook(NativeSessionHook.Context, (event) =>
        forSession(event.sessionID, async () => {
          await primary(event, state.take(event.sessionID));
          const todo = event.tools[NativeTool.TodoWrite];
          if (todo === undefined) return;
          // Correct the pinned OmO description on this request only; compaction also sees the tool.
          for (const [passage, correction] of todoCorrections) {
            if (todo.description.includes(passage))
              todo.description = todo.description.replace(passage, correction);
            else if (pinnedTodo) driftedContract("todowrite description", { missing: passage });
          }
          event.system.push({ type: ContentKind.Text, text: parallelTodoPolicy });
        }),
      )
    ).dispose,
  );
  stack.defer(
    (
      await context.session.hook(NativeSessionHook.Generate, (event) =>
        forSession(event.sessionID, () => primary(event)),
      )
    ).dispose,
  );
  stack.defer(
    (
      await context.session.hook(NativeSessionHook.Title, (event) =>
        forSession(event.sessionID, async () => {
          await request(event);
        }),
      )
    ).dispose,
  );
  stack.defer(
    (
      await context.session.hook(NativeSessionHook.Compaction, (event) =>
        forSession(event.sessionID, async () => {
          await primary(event);
          const output: Parameters<NonNullable<Hooks[typeof LegacyHook.SessionCompacting]>>[1] = {
            context: [],
          };
          await hooks[LegacyHook.SessionCompacting]?.({ sessionID: event.sessionID }, output);
          if (output.prompt !== undefined)
            event.system = [{ type: ContentKind.Text, text: output.prompt }];
          event.system.push(...output.context.map((text) => ({ type: ContentKind.Text, text })));
        }),
      )
    ).dispose,
  );
  stack.defer(
    (
      await context.session.hook(NativeSessionHook.ModelRequest, async (event) => {
        const headers = hooks[LegacyHook.ChatHeaders];
        if (headers === undefined) return;
        const output = { headers: { ...event.headers } };
        const prepared =
          event.kind === SessionRequestKind.Primary ? state.takeInput(event.sessionID) : undefined;
        const input = prepared ?? (await requestContext(context, event));
        await forSession(event.sessionID, () => headers(input, output));
        event.headers = output.headers;
      })
    ).dispose,
  );
  const owned = stack.move();
  return () => owned.disposeAsync();
}
