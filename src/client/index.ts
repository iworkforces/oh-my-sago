import { $ } from "bun";
import type { Plugin } from "@opencode/plugin";
import type { PluginInput, WorkspaceAdapter } from "@opencode-ai/plugin";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { createOpencodeClient as createSkillClient } from "@opencode-ai/sdk/v2";
import { z } from "zod";
import type { LegacyObserver } from "../domains/tools.js";
import { LegacyTool } from "../enums.js";
import type { Subagent, SubagentWatchInput, SubagentWatchSnapshot } from "../subagents.js";
import { type ToastEmitter, toast, toastEvent } from "../toast.js";
import { currentProject, discoveryRoute } from "./discovery.js";
import { BridgeError, errorResponse, unsupported } from "./errors.js";
import { type LegacyEventSink, clientEvents } from "./events.js";
import { LegacyMethod, LegacyPath, legacySessionSegment } from "./http.js";
import { cancelledTasks, taskTitles } from "./notices.js";
import { stoppedSince } from "./omo-files.js";
import { body } from "./requests.js";
import {
  BackgroundWaits,
  type IdleHoldBounds,
  IdleHolds,
  SessionLookupUnavailable,
  SessionRetries,
} from "./sessions.js";
import { sessionRoutes } from "./session-routes.js";
import { raceAbort } from "./signal.js";
import { ClientSessionState } from "./state.js";
import { attributedSession } from "./toast-session.js";
import { TodoLookupUnavailable } from "./todos.js";

export type ClientBridge = {
  readonly input: PluginInput & {
    readonly client: PluginInput["client"] & {
      readonly app: PluginInput["client"]["app"] &
        Pick<ReturnType<typeof createSkillClient>["app"], "skills">;
    };
  };
  readonly sessionState: ClientSessionState;
  /**
   * Sees OmO's tools and commands: the metadata that pairs a background task with its session, or
   * names a task OmO launched without starting it or runs in a session within the call, the tasks
   * `background_cancel` cancelled, and continuation stopping in a session. A closed bridge passes
   * what it sees to the open one.
   */
  readonly observer: LegacyObserver;
  /** A session's descendants doing work now, oldest first; empty for none. */
  readonly subagents: (parentID: string) => Subagent[];
  readonly watchSubagents: (
    input: SubagentWatchInput,
    signal: AbortSignal,
  ) => Promise<SubagentWatchSnapshot>;
  readonly start: (hooks: LegacyEventSink, omo?: OmoSetup) => Promise<void>;
  /** Stops event delivery while the legacy client keeps answering requests. */
  readonly stop: () => Promise<void>;
  /**
   * Stops event delivery and OmO's loopback listener; idempotent. Later legacy client requests go to
   * an open bridge for the same directory, waiting for a reloaded one up to `successorMs`, and fail
   * with 503 when none opens.
   */
  readonly close: () => Promise<void>;
};

/** What of OmO's setup the bridge follows. */
export type OmoSetup = {
  /**
   * Whether OmO notifies a parent of its background tasks. Without its notices the bridge holds no
   * child's idle and pairs no launch, which serve only to place a notice.
   */
  readonly notices: boolean;
  /** How long OmO may let a task it launched wait to start; OmO's 30 minutes by default. */
  readonly taskTtlMs?: number;
};

export type ClientBridgeOptions = {
  /** How long a closed bridge waits for an open one in its directory; defaults to 10 seconds. */
  readonly successorMs?: number;
  /** Bounds on holding a background child's turn for OmO's notice; see `IdleHolds`. */
  readonly idleHold?: Partial<IdleHoldBounds>;
};

type Route = (request: Request) => Promise<Response>;

/** The ids in the metadata of an OmO tool call that starts, continues or reads a background task. */
const backgroundTask = z.object({ sessionId: z.string(), backgroundTaskId: z.string() });
/** The same metadata of a task OmO launched but has not started, which names no session yet. */
const launchedTask = z.object({
  backgroundTaskId: z.string(),
  agent: z.string(),
  description: z.string(),
  category: z.string().nullish(),
  prompt: z.string(),
});
/** The metadata of a task OmO's tool call runs within the call, in a session of its own. */
const syncTask = z.object({ sync: z.literal(true), sessionId: z.string() });
/** OmO's `skill` tool runs a command by its name, with or without the slash. */
const skillCall = z.object({ name: z.string() });
/** call_omo_agent has no task ID in its progress metadata, only in its result's fixed prefix. */
const pendingAgentResult =
  /^Background agent task launched successfully\.\n\nTask ID: (bg_[0-9a-f]{8})\nSession ID: pending\n/;

