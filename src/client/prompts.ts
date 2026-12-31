import type { Plugin } from "@opencode/plugin";
import { BridgeError, assertNever, unsupported } from "./errors.js";
import { legacyReply } from "./messages.js";
import { PermissionEffect, RecordType, SessionEventType, SessionOperation } from "../enums.js";
import { awaitsReply, noticeBlocks } from "./notices.js";
import { promptParts, withoutPromptNotices } from "./prompt-parts.js";
import { body, promptBody, summarizeBody } from "./requests.js";
import { type IdleHolds, isBusy } from "./sessions.js";
import { abortedBy, raceAbort } from "./signal.js";
import {
  type ClientSessionState,
  type HandedAdmission,
  clientMetadata,
  promptOverrides,
} from "./state.js";
import { nativeAction, sameRule } from "../domains/permissions.js";
import { allowSessionScratch } from "../domains/scratch.js";
import { metadata } from "../domains/value.js";
import { hideMarkers } from "../session/markers.js";
import { applySwitch, resolveSwitch } from "../session/model.js";
import { promptTextMetadata } from "../prompt-text.js";

type NativePrompt = Parameters<Plugin.Context["session"]["prompt"]>[0];
type PromptOperation =
  | typeof SessionOperation.Message
  | typeof SessionOperation.PromptAsync
  | typeof SessionOperation.Summarize;
type NoticeAdmission = {
  readonly notices: readonly string[];
  readonly markers: readonly string[];
  readonly annotatedParts: ReturnType<typeof promptParts>["annotatedParts"];
};

/** Native permission updates replace the list, so bridge writes share a queue per session. */
export class SessionPermissionWrites {
  readonly #pending = new Map<string, Promise<void>>();

