import assert from "node:assert/strict";
import type { Config } from "@opencode-ai/sdk";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { createClientBridge } from "../../../src/client/index.js";
import { registerAgents } from "../../../src/domains/agents.js";
import { LegacyEventType, PartKind, ReasoningEffort } from "../../../src/enums.js";
import { NativeSessionHook } from "../../../src/hooks.js";
import { qualification } from "../../../src/qualification.js";
import { publishNotices, toastHandlers, toastRpc } from "../../../src/toast.js";
import { scriptedProvider } from "../scripted-provider.js";
import { verifyClient } from "./contracts.js";
import { EventLog } from "./events.js";
import {
  ClientAgent,
  clientAgents,
  clientModel,
  clientVariants,
  tunedVariant,
  tunedVariantSettings,
} from "./model.js";
import { verifyRetryRecovery } from "./retry-recovery.js";
import {
  verifyLifecycle,
  verifyLocationScope,
  verifyStability,
  verifyStop,
  verifyTodoFailure,
} from "./stability.js";
import { verifySubagents } from "./subagents.js";
import { systemPrefix, systemProbe } from "./system.js";
import { toastProbe, toastPrompt } from "./toasts.js";
import { verifyRestoredTodos, verifyTodos } from "./todos.js";
import {
  recordContractWarnings,
  verifyHookSet,
  verifyNoticeStore,
  verifyRetainedWarnings,
} from "./warnings.js";
import { stopContinuation, verifyDispatch, verifyTurns } from "./turns.js";
import {
  type fixtureJson,
  observeChatMessage,
  observeChatParams,
  observeTunedHook,
  verifyAgentTuning,
  verifyChatParams,
  verifyHistoryModels,
  verifyLiveVariants,
} from "./variants.js";
import { registerSessions } from "../../../src/session/index.js";

const model = clientModel();
const provider = scriptedProvider(
  (request, response) => {
    observeChatParams(request);
    return model.script(request, response);
  },
  [...clientVariants, tunedVariant],
  { [tunedVariant]: tunedVariantSettings },
);
const tunedAgents: ReadonlySet<string> = new Set(Object.values(ClientAgent));