/**
 * Open bridges by directory. The host closes a plugin before its reload finishes setup, and OmO work
 * from the closed instance, such as a tool call in a turn that started before the reload, still uses
 * that instance's client. A reload imports this module again, so the registry lives on `globalThis`
 * and holds only routes, which every version of this module calls the same way: a route answers by
 * method, path, query, headers and body, and ignores the origin, so the internal base URL is free to
 * change between versions. Versions up to 1.0.7 still require `http://omsago.invalid`, which is why
 * this one keeps sending it.
 */
const routesKey = Symbol.for("omsago.bridge.routes.v1");
/**
 * Open bridges' observers of OmO's tools and commands by directory, kept like the routes. A closed
 * instance's tool call reports its background task to the open bridge, which adopted the task's
 * session. Every version that keeps one here gives it the methods of `LegacyObserver`.
 */
const observersKey = Symbol.for("omsago.bridge.observers.v1");
/** The session loopback each directory's bridges share; see `leaseLoopback`. */
const loopbacksKey = Symbol.for("omsago.bridge.loopbacks.v1");
const successorPollMs = 50;

function isMap(value: unknown): value is Map<unknown, unknown> {
  return value instanceof Map;
}

function isSet(value: unknown): value is Set<unknown> {
  return value instanceof Set;
}

function isRoute(value: unknown): value is Route {
  return typeof value === "function";
}

function isObserver(value: unknown): value is LegacyObserver {
  return (
    typeof value === "object" &&
    value !== null &&
    (
      ["toolMetadata", "toolCall", "toolResult", "command"] satisfies (keyof LegacyObserver)[]
    ).every((method) => typeof Reflect.get(value, method) === "function")
  );
}

function sharedRegistry(key: symbol): Map<unknown, unknown> {
  const found: unknown = Reflect.get(globalThis, key);
  if (isMap(found)) return found;
  const registry = new Map<unknown, unknown>();
  Reflect.set(globalThis, key, registry);
  return registry;
}

function register(key: symbol, directory: string, entry: unknown): () => void {
  const registry = sharedRegistry(key);
  const existing = registry.get(directory);
  const entries = isSet(existing) ? existing : new Set<unknown>();
  entries.add(entry);
  registry.set(directory, entries);
  return () => {
    entries.delete(entry);
    if (entries.size === 0 && registry.get(directory) === entries) registry.delete(directory);
  };
}

/** The latest open bridge's entry in a directory's registry, other than the closed bridge's own. */
function successor<T>(
  key: symbol,
  directory: string,
  own: T,
  isEntry: (value: unknown) => value is T,
): T | undefined {
  const entries = sharedRegistry(key).get(directory);
  if (!isSet(entries)) return undefined;
  let found: T | undefined;
  for (const entry of entries) if (entry !== own && isEntry(entry)) found = entry;
  return found;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

type Listener = { readonly url: URL; readonly stop: () => Promise<void> };

/**
 * OmO lists sessions through its own global-fetch client on `serverUrl` and uses the plugin client
 * only when that one reports NotFoundError, so it gets a loopback listener that answers every
 * request that way. Its /global/health probes read the 404 as no server running.
 */
function notFoundListener(): Listener | undefined {
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        errorResponse(new BridgeError(404, "omsago serves sessions through the plugin client")),
    });
  } catch (error) {
    console.warn("omsago: OmO session tools fall back to the placeholder serverUrl", error);
    return undefined;
  }
  server.unref();
  let stopped: Promise<void> | undefined;
  return {
    url: server.url,
    stop: () => {
      stopped ??= server.stop(true);
      return stopped;
    },
  };
}

/** A directory's loopback, shared on `globalThis` with every version of this module. */
interface Loopback extends Listener {
  readonly holders: Set<unknown>;
  expiry: ReturnType<typeof setTimeout> | undefined;
}

function isLoopback(value: unknown): value is Loopback {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "url" satisfies keyof Loopback) instanceof URL &&
    isSet(Reflect.get(value, "holders" satisfies keyof Loopback)) &&
    typeof Reflect.get(value, "stop" satisfies keyof Loopback) === "function"
  );
}