  async run<T>(sessionID: string, signal: AbortSignal, write: () => Promise<T>): Promise<T> {
    const previous = this.#pending.get(sessionID) ?? Promise.resolve();
    const release = Promise.withResolvers<void>();
    const tail = previous.then(() => release.promise);
    this.#pending.set(sessionID, tail);
    try {
      await raceAbort(signal, previous);
      signal.throwIfAborted();
      return await write();
    } finally {
      release.resolve();
      // An aborted waiter must leave its predecessor in the chain until that write finishes.
      void tail.then(() => {
        if (this.#pending.get(sessionID) === tail) this.#pending.delete(sessionID);
      });
    }
  }
}

export function promptRoutes(
  context: Plugin.Context,
  state: ClientSessionState,
  holds: IdleHolds,
  pendingAdmissions?: (sessionID: string) => readonly HandedAdmission[],
  permissionWrites: SessionPermissionWrites = new SessionPermissionWrites(),
) {
  /**
   * Admits OmO's notices without those the session already has. OmO records a notice without a
   * reply while the parent was active moments ago, then sends it again to wake the parent, alone or
   * merged with newer notices, and sends notices again when it has not seen them answered. A notice
   * still waiting in the session inbox comes in with this prompt's wake, and one a turn answered or
   * still runs with is already the model's, so neither is admitted again; with nothing new, the
   * prompt only wakes the session. A notice a turn took in but ended without answering is admitted
   * again. Returns the id of the admission still carrying a notice, if any.
   */
  const admitNotices = async (
    prompt: NativePrompt,
    { notices, markers, annotatedParts }: NoticeAdmission,
    options: { signal: AbortSignal },
  ): Promise<string | undefined> => {
    const { sessionID } = prompt;
    const pending = pendingAdmissions?.(sessionID);
    const earlier = notices.flatMap((notice) => {
      const local = state.noticeID(sessionID, notice);
      const id = local ?? state.noticeID(sessionID, notice, pending);
      return id === undefined ? [] : [{ notice, id, handed: local === undefined }];
    });
    const had = new Set<string>();
    let waiting: string | undefined;
    if (earlier.length > 0) {
      const [records, session] = await Promise.all([
        context.session.context({ sessionID }, options),
        context.session.get({ sessionID }, options),
      ]);
      options.signal.throwIfAborted();
      for (const { notice, id, handed } of earlier) {
        if (handed && session.location.directory !== context.location.directory) continue;
        const index = records.findIndex((record) => record.id === id);
        if (index < 0) waiting ??= id;
        // A held turn already ended, although the session still reports busy until it is released.
        else if (
          (!isBusy(session) || holds.parked(sessionID)) &&
          !records
            .slice(index + 1)
            .some((record) => record.type === RecordType.Assistant && record.content.length > 0)
        )
          continue;
        had.add(notice);
      }
    }
    const fresh = notices.filter((notice) => !had.has(notice));
    if (fresh.length === 0) {
      if (waiting !== undefined && prompt.resume === true)
        await wakeUnreleased(sessionID, waiting, options);
      return waiting;
    }
    let admitted = prompt;
    if (had.size > 0) {
      if (annotatedParts === undefined) {
        admitted = { ...prompt, text: [fresh.join("\n\n"), ...markers].join("\n") };
      } else {
        const { text, annotations } = withoutPromptNotices(annotatedParts, prompt.text, had);
        admitted = {
          ...prompt,
          text,
          metadata: { ...prompt.metadata, [promptTextMetadata]: metadata(annotations) },
        };
      }
    }
    const admission = await context.session.prompt(admitted, options);
    state.noticed(sessionID, fresh, admission.id);
    return admission.id;
  };
  /**
   * Wakes the session for a prompt admitted without a wake, as the report of a child it releases
   * wakes the session instead, when it released none: the child's hold ended first. That report
   * may have woken the session already, and a turn that took the prompt in needs no other wake.
   * OpenCode 2.6.5 rings a session's doorbell only for a prompt it admits, so asking again with the
   * id it holds wakes nothing; an interrupt that resumes rings it for the inbox instead. A running
   * session takes the held prompt in at its next step, and the interrupt would abort that turn.
   */
  const wakeUnreleased = async (
    sessionID: string,
    id: string,
    options: { signal: AbortSignal },
  ): Promise<void> => {
    const [records, session] = await Promise.all([
      context.session.context({ sessionID }, options),
      context.session.get({ sessionID }, options),
    ]);
    options.signal.throwIfAborted();
    if (!isBusy(session) && !records.some((record) => record.id === id))
      await context.session.interrupt({ sessionID, resume: true }, options);
  };
  /**
   * The id to admit a prompt under, or undefined for a new one. OmO's model fallback aborts a
   * failing turn and prompts its user message again under that message's id, which OpenCode 1 ran
   * again. OpenCode 2.6.5 returns a message it holds and starts nothing, so a message a turn took
   * in goes out as a new one.
   */
  const admissionID = async (
    sessionID: string,
    messageID: string | undefined,
    options: { signal: AbortSignal },
  ): Promise<string | undefined> => {
    if (messageID === undefined) return undefined;
    const records = await context.session.context({ sessionID }, options);
    options.signal.throwIfAborted();
    return records.some((record) => record.id === messageID) ? undefined : messageID;
  };
  return async (
    request: Request,
    sessionID: string,
    operation: PromptOperation,
  ): Promise<Response> => {
    const options = { signal: request.signal };
    if (operation === SessionOperation.Summarize) {
      const input = await body(request, summarizeBody);
      const switching = await resolveSwitch(
        context,
        sessionID,
        { model: { providerID: input.providerID, id: input.modelID } },
        options,
      );
      await applySwitch(context, sessionID, switching, options);
      options.signal.throwIfAborted();
      const controller = new AbortController();
      const signal = AbortSignal.any([request.signal, controller.signal]);
      const subscription = context.event.subscribe({
        types: [
          SessionEventType.CompactionStarted,
          SessionEventType.CompactionEnded,
          SessionEventType.CompactionFailed,
          SessionEventType.ExecutionInterrupted,
          SessionEventType.Deleted,
        ],
        signal,
      });
      const events = subscription[Symbol.asyncIterator]();
      let pending = events.next();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        controller.abort();
        try {
          await pending;
        } catch (error) {
          if (!abortedBy(signal, error)) throw error;
        }
        await events.return?.();
      });
      const admitted = await context.session.compact({ sessionID }, options);
      // `ended` carries no input id, so it answers this request only after our `started`.
      let ours = false;
      for (;;) {
        const next = await pending;
        if (next.done === true)
          throw new BridgeError(500, "Session compaction subscription ended before completion");
        const event = next.value;
        if (event.data.sessionID === sessionID) {
          switch (event.type) {
            case SessionEventType.CompactionStarted:
              ours = event.data.inputID === admitted.id;
              break;
            case SessionEventType.CompactionFailed:
              if (event.data.inputID === admitted.id)
                throw new BridgeError(500, event.data.error.message);
              break;
            case SessionEventType.CompactionEnded:
              if (ours) {
                await context.session.wait({ sessionID }, options);
                return Response.json(true);
              }
              break;
            case SessionEventType.ExecutionInterrupted:
              throw new BridgeError(409, "Session compaction was interrupted");
            case SessionEventType.Deleted:
              throw new BridgeError(404, "Session was deleted during compaction");
            default:
              assertNever(event);
          }
        }
        pending = events.next();
      }
    }
    const { reasoningEffort, ...input } = await body(request, promptBody);
    const parsed = promptOverrides.parse(input);
    // An explicit provider option wins over the top-level effort.
    const overrides =
      reasoningEffort === undefined
        ? parsed
        : { ...parsed, options: { reasoningEffort, ...parsed.options } };
    if (input.noReply === true && operation !== SessionOperation.PromptAsync)
      unsupported("synchronous prompt.noReply response");
    const switching = await resolveSwitch(
      context,
      sessionID,
      {
        agent: input.agent,
        model:
          input.model === undefined
            ? undefined
            : { providerID: input.model.providerID, id: input.model.modelID },
        useChildVariantDefaults:
          overrides.variant === undefined &&
          overrides.options?.["reasoningEffort"] === undefined &&
          overrides.params?.["reasoningEffort"] === undefined,
      },
      options,
    );
    if (switching.model !== undefined && overrides.variant === undefined)
      state.named(sessionID, switching.model);
    await applySwitch(context, sessionID, switching, options);
    options.signal.throwIfAborted();
    const tools = new Map(
      Object.entries(input.tools ?? {}).map(([tool, enabled]) => [nativeAction(tool), enabled]),
    );
    if (tools.size > 0) {
      await permissionWrites.run(sessionID, options.signal, async () => {
        const session = await context.session.get({ sessionID }, options);
        options.signal.throwIfAborted();
        const earlier = session.permissions ?? [];
        const permissions = await allowSessionScratch(
          context,
          session.agent,
          [
            // Toggles never ask, so a rule that does is the user's. The toggle after it decides,
            // but `allowSessionScratch` has to see it on this prompt and on later ones.
            ...earlier.filter(
              ({ action, resource, effect }) =>
                resource !== "*" || !tools.has(action) || effect === PermissionEffect.Ask,
            ),
            ...Array.from(tools, ([action, enabled]) => ({
              action,
              resource: "*",
              effect: enabled ? PermissionEffect.Allow : PermissionEffect.Deny,
            })),
          ],
          options,
        );
        options.signal.throwIfAborted();
        if (
          earlier.length !== permissions.length ||
          permissions.some((rule, i) => !sameRule(earlier[i], rule))
        ) {
          await context.session.update({ sessionID, permissions }, options);
        }
      });
      options.signal.throwIfAborted();
    }
    const messageID = await admissionID(sessionID, input.messageID, options);
    const { text, files, agents, annotatedParts, annotations } = promptParts(
      input.parts,
      messageID,
    );
    const wake = input.noReply !== true || awaitsReply(text);
    const prompt = {
      sessionID,
      text,
      files,
      agents,
      metadata: {
        [clientMetadata]: metadata(overrides),
        ...annotations,
      },
      // OmO records a notice it wants answered without a reply while the parent was active moments
      // ago, and wakes the parent for it seconds later. The parent wakes for it now, unless the
      // notice releases a child: OpenCode's report of that child then wakes the parent, or reaches
      // its running turn, right behind the notice, so the model reads both in one step, unless that
      // turn starts a step between the two.
      resume: wake && !holds.reports(sessionID, text),
    };
    const hidden = hideMarkers(text);
    const notices =
      operation === SessionOperation.PromptAsync &&
      input.messageID === undefined &&
      files.length + agents.length === 0
        ? noticeBlocks(hidden.text)
        : undefined;
    if (notices !== undefined) {
      const id = await admitNotices(
        prompt,
        { notices, markers: hidden.markers, annotatedParts },
        options,
      );
      if (!holds.prompted(sessionID, text) && wake && !prompt.resume && id !== undefined)
        await wakeUnreleased(sessionID, id, options);
      return new Response(null, { status: 204 });
    }
    const admission = await context.session.prompt(
      { ...prompt, ...(messageID === undefined ? {} : { id: messageID }) },
      options,
    );
    if (!holds.prompted(sessionID, text) && wake && !prompt.resume)
      await wakeUnreleased(sessionID, admission.id, options);
    if (operation === SessionOperation.PromptAsync) return new Response(null, { status: 204 });
    await context.session.wait({ sessionID }, options);
    const session = await context.session.get({ sessionID }, options);
    const records = await context.session.context({ sessionID }, options);
    const assistant = legacyReply(session, records, admission.id);
    if (assistant === undefined)
      throw new BridgeError(500, `Prompt ${admission.id} produced no assistant message`);
    return Response.json(assistant);
  };
}