export default Plugin.define({
  id: "client-fixture",
  async setup(context) {
    await using scope = new AsyncDisposableStack();
    scope.defer(recordContractWarnings());
    const providerCleanup = await provider.setup(context);
    if (providerCleanup) scope.defer(providerCleanup);
    scope.use(model.observe(context));
    const toasts = await context.rpc.register(
      toastRpc,
      toastHandlers(() => ({
        ...qualification(context.app.version),
        unrouted: [],
        phase: "started",
      })),
    );
    scope.defer(toasts.dispose);
    scope.defer(publishNotices(toasts.events));
    const toastsProbe = toastProbe(toasts.events);
    // Bounds no fixture step outlasts, so a held idle ends only on the fixture's own notice.
    const bridge = createClientBridge(context, toastsProbe.emitter, {
      idleHold: { claimMs: 60_000, notifyMs: 60_000 },
    });
    scope.defer(bridge.close);
    scope.defer(
      (
        await context.session.hook(NativeSessionHook.Retry, (event) => {
          if (event.decision.retry)
            event.decision = { retry: true, delay: model.retryDelay(event.sessionID) };
        })
      ).dispose,
    );
    // The SDK types cannot express OmO's agent tuning fields.
    const tuned = await registerAgents(
      context,
      z.custom<Config>().parse({ agent: clientAgents }),
      [],
    );
    scope.defer(tuned.dispose);
    const report = (sessionID: string, result: z.output<typeof fixtureJson>) =>
      context.session.update({ sessionID, metadata: { "omsago.fixture": result } });
    await Bun.write(`${context.location.directory}/client.txt`, "client fixture content");
    const probe = systemProbe(context);
    scope.defer((await probe.tag()).dispose);
    scope.defer(
      await registerSessions(
        context,
        {
          async "chat.message"(input, output) {
            observeChatMessage(input, output.message);
            observeTunedHook(input.sessionID, {
              hook: "chat.message",
              agent: input.agent,
              model: input.model,
              variant: input.variant,
            });
            for (const part of output.parts) {
              if (part.type !== PartKind.Text) continue;
              if (part.text.startsWith("/stop-continuation")) {
                stopContinuation(context.location.directory, input.sessionID);
                if (part.text.includes("CLIENT_STOP_FAILS"))
                  throw new Error("fixture stop hook failure");
              }
              if (part.text.includes(toastPrompt)) toastsProbe.request(bridge.input.client);
              if (
                part.text.includes("CLIENT_THINK") &&
                (!("variant" in output.message) || output.message.variant === undefined)
              )
                Object.assign(output.message, { variant: ReasoningEffort.High });
              if (part.text.includes("CLIENT_UNKNOWN_MODEL")) {
                const location = { directory: context.location.directory };
                const agents = (await context.agent.list({ location })).data;
                const other = agents.find((agent) => agent.id !== input.agent);
                if (other !== undefined) output.message.agent = other.id;
                output.message.model = { providerID: "omsago-test", modelID: "missing" };
              }
              part.text += " chat hook";
            }
          },
          async "experimental.chat.system.transform"({ model: systemModel }, output) {
            systemModel.options["fixtureSystemOnly"] = true;
            output.system.unshift(systemPrefix);
            output.system.push("system hook");
          },
          async "experimental.chat.messages.transform"(_input, output) {
            for (const message of output.messages)
              for (const part of message.parts)
                if (part.type === PartKind.Text) part.text += " messages hook";
          },
          async "chat.params"({ sessionID, agent, message, model: paramsModel }, output) {
            assert.equal(paramsModel.options["fixtureSystemOnly"], undefined);
            if (tunedAgents.has(agent)) {
              observeTunedHook(sessionID, {
                hook: "chat.params",
                agent,
                model: message.model,
                temperature: output.temperature,
                topP: output.topP,
                maxOutputTokens: output.maxOutputTokens,
                options: output.options,
              });
              return;
            }
            const paramsProbe: unknown = output.options["paramsProbe"];
            if (paramsProbe === "delete" || paramsProbe === "replace") {
              Reflect.deleteProperty(output, "temperature" satisfies keyof typeof output);
              Reflect.deleteProperty(output, "topP" satisfies keyof typeof output);
              Reflect.deleteProperty(output, "topK" satisfies keyof typeof output);
              delete output.options["paramsProbe"];
              delete output.options["reasoningEffort"];
              if (paramsProbe === "replace") {
                output.options = { fixtureReplacement: true };
                Object.assign(message, { variant: ReasoningEffort.ExtraHigh });
              } else {
                Reflect.deleteProperty(message, "variant");
              }
              return;
            }
            output.temperature = 0.25;
            if ("variant" in message && typeof message.variant === "string")
              output.options["reasoningEffort"] = message.variant;
          },
          async "experimental.session.compacting"(_input, output) {
            output.context.push("omsago_COMPACTION_CONTEXT");
          },
        },
        bridge.sessionState,
        bridge.observer,
        tuned.tuning,
        // OmO's rewrite counts as enabled, so the host's todowrite description reads as drift.
        new Set(),
      ),
    );
    scope.defer((await probe.check()).dispose);
    scope.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: "fixture-client-contracts",
            async execute(event) {
              const session = await context.session.get({ sessionID: event.sessionID });
              await verifyChatParams(context, bridge, model);
              const agentTuning = await verifyAgentTuning(context, bridge, tuned.tuning);
              const result = await verifyClient({ context, bridge, session });
              const toastSessions = await toastsProbe.verify(context, bridge.input.client);
              const turns = await verifyTurns(context, bridge, model);
              await verifyHookSet(context);
              const stability = await verifyStability(context, bridge);
              const stop = await verifyStop(context, bridge);
              const lifecycle = await verifyLifecycle(context, bridge, model);
              const locationScope = await verifyLocationScope(context, bridge);
              const retryRecovery = await verifyRetryRecovery(context, model);
              const subagents = await verifySubagents(context, model);
              await verifyLiveVariants(context, bridge, model);
              await verifyDispatch(context, bridge);
              await verifyHistoryModels(context, bridge);
              // Before the retained warnings check, which sees the store the probe leaves.
              const noticeStore = await verifyNoticeStore(context);
              await report(event.sessionID, {
                ...result,
                toastSessions,
                ...turns,
                ...stability,
                ...stop,
                ...lifecycle,
                locationScope,
                ...noticeStore,
                retainedNotices: await verifyRetainedWarnings(context),
                retryRecovery,
                subagents,
                systemMetadata: probe.verify(),
                agentTuning,
              });
            },
          });
          editor.add({
            name: "fixture-client-todos",
            async execute(event) {
              const todoSession = await verifyTodos(context, bridge);
              const todoFailure = await verifyTodoFailure(context, bridge);
              await report(event.sessionID, { todos: "passed", todoFailure, todoSession });
            },
          });
          const forks = new EventLog();
          editor.add({
            name: "fixture-client-fork",
            async execute(event) {
              const id = event.prompt.text.trim();
              if (id === "") await bridge.start(forks.sink, { notices: false });
              else {
                // This command's new session follows the fork on the same live feed.
                await forks.until(
                  (next) =>
                    next.type === LegacyEventType.SessionCreated &&
                    next.properties.info.id === event.sessionID,
                  "the session created after the fork",
                );
                await bridge.stop();
                const announcements = forks
                  .since(0)
                  .flatMap((next) =>
                    next.type === LegacyEventType.SessionCreated && next.properties.info.id === id
                      ? [next.properties.info.parentID]
                      : [],
                  );
                assert.deepEqual(announcements, [undefined], "expected exactly one non-task fork");
                assert.deepEqual(forks.since(0, id), [], "copied history was replayed");
              }
              await report(event.sessionID, { fork: "passed" });
            },
          });
          editor.add({
            name: "fixture-client-todo-read",
            async execute(event) {
              await verifyRestoredTodos(bridge, event.prompt.text.trim());
              await report(event.sessionID, { restart: "passed" });
            },
          });
        })
      ).dispose,
    );
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