type Lease = {
  readonly url: URL;
  /** Drops this hold; the last one stops the listener after `graceMs`, or at once when it is 0. */
  readonly release: (graceMs: number) => Promise<void>;
};

/**
 * OmO keeps the `serverUrl` its runtime started with, so a closed instance's session tools still
 * call it after a reload. The bridges of one directory therefore share one listener, which outlives
 * the last of them by the hand-off window: a reloaded bridge adopts it, and the closed runtime keeps
 * an address that answers rather than one that refuses and sends OmO to its file storage.
 */
function leaseLoopback(directory: string, placeholder: URL): Lease {
  const loopbacks = sharedRegistry(loopbacksKey);
  const found = loopbacks.get(directory);
  let loopback: Loopback;
  if (isLoopback(found)) loopback = found;
  else {
    const listener = notFoundListener();
    if (listener === undefined) return { url: placeholder, release: () => Promise.resolve() };
    loopback = { url: listener.url, stop: listener.stop, holders: new Set(), expiry: undefined };
    loopbacks.set(directory, loopback);
  }
  clearTimeout(loopback.expiry);
  loopback.expiry = undefined;
  const holder = Symbol("omsago.bridge.loopback.holder");
  loopback.holders.add(holder);
  const stop = (): Promise<void> => {
    if (loopbacks.get(directory) === loopback) loopbacks.delete(directory);
    return loopback.stop();
  };
  return {
    url: loopback.url,
    release: async (graceMs) => {
      if (!loopback.holders.delete(holder) || loopback.holders.size > 0) return;
      clearTimeout(loopback.expiry);
      loopback.expiry = undefined;
      if (graceMs <= 0) {
        await stop();
        return;
      }
      loopback.expiry = setTimeout(() => {
        loopback.expiry = undefined;
        if (loopback.holders.size > 0) return;
        stop().catch((error: unknown) => {
          console.warn("omsago: Could not stop the session loopback", error);
        });
      }, graceMs);
      loopback.expiry.unref();
    },
  };
}

