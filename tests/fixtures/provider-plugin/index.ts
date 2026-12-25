import assert from "node:assert/strict";
import { join } from "node:path";
import {
  ContentKind,
  MessageRole,
  OmoAgentName,
  RecordType,
  SessionEventType,
} from "../../../src/enums.js";
import { raceAbort } from "../../../src/client/signal.js";
import { NativeSessionHook } from "../../../src/hooks.js";
import {
  type Script,
  addGptModel,
  addScriptedModel,
  answer,
  effortModel,
  effortVariants,
  highModel,
  scriptedProvider,
  sessionHeader,
  testModel,
} from "../scripted-provider.js";
import { Plugin } from "@opencode/plugin";
import { agentModelPrompt } from "../identities.js";
import { tuningPrompt } from "../omsago-tuning.js";
import { waitForFile } from "../wait-for-file.js";
import { childStartScript } from "./children.js";
import { delegationScript, settleWith } from "./delegation.js";
import { planningAgentHeader, planningScript } from "./planning.js";
import { familyModelIDs, reviewScript } from "./review.js";
import { tddScript } from "./tdd.js";

export const reloadFixture = {
  launch: "Launch the held reload child",
  child: "OMSAGO_RELOAD_CHILD",
  entered: "fixture-reload-child-entered",
  release: (sessionID: string) => `reload-child-${sessionID}.release`,
} as const;

function prompted(request: Parameters<Script>[0], text: string): boolean {
  return request.prompt.some(
    (message) =>
      message.role === MessageRole.User &&
      message.content.some((part) => part.type === ContentKind.Text && part.text.includes(text)),
  );
}

const script: Script = async (request) => {
  const planning = planningScript(request);
  if (planning !== undefined) return planning;
  const tdd = tddScript(request);
  if (tdd !== undefined) return tdd;
  const review = reviewScript(request);
  if (review !== undefined) return review;
  const childStart = childStartScript(request);
  if (childStart !== undefined) return childStart;
  if (prompted(request, "omsago_GUARD")) {
    if (request.prompt.some((message) => message.role === MessageRole.Tool))
      return answer("guard checked");
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "guard-write",
          toolName: "write",
          input: JSON.stringify({ path: "guard.txt", content: "overwritten" }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  }
  if (prompted(request, "omsago_")) return delegationScript(request);
  if (prompted(request, tuningPrompt)) {
    const options = request.providerOptions?.[testModel.providerID];
    return answer(
      JSON.stringify({
        maxOutputTokens: request.maxOutputTokens,
        option: options?.["fixtureAgentOption"] ?? null,
        thinking: options?.["thinking"] ?? null,
      }),
    );
  }
  if (prompted(request, reloadFixture.launch)) {
    if (request.prompt.some((message) => message.role === MessageRole.Tool))
      return answer("Held child launched");
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "omsago-reload-task",
          toolName: "task",
          input: JSON.stringify({
            description: "Check background delegation during a reload",
            prompt: reloadFixture.child,
            subagent_type: OmoAgentName.Explore,
            run_in_background: true,
            load_skills: [],
          }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  }
  if (prompted(request, agentModelPrompt)) return answer("agent model");
  if (prompted(request, "List the sessions.")) {
    if (
      request.prompt.some(
        (message) =>
          message.role === MessageRole.Tool &&
          message.content.some(
            (part) => part.type === ContentKind.ToolResult && part.toolName === "session_list",
          ),
      )
    )
      return answer("sessions listed");
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "omsago-sessions",
          toolName: "session_list",
          input: "{}",
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  }
  if (request.prompt.some((message) => message.role === MessageRole.Tool))
    return answer("omsago ready");
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: "omsago-skill",
        toolName: "skill",
        input: JSON.stringify({ name: "git-master" }),
      },
    ],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
};

export default Plugin.define({
  id: "omsago-test-provider",
  async setup(context) {
    const entered = Promise.withResolvers<void>();
    const provider = scriptedProvider(async (request, response) => {
      if (!prompted(request, reloadFixture.child)) return script(request);
      const sessionID = request.headers?.[sessionHeader];
      assert.ok(
        sessionID !== undefined && sessionID !== "",
        "The held provider request must name its session",
      );
      const release = join(context.location.directory, reloadFixture.release(sessionID));
      const signal = AbortSignal.any([
        ...(request.abortSignal === undefined ? [] : [request.abortSignal]),
        AbortSignal.timeout(30_000),
      ]);
      signal.throwIfAborted();
      // A running request can outlive the plugin generation that started it.
      response.begin();
      entered.resolve();
      await waitForFile(release, signal);
      return answer("Held child finished");
    });
    await using scope = new AsyncDisposableStack();
    const cleanup = await provider.setup(context);
    if (cleanup) scope.defer(cleanup);
    settleWith((sessionID, signal) =>
      context.session.wait(
        { sessionID },
        { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60_000)]) },
      ),
    );
    scope.defer(await addGptModel(context));
    scope.defer(await addScriptedModel(context, highModel.id));
    scope.defer(await addScriptedModel(context, effortModel.id, effortVariants));
    for (const id of Object.values(familyModelIDs))
      scope.defer(await addScriptedModel(context, id));
    scope.defer(
      (
        await context.session.hook(NativeSessionHook.ModelRequest, (event) => {
          if (event.model.providerID !== testModel.providerID) return;
          event.headers = { ...event.headers, [planningAgentHeader]: event.agent };
        })
      ).dispose,
    );
    scope.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: reloadFixture.entered,
            execute: () => raceAbort(AbortSignal.timeout(10_000), entered.promise),
          });
          editor.add({
            name: "fixture-wait",
            async execute(event) {
              await context.session.wait(
                { sessionID: event.sessionID },
                { signal: AbortSignal.timeout(60_000) },
              );
            },
          });
          // Waits until the session holds a report from each of that many children, or that many
          // reports from another source, as `1 shell` asks, then for the turn those reports wake.
          editor.add({
            name: "fixture-wait-reports",
            async execute(event) {
              const { sessionID } = event;
              const [count, source = "subagent"] = event.prompt.text.trim().split(/\s+/);
              const expected = Number(count);
              const controller = new AbortController();
              const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
              const subscription = context.event.subscribe({
                types: [
                  SessionEventType.Synthetic,
                  SessionEventType.ExecutionSucceeded,
                  SessionEventType.ExecutionFailed,
                  SessionEventType.ExecutionInterrupted,
                ],
                signal,
              });
              const events = subscription[Symbol.asyncIterator]();
              let pending = events.next();
              await using teardown = new AsyncDisposableStack();
              teardown.defer(async () => {
                controller.abort();
                try {
                  await pending;
                } catch (error) {
                  if (!signal.aborted) throw error;
                }
                await events.return?.();
              });
              const reported = async () =>
                new Set(
                  (await context.session.context({ sessionID })).flatMap((record) =>
                    record.type === RecordType.Synthetic && record.metadata?.["source"] === source
                      ? [record.metadata["childID"] ?? record.id]
                      : [],
                  ),
                ).size;
              while ((await reported()) < expected) {
                const next = await pending;
                if (next.done === true) throw new Error("the session's events ended");
                pending = events.next();
              }
              await context.session.wait({ sessionID }, { signal });
            },
          });
        })
      ).dispose,
    );
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
