import type { SessionInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { SessionOperation } from "../enums.js";
import { BridgeError, unsupported } from "./errors.js";
import { LegacyMethod, LegacyQuery, legacyNextCursorHeader, legacySessionSegment } from "./http.js";
import {
  legacyMessage,
  legacyMessagePage,
  legacyMessages,
  parseMessageCursor,
} from "./messages.js";
import { body, createBody, updateBody } from "./requests.js";
import { sharedReads } from "./shared-reads.js";
import {
  type BackgroundWait,
  type BackgroundWaits,
  type IdleHolds,
  type SessionRetries,
  SessionLookupUnavailable,
  isBusy,
  legacySession,
  listSessions,
} from "./sessions.js";
import { permissionRules, type ClientSessionState, type HandedAdmission } from "./state.js";
import { promptRoutes, SessionPermissionWrites } from "./prompts.js";
import { sessionTodos } from "./todos.js";
import { attributedSession } from "./toast-session.js";

type SessionRouteState = {
  readonly state: ClientSessionState;
  readonly retries: SessionRetries;
  readonly waits: BackgroundWaits;
  readonly holds: IdleHolds;
  readonly pendingHandOffs: () => Iterable<{
    readonly waits?: readonly BackgroundWait[] | undefined;
    readonly admissions?: readonly HandedAdmission[] | undefined;
  }>;
};

/** A gap between status polls that no busy host explains: OmO's own come every 3 s. */
const pollGapMs = 60_000;

export function sessionRoutes(
  context: Plugin.Context,
  { state, retries, waits, holds, pendingHandOffs }: SessionRouteState,
) {
  const permissionWrites = new SessionPermissionWrites();
  const prompt = promptRoutes(
    context,
    state,
    holds,
    (sessionID) =>
      Array.from(pendingHandOffs()).flatMap(
        ({ admissions }) => admissions?.filter((entry) => entry.sessionID === sessionID) ?? [],
      ),
    permissionWrites,
  );
  /**
   * OmO notifies a background task's parent once it completes or cancels the task by aborting the
   * child, and waits while the parent is busy, so a root parent reports idle for that notice, also
   * while its own background work runs. Not when the parent's own work aborted the child, as a
   * synchronous task does once it has the answer, and not for a child parent, whose status OmO
   * reads as its own task still running.
   */
  const noticeParent = async (request: Request, sessionID: string, caller: string | undefined) => {
    const parentID = holds.parentOf(sessionID);
    if (parentID === undefined || parentID === caller) return;
    try {
      const parent = await context.session.get({ sessionID: parentID }, { signal: request.signal });
      if (parent.parentID === undefined) holds.notice(parentID, sessionID);
    } catch (error) {
      if (request.signal.aborted) throw error;
      console.error("Client bridge could not prepare a parent for OmO's notice", {
        parentID,
        error,
      });
    }
  };
  /**
   * A session's full message list as JSON. OmO asks for one before and after every tool call, so
   * calls that run side by side share reads.
   */
  const messageList = sharedReads(async (sessionID) => {
    const [session, records] = await Promise.all([
      context.session.get({ sessionID }),
      context.session.context({ sessionID }),
    ]);
    return JSON.stringify(legacyMessages(session, records));
  });
  const requestedDirectory = (request: Request): string | undefined =>
    new URL(request.url).searchParams.get(LegacyQuery.Directory) ?? undefined;
  const listed = (
    request: Request,
    directory = requestedDirectory(request),
  ): Promise<SessionInfo[]> => listSessions(context, { directory, signal: request.signal });
  /**
   * OmO sets its session tools up once per instance and keeps the client of the last one, so a tool
   * call from another location lists through this bridge, then filters the answer for its own
   * directory. A list of this bridge's directory therefore answers for the location of the session
   * whose tool call asks, when that is another one. A list of any other directory is as asked. A
   * session that cannot be found fails the list, since this bridge's own list would be another
   * location's.
   */
  const listedForCaller = async (request: Request): Promise<SessionInfo[]> => {
    const caller = attributedSession();
    if (caller === undefined || requestedDirectory(request) !== context.location.directory)
      return listed(request);
    const { location } = await context.session.get(
      { sessionID: caller },
      { signal: request.signal },
    );
    return listed(request, location.directory);
  };
  /**
   * OmO polls the statuses every 3 s while a background task runs, and then ends each task that has
   * been silent for its stale timeout. It measures that on the clock, which runs on while the
   * computer sleeps, so closing the lid long enough ended every child still at work. A longer gap
   * between two polls means the host was stopped or had no such task, and a busy session counts as
   * active from its end.
   */
  let polled = Number.POSITIVE_INFINITY;
  let resumed = 0;
  const noteGap = (now: number): void => {
    if (now - polled > pollGapMs) resumed = now;
  };
  return async (request: Request, path: readonly string[]): Promise<Response> => {
    const options = { signal: request.signal };
    const sessionID = path[1];
    const operation = path[2];
    if (sessionID === undefined) {
      if (request.method === LegacyMethod.Get)
        return Response.json(
          (await listedForCaller(request)).map((session) =>
            legacySession(session, context.app.version),
          ),
        );
      if (request.method === LegacyMethod.Post) {
        const input = await body(request, createBody);
        const directory =
          new URL(request.url).searchParams.get(LegacyQuery.Directory) ??
          context.location.directory;
        const { permission: rules, model, ...fields } = input;
        // OpenCode gives a child its parent's rules only when the call names none, and OmO's `task`
        // always names some. OpenCode's own `subagent` puts the parent's first, and so does this.
        const inherited =
          rules === undefined || fields.parentID === undefined
            ? undefined
            : (await context.session.get({ sessionID: fields.parentID }, options)).permissions;
        const session = await context.session.create(
          {
            ...fields,
            location: { directory },
            model:
              model === undefined
                ? undefined
                : {
                    id: model.id,
                    providerID: model.providerID,
                    ...(model.variant === undefined ? {} : { variant: model.variant }),
                  },
            permissions:
              rules === undefined ? undefined : [...(inherited ?? []), ...permissionRules(rules)],
          },
          options,
        );
        if (session.parentID !== undefined)
          holds.adopt(session.id, session.parentID, session.title);
        return Response.json(legacySession(session, context.app.version));
      }
    }
    if (sessionID === SessionOperation.Status && request.method === LegacyMethod.Get) {
      const now = Date.now();
      noteGap(now);
      polled = now;
      let sessions: SessionInfo[];
      try {
        sessions = await listed(request);
      } catch (error) {
        if (request.signal.aborted) throw error;
        // OmO reads a resolved error body as no statuses, and so its running tasks as gone.
        throw new SessionLookupUnavailable(error);
      }
      const pending = new Map<string, BackgroundWait>();
      for (const { waits: carried } of pendingHandOffs())
        for (const wait of carried ?? [])
          if ((pending.get(wait.sessionID)?.recorded ?? -Infinity) < wait.recorded)
            pending.set(wait.sessionID, wait);
      return Response.json(
        Object.fromEntries(
          sessions.map((session) => [
            session.id,
            // A session still running its own work stays busy, unless it is a root parent awaiting
            // OmO's notice, which OmO would otherwise defer until that work ends.
            session.location.directory === context.location.directory
              ? holds.status(
                  session,
                  waits.status(session, retries.status(session), pending.get(session.id)),
                )
              : retries.status(session, false),
          ]),
        ),
      );
    }
    if (sessionID === undefined) return unsupported(`${legacySessionSegment} ${request.method}`);
    if (operation === undefined && path.length === 2) {
      switch (request.method) {
        case LegacyMethod.Get: {
          const session = await context.session.get({ sessionID }, options);
          const { time, ...legacy } = legacySession(session, context.app.version);
          const working = isBusy(session) || waits.blocks(session);
          // The sleep can fall between a poll and the check behind it, which then reads first.
          noteGap(Date.now());
          const updated = working ? Math.max(time.updated, resumed) : time.updated;
          return Response.json({ ...legacy, time: { ...time, updated } });
        }
        case LegacyMethod.Patch: {
          const input = await body(request, updateBody);
          const update = () =>
            context.session.update(
              {
                sessionID,
                title: input.title,
                permissions:
                  input.permission === undefined ? undefined : permissionRules(input.permission),
                archived: input.time?.archived === undefined ? undefined : input.time.archived > 0,
              },
              options,
            );
          if (input.permission === undefined) await update();
          else await permissionWrites.run(sessionID, options.signal, update);
          return Response.json(
            legacySession(await context.session.get({ sessionID }, options), context.app.version),
          );
        }
        case LegacyMethod.Delete:
          holds.delete(sessionID);
          await context.session.remove({ sessionID }, options);
          state.delete(sessionID);
          retries.clear(sessionID);
          waits.delete(sessionID);
          return Response.json(true);
      }
    }
    if (
      operation === SessionOperation.Todo &&
      request.method === LegacyMethod.Get &&
      path.length === 3
    )
      return Response.json(await sessionTodos(context, sessionID, options));
    if (operation === SessionOperation.Abort && request.method === LegacyMethod.Post) {
      // Read before awaiting: the attribution ends soon after the work that made the request.
      const caller = attributedSession();
      // OmO aborts a background task's session as it completes the task; a held turn is already done.
      const interrupted = holds.claim(sessionID)
        ? false
        : (await context.session.interrupt({ sessionID }, options)).interrupted;
      await noticeParent(request, sessionID, caller);
      return Response.json(interrupted);
    }
    if (operation === SessionOperation.Message && request.method === LegacyMethod.Get) {
      const messageID = path[3];
      const query = new URL(request.url).searchParams;
      const limit = query.get(LegacyQuery.Limit);
      const before = query.get(LegacyQuery.Before) ?? "";
      if (messageID === undefined && limit === null) {
        if (before !== "") throw new BridgeError(400, "Message cursor requires a limit");
        return new Response(await messageList(sessionID), {
          headers: { "content-type": "application/json" },
        });
      }
      const session = await context.session.get({ sessionID }, options);
      const records = () => context.session.context({ sessionID }, options);
      if (messageID !== undefined) {
        const message = legacyMessage(session, await records(), messageID);
        if (message === undefined) throw new BridgeError(404, `Message ${messageID} was not found`);
        return Response.json(message);
      }
      const count = Number(limit);
      if (!Number.isSafeInteger(count) || count < 0)
        throw new BridgeError(400, "Message limit must be a nonnegative integer");
      const cursor = before === "" ? undefined : parseMessageCursor(before);
      if (count === 0) return Response.json([]);
      const { messages, nextCursor } = legacyMessagePage(session, await records(), {
        limit: count,
        before: cursor,
      });
      return Response.json(
        messages,
        nextCursor === undefined
          ? undefined
          : { headers: { [legacyNextCursorHeader]: nextCursor } },
      );
    }
    if (
      request.method === LegacyMethod.Post &&
      path.length === 3 &&
      (operation === SessionOperation.Message ||
        operation === SessionOperation.PromptAsync ||
        operation === SessionOperation.Summarize)
    ) {
      return prompt(request, sessionID, operation);
    }
    return unsupported(`${request.method} /${path.join("/")}`);
  };
}