export function createClientBridge(
  context: Plugin.Context,
  toasts: ToastEmitter,
  options: ClientBridgeOptions = {},
): ClientBridge {
  const successorMs = options.successorMs ?? 10_000;
  const directory = context.location.directory;
  const sessionState = new ClientSessionState();
  const retries = new SessionRetries();
  const waits = new BackgroundWaits();
  const holds = new IdleHolds(options.idleHold);
  const sessions = sessionRoutes(context, sessionState, retries, waits, holds);
  const events = clientEvents(context, retries, waits, holds, sessionState);
  let started = false;
  let closed = false;
  const showToast = async (request: Request): Promise<Response> => {
    // Read before awaiting: the attribution ends soon after the hook that requested the toast.
    const sessionID = attributedSession();
    const input = await body(request, toast);
    try {
      await toasts.emit(toastEvent, sessionID === undefined ? input : { ...input, sessionID });
    } catch (error) {
      console.error("Client bridge could not deliver a toast", error);
    }
    return Response.json(true);
  };
  const internalUrl = new URL("http://omsago.invalid");
  const loopback = leaseLoopback(directory, internalUrl);
  const route = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (path[0] === legacySessionSegment) return await sessions(request, path);
      if (request.method === LegacyMethod.Post && url.pathname === LegacyPath.ShowToast)
        return await showToast(request);
      return await discoveryRoute(context, request, started);
    } catch (error) {
      // OmO reads a resolved todo or status error response as an empty answer, but not a rejection.
      if (
        request.signal.aborted ||
        error instanceof TodoLookupUnavailable ||
        error instanceof SessionLookupUnavailable ||
        !(error instanceof Error)
      )
        throw error;
      if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof URIError)
        return errorResponse(new BridgeError(400, error.message));
      return errorResponse(error);
    }
  };
  const handOff = async (request: Request): Promise<Response> => {
    const deadline = Date.now() + successorMs;
    for (;;) {
      const next = successor(routesKey, directory, forward, isRoute);
      if (next !== undefined) return await next(request);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new BridgeError(503, "The client bridge is closed");
      await raceAbort(request.signal, pause(Math.min(successorPollMs, remaining)));
    }
  };
  // The bridge does not turn caller abandonment into a session interrupt.
  const forward: Route = (request) =>
    closed ? handOff(request) : raceAbort(request.signal, route(request));
  const unregister = register(routesKey, directory, forward);
  const observed: LegacyObserver = {
    toolMetadata(sessionID, metadata) {
      const task = backgroundTask.safeParse(metadata);
      if (task.success) {
        holds.link(task.data.sessionId, task.data.backgroundTaskId);
        return;
      }
      const sync = syncTask.safeParse(metadata);
      if (sync.success) {
        holds.synchronous(sync.data.sessionId);
        return;
      }
      const launch = launchedTask.safeParse(metadata);
      if (!launch.success) return;
      const { backgroundTaskId, agent, description, category, prompt } = launch.data;
      events.queued(sessionID, backgroundTaskId);
      holds.launched(
        sessionID,
        backgroundTaskId,
        taskTitles(agent, description, category ?? undefined),
        prompt,
      );
    },
    toolCall(sessionID, tool, args, since) {
      const skill = tool === LegacyTool.Skill ? skillCall.safeParse(args) : undefined;
      if (skill?.success === true)
        observed.command(sessionID, skill.data.name.replace(/^\//, ""), since);
    },
    toolResult(sessionID, tool, output) {
      if (tool === "background_cancel") holds.cancelled(cancelledTasks(output));
      if (tool === "call_omo_agent") {
        const taskID = pendingAgentResult.exec(output)?.[1];
        if (taskID !== undefined) events.queued(sessionID, taskID);
      }
    },
    command(sessionID, name, since) {
      // OmO's stop guard, unless disabled, cancels the session's background tasks without a notice.
      if (name.toLowerCase() === "stop-continuation" && stoppedSince(directory, sessionID, since))
        holds.stopped(sessionID);
    },
  };
  const live = (): LegacyObserver | undefined =>
    closed ? successor(observersKey, directory, observer, isObserver) : observed;
  const observer: LegacyObserver = {
    toolMetadata(sessionID, metadata) {
      live()?.toolMetadata(sessionID, metadata);
    },
    toolCall(sessionID, tool, args, since) {
      live()?.toolCall(sessionID, tool, args, since);
    },
    toolResult(sessionID, tool, output) {
      live()?.toolResult(sessionID, tool, output);
    },
    command(sessionID, name, since) {
      live()?.command(sessionID, name, since);
    },
  };
  const unobserve = register(observersKey, directory, observer);
  const transport = async (
    input: string | Request | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const request =
      input instanceof Request
        ? init === undefined
          ? input
          : new Request(input, init)
        : new Request(input.toString(), init);
    request.signal.throwIfAborted();
    // Only this client's own requests carry an origin worth checking; see the route registry.
    if (new URL(request.url).origin !== internalUrl.origin)
      return errorResponse(new BridgeError(400, "The client bridge cannot route a foreign origin"));
    return forward(request);
  };
  const config = {
    baseUrl: internalUrl.href,
    directory,
    fetch: Object.assign(transport, {
      preconnect() {
        unsupported("fetch.preconnect");
      },
    }),
  };
  const client = createOpencodeClient(config);
  const skillClient = createSkillClient(config);
  const app = Object.assign(client.app, { skills: skillClient.app.skills.bind(skillClient.app) });
  const input = {
    client: Object.assign(client, { app }),
    project: currentProject(context),
    directory,
    worktree: context.location.project.directory,
    serverUrl: loopback.url,
    $,
    experimental_workspace: {
      register(_type: string, _adapter: WorkspaceAdapter) {
        unsupported("experimental_workspace.register");
      },
    },
  } satisfies PluginInput;
  return {
    input,
    sessionState,
    observer,
    subagents: (parentID) => events.subagents(parentID),
    watchSubagents: (request, signal) => events.watchSubagents(request, signal),
    start: async (hooks, omo = { notices: true }) => {
      if (!omo.notices) holds.stop();
      if (omo.taskTtlMs !== undefined) holds.expireLaunchesAfter(omo.taskTtlMs);
      await events.start(hooks, omo.notices);
      started = true;
    },
    stop: async () => {
      await events.stop();
      retries.stop();
      waits.clear();
      holds.stop();
    },
    close: async () => {
      closed = true;
      unregister();
      unobserve();
      await Promise.all([events.stop(), loopback.release(successorMs)]);
      retries.stop();
      waits.clear();
      holds.stop();
    },
  };
}
