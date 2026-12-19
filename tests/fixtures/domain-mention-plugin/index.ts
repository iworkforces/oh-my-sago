import assert from "node:assert/strict";
import type { Hooks } from "@opencode-ai/plugin";
import { Plugin } from "@opencode/plugin";
import { Session } from "@opencode/schema/session";
import { createClientBridge } from "../../../src/client/index.js";
import { registerDomains } from "../../../src/domains/index.js";
import { AgentMode, ContentKind, MessageRole, PartKind } from "../../../src/enums.js";
import { LegacyHook } from "../../../src/hooks.js";
import { registerSessions, todoDescriptionHook } from "../../../src/session/index.js";
import { qualification } from "../../../src/qualification.js";
import { toastHandlers, toastRpc } from "../../../src/toast.js";
import {
  annotationCases,
  annotationSecret,
  ignoredHookText,
  ignoredInputText,
  instructionID,
  rewritePrefix,
  rewrittenID,
} from "../mention-annotation-cases.js";
import { expert, marker, sdkCases } from "../mention-cases.js";
import {
  commandBefore,
  commandCases,
  commandConfig,
  commandTextConfig,
  mentionSkillInfo,
} from "../mention-command-cases.js";
import { alternateModel, flowCommands } from "../mention-command-flow.js";
import { consumeGoalMarker } from "../mention-command-goal.js";
import {
  rejectMalformedAnnotations,
  verifyNoticeAnnotationAdmission,
} from "../mention-annotation-probes.js";
import { mentionObservations, readParts, reply } from "../mention-observations.js";
import {
  editProvenanceParts,
  legacyFileMime,
  provenanceCases,
  staleText,
} from "../mention-provenance-cases.js";
import { addScriptedModel, answer, scriptedProvider, testModel } from "../scripted-provider.js";
import {
  nativeSourceReview,
  nativeEditReview,
  provenanceReviewCases,
} from "../mention-provenance-review-cases.js";

const providerTexts = new Set<string>();
const provider = scriptedProvider(async (request) => {
  const payload = JSON.stringify(request.prompt);
  for (const hidden of [
    marker,
    annotationSecret,
    "compaction_continue",
    ignoredInputText,
    ignoredHookText,
    legacyFileMime,
  ])
    assert.ok(
      !payload.includes(hidden),
      `hidden prompt annotation or text reached the provider: ${hidden}`,
    );
  for (const message of request.prompt) {
    if (message.role !== MessageRole.User) continue;
    for (const part of message.content) {
      if (part.type === ContentKind.Text) providerTexts.add(part.text);
    }
  }
  return answer(reply);
});

export default Plugin.define({
  id: "domain-mention-fixture",
  async setup(context) {
    await using scope = new AsyncDisposableStack();
    const bridges = scope.use(new AsyncDisposableStack());
    const providerCleanup = await provider.setup(context);
    if (providerCleanup) scope.defer(providerCleanup);
    scope.defer(await addScriptedModel(context, alternateModel));
    const toasts = await context.rpc.register(
      toastRpc,
      toastHandlers(() => ({
        ...qualification(context.app.version),
        unrouted: [],
        phase: "started",
      })),
    );
    scope.defer(toasts.dispose);
    const bridge = createClientBridge(context, toasts.events, { successorMs: 0 });
    bridges.defer(bridge.close);
    const observations = mentionObservations(context, bridge, providerTexts);
    const directory = context.location.directory;
    scope.defer(
      (
        await context.skill.transform((editor) => {
          editor.add(mentionSkillInfo(directory));
        })
      ).dispose,
    );
    const hooks: Hooks = {
      "command.execute.before": commandBefore,
      async "chat.message"(input, output) {
        observations.hook.set(input.sessionID, structuredClone(output.parts));
        consumeGoalMarker(output.parts);
        const provenance = editProvenanceParts(output.parts, directory);
        if (provenance !== undefined) {
          output.parts = provenance;
          observations.accepted.set(input.sessionID, structuredClone(provenance));
          return;
        }
        const continuation = output.parts.find((part) => part.id === rewrittenID);
        if (continuation?.type === PartKind.Text) {
          const instruction = output.parts.find((part) => part.id === instructionID);
          const ignored = output.parts.find(
            (part) => part.type === PartKind.Text && part.ignored === true,
          );
          assert.ok(instruction && ignored);
          continuation.metadata = { ...continuation.metadata, rewritten: true };
          const { sessionID, messageID } = continuation;
          output.parts = [
            { sessionID, messageID, id: "", type: PartKind.Text, text: rewritePrefix },
            instruction,
            continuation,
            ignored,
            {
              sessionID,
              messageID,
              id: "ignored-output",
              type: PartKind.Text,
              text: ignoredHookText,
              ignored: true,
              time: { start: 77, end: 80 },
            },
            ...output.parts.filter((part) => part.type !== PartKind.Text),
          ];
          return;
        }
        const text = output.parts.find((part) => part.type === PartKind.Text);
        if (text?.type !== PartKind.Text) return;
        if (text.text.startsWith("Review: ")) {
          const firstInline = output.parts.find(
            (part) => part.type === PartKind.File && part.filename === "inline.txt",
          );
          assert.ok(firstInline);
          output.parts = output.parts.filter((part) => part.id !== firstInline.id);
        }
        if (!text.text.startsWith("SDK hook edits")) return;
        text.text = text.text.replace("@edit.txt", "[redacted]");
        // The last attached part has the same URL and display name as an earlier part.
        output.parts.pop();
      },
    };
    const domains = await registerDomains(
      context,
      hooks,
      {
        command: { ...commandConfig, ...commandTextConfig("bridge") },
        agent: { [expert]: { mode: AgentMode.Subagent, prompt: "Mention fixture subagent" } },
      },
      bridge.observer,
    );
    scope.defer(domains.dispose);
    scope.defer((await context.session.hook("prompt", nativeSourceReview)).dispose);
    // These hooks leave todowrite's description as the host's, as with OmO's rewrite disabled.
    scope.defer(
      await registerSessions(
        context,
        hooks,
        bridge.sessionState,
        bridge.observer,
        domains.tuning,
        new Set([todoDescriptionHook]),
      ),
    );
    scope.defer(
      (
        await context.session.hook("prompt", (event) => {
          if (event.prompt.text === staleText) event.prompt.files?.reverse();
          nativeEditReview(event);
        })
      ).dispose,
    );
    await bridge.start(observations.sink, { notices: false });
    scope.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: "fixture-mention-sdk",
            async execute() {
              const { client } = bridge.input;
              const probe = await client.session.create({
                body: { title: "annotation admission" },
                signal: AbortSignal.timeout(10_000),
              });
              assert.ok(probe.data, JSON.stringify(probe.error));
              const probeSession = Session.ID.make(probe.data.id);
              await rejectMalformedAnnotations(context, client, probeSession);
              const annotated = [];
              for (const scenario of [
                ...sdkCases(directory),
                ...annotationCases(directory),
                ...provenanceCases(directory),
                ...provenanceReviewCases(directory),
              ]) {
                const signal = AbortSignal.timeout(10_000);
                const created = await client.session.create({
                  body: { title: scenario.method },
                  signal,
                });
                assert.ok(created.data, JSON.stringify(created.error));
                const id = created.data.id;
                const body = {
                  parts: scenario.parts,
                  ...(scenario.messageID === undefined ? {} : { messageID: scenario.messageID }),
                  model: { providerID: testModel.providerID, modelID: testModel.id },
                };
                if (scenario.method === "prompt") {
                  const result = await client.session.prompt({ path: { id }, body, signal });
                  assert.ok(result.data, JSON.stringify(result.error));
                  assert.equal(result.data.info.role, "assistant");
                  assert.ok(
                    result.data.parts.some((part) => part.type === "text" && part.text === reply),
                  );
                } else {
                  const result = await client.session.promptAsync({ path: { id }, body, signal });
                  assert.equal(result.response.status, 204, JSON.stringify(result.error));
                  assert.equal(await result.response.text(), "");
                }
                const readback = await observations.verify(Session.ID.make(id), scenario.expected);
                if (
                  scenario.expected.legacy.parts !== undefined ||
                  scenario.expected.provenance === true
                )
                  annotated.push(readback);
              }
              const chatMessage = hooks[LegacyHook.ChatMessage];
              delete hooks[LegacyHook.ChatMessage];
              try {
                await verifyNoticeAnnotationAdmission(context, client, probeSession);
              } finally {
                if (chatMessage !== undefined) hooks[LegacyHook.ChatMessage] = chatMessage;
              }
              await bridge.close();
              const reopened = createClientBridge(context, toasts.events, { successorMs: 0 });
              bridges.defer(reopened.close);
              await reopened.start(observations.sink, { notices: false });
              for (const { identity, parts } of annotated)
                assert.deepEqual(
                  await readParts(reopened.input.client, identity, AbortSignal.timeout(10_000)),
                  parts,
                  "the reopened bridge must read back the original emitted parts",
                );
            },
          });
          editor.add({
            name: "fixture-mention-check",
            async execute({ prompt, sessionID }) {
              const scenario = commandCases(directory).find(({ name }) => name === prompt.text);
              assert.ok(scenario, `unknown mention case ${prompt.text}`);
              await observations.verify(sessionID, scenario.expected);
            },
          });
          for (const command of flowCommands(context, providerTexts)) editor.add(command);
        })
      ).dispose,
    );
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
