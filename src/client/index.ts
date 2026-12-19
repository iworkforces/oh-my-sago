import { $ } from "bun";
import type { Plugin } from "@opencode/plugin";
import type { SessionInfo } from "@opencode/client";
import type { PluginInput, WorkspaceAdapter } from "@opencode-ai/plugin";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { createOpencodeClient as createSkillClient } from "@opencode-ai/sdk/v2";
import { z } from "zod";
import type { AgentTuning } from "../domains/agents.js";
import type { LegacyObserver } from "../domains/tools.js";
import { driftedContract, warnOnce } from "../drift.js";
import { BackgroundWorkKind, ErrorName, LegacyTool, SessionOperation } from "../enums.js";
import type { Subagent, SubagentWatchInput, SubagentWatchSnapshot } from "../subagents.js";
import { type ToastEmitter, toast, toastEvent } from "../toast.js";
import { currentProject, discoveryRoute } from "./discovery.js";
import { BridgeError, errorResponse, unsupported } from "./errors.js";
import { type LegacyEventSink, clientEvents } from "./events.js";
import { LegacyMethod, LegacyPath, LegacyQuery, legacySessionSegment } from "./http.js";
import { cancelledTasks, taskTitles } from "./notices.js";
import { stoppedSince } from "./omo-files.js";
import { body } from "./requests.js";
import {
  BackgroundWaits,
  type IdleHoldBounds,
  type IdleHoldHandOff,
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
   * Sees OmO's tools and commands: the metadata or call_omo_agent result that pairs a background
   * task with its session, or names a task OmO launched without starting it or runs in a session
   * within the call, the tasks `background_cancel` cancelled, and continuation stopping in a
   * session. A closed bridge passes what it sees to the open one, which links a session it has yet
   * to adopt once it does.
   */
  readonly observer: LegacyObserver;
  /** A session's descendants doing work now, oldest first; empty for none. */
  readonly subagents: (parentID: string) => Subagent[];
  readonly watchSubagents: (
    input: SubagentWatchInput,
    signal: AbortSignal,
  ) => Promise<SubagentWatchSnapshot>;
  readonly start: (hooks: LegacyEventSink, omo?: OmoSetup) => Promise<void>;
  /**
   * Stops event delivery while the legacy client keeps answering requests. Every part stops even
   * when one fails, and the first failure is rethrown.
   */
  readonly stop: () => Promise<void>;
  /**
   * Stops event delivery, releases OmO's loopback listener, which the last bridge in the process
   * stops, and forgets every session; idempotent. Later legacy client requests go to an open
   * bridge for the same directory, waiting for a reloaded one up to `successorMs`, and fail with
   * 503 when none opens. A session read made during a session's work does not wait: when the
   * directory has no open bridge, one of another directory answers it for that session's location.
   * The children this bridge adopted go to the next bridge that starts in the directory within that
   * window, with background waits and notice admissions.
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
  /** How long to retain an unpaired launch before checking for an orphan; 30 minutes by default. */
  readonly taskTtlMs?: number;
  /** The request options of OmO's agent definitions, which the agent listing reports as v1 did. */
  readonly agentTuning?: AgentTuning;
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
/** That metadata as OmO starts or continues the task, with its prompt, which a read lacks. */
const startedTask = backgroundTask.extend({ prompt: z.string() });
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
/** What `background_output` reads of a task OmO has yet to start, which needs nothing. */
const pendingTask = launchedTask.omit({ prompt: true });
const taskKey = "backgroundTaskId" satisfies keyof z.infer<typeof backgroundTask>;
/** OmO's `skill` tool runs a command by its name, with or without the slash. */
const skillCall = z.object({ name: z.string() });
/**
 * call_omo_agent has no task ID in its progress metadata, only in its result's fixed prefix, which
 * names the task's session, or `pending` for a task OmO has yet to start.
 */
const agentResult =
  /^Background agent task launched successfully\.\n\nTask ID: (bg_[0-9a-f]{8})\nSession ID: (\S+)\n/;
const agentLaunch = "Background agent task launched successfully.";
const pendingSession = "pending";

const methods: readonly string[] = Object.values(LegacyMethod);
const routeSegments: readonly string[] = [
  legacySessionSegment,
  ...Object.values(SessionOperation),
  ...Object.values(LegacyPath).flatMap((route) => route.split("/").filter(Boolean)),
];

/**
 * Names the legacy operation of a request from fixed names alone, such as
 * `POST /session/{id}/prompt_async`: any other method or segment, such as an ID, reads as a
 * placeholder, so the name carries nothing the request sent.
 */
function operationOf(method: string, path: readonly string[]): string {
  const known = methods.find((name) => name === method) ?? "{method}";
  const route = path.map((segment) => routeSegments.find((name) => name === segment) ?? "{id}");
  return `${known} /${route.join("/")}`;
}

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
/**
 * The one session loopback every bridge in the process shares; see `leaseLoopback`. Bridges of
 * versions before this keep a Map of listeners by directory under `omsago.bridge.loopbacks.v1`,
 * which is not this slot's: they replace a registry that is not a Map.
 */
const sessionLoopbackKey = Symbol.for("omsago.bridge.session-loopback.v1");
/**
 * What closed bridges handed on, by directory, for the next bridge that starts there within
 * their hand-off window. Keep the v1 envelope readable by old bridges: new fields are optional.
 */
const handOffsKey = Symbol.for("omsago.bridge.handoffs.v1");
/**
 * Running bridges by directory, each as a function without arguments that claims what was handed on
 * there. A bridge that claims a hand-off and cannot hold it parks it again, and a bridge that started
 * after the hand-off but before that, such as one for another workspace of the directory, takes it.
 */
const claimersKey = Symbol.for("omsago.bridge.claimers.v1");
const successorPollMs = 50;
/** How long a starting bridge waits to look up the sessions a closed one handed on. */
const takeOverMs = 5_000;

function isMap(value: unknown): value is Map<unknown, unknown> {
  return value instanceof Map;
}

function isSet(value: unknown): value is Set<unknown> {
  return value instanceof Set;
}

function isRoute(value: unknown): value is Route {
  return typeof value === "function";
}

function isClaimer(value: unknown): value is () => void {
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

function register(key: symbol, directory: string, entry: unknown): () => boolean {
  const registry = sharedRegistry(key);
  const existing = registry.get(directory);
  const entries = isSet(existing) ? existing : new Set<unknown>();
  entries.add(entry);
  registry.set(directory, entries);
  return () => {
    const removed = entries.delete(entry);
    if (entries.size === 0 && registry.get(directory) === entries) registry.delete(directory);
    return removed;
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

const handedLaunch = z.object({
  taskID: z.string(),
  titles: z.array(z.string()),
  prompt: z.string(),
  order: z.number(),
  recorded: z.number(),
});
const parkedHandOff = z.object({
  expires: z.number(),
  handed: z.number().optional(),
  handOff: z.object({
    children: z.array(
      z.object({
        sessionID: z.string(),
        parentID: z.string(),
        created: z.number(),
        title: z.string().nullable(),
        tasks: z.array(z.string()),
        synchronous: z.boolean().optional(),
        assigned: z.object({ launch: handedLaunch, order: z.number() }).nullable(),
        started: z.boolean(),
        firstPrompt: z.string().nullable(),
        runningSince: z.number().nullable(),
        ranOnce: z.boolean(),
      }),
    ),
    launches: z.array(handedLaunch.extend({ parentID: z.string() })),
    notices: z.array(
      z.object({ parentID: z.string(), owed: z.array(z.string()), until: z.number() }),
    ),
    checked: z.number().nullable(),
    waits: z
      .array(
        z.object({
          sessionID: z.string(),
          work: z.array(z.enum(BackgroundWorkKind)),
          recorded: z.number(),
          idle: z.number().nullable(),
        }),
      )
      .optional(),
    admissions: z
      .array(
        z.object({ sessionID: z.string(), notice: z.string(), id: z.string(), at: z.number() }),
      )
      .optional(),
  }),
});

type ParkedHandOff = z.infer<typeof parkedHandOff>;
type ClaimedHandOff = { readonly entry: object; readonly data: ParkedHandOff };

function readHandOff(entry: unknown): ClaimedHandOff | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  try {
    const result = parkedHandOff.safeParse(entry);
    return result.success ? { entry, data: result.data } : undefined;
  } catch {
    return undefined;
  }
}

function lapsed(directory: string): void {
  warnOnce(
    "handoff",
    `handoff\nexpired\n${Bun.hash(directory)}`,
    "omsago: A bridge handoff expired unclaimed",
    {
      directory,
    },
  );
}

/** Offers a hand-off to the running bridges and leaves it there for a successor for time left. */
function park(directory: string, entry: object, expires: number): void {
  const ms = expires - Date.now();
  if (ms <= 0) {
    lapsed(directory);
    return;
  }
  const unpark = register(handOffsKey, directory, entry);
  setTimeout(() => {
    if (unpark()) lapsed(directory);
  }, ms).unref();
  const claimers = sharedRegistry(claimersKey).get(directory);
  if (isSet(claimers)) for (const claim of [...claimers]) if (isClaimer(claim)) claim();
}

/**
 * Takes what closed bridges in the directory handed on and did not let lapse, or with `since`, only
 * what they handed on by then.
 */
function claimHandOffs(directory: string, since?: number): ClaimedHandOff[] {
  const registry = sharedRegistry(handOffsKey);
  const entries = registry.get(directory);
  if (!isSet(entries)) return [];
  const now = Date.now();
  const claimed: ClaimedHandOff[] = [];
  for (const entry of entries) {
    const parked = readHandOff(entry);
    if (parked === undefined) {
      // Another version may understand this entry. Leave its expiry to the parker's timer.
      warnOnce(
        "handoff",
        `handoff\nunreadable\n${Bun.hash(directory)}`,
        "omsago: Skipping an unreadable bridge handoff",
        {
          directory,
        },
      );
      continue;
    }
    const { expires, handed } = parked.data;
    if (expires > now) {
      if (since !== undefined && (handed === undefined || handed > since)) continue;
      claimed.push(parked);
    } else lapsed(directory);
    entries.delete(entry);
  }
  if (entries.size === 0 && registry.get(directory) === entries) registry.delete(directory);
  return claimed;
}

/** Leaves a claim this bridge cannot hold for the next bridge, for the time it had left. */
function unclaim(directory: string, claimed: ClaimedHandOff): void {
  // Keep fields parsing stripped, but give this parking its own identity for the expiry timer.
  park(directory, { ...claimed.entry }, claimed.data.expires);
}

/**
 * The sessions of what was handed on that are still in this location. A session that is gone or
 * cannot be read within `signal` is left out.
 */
async function stillHere(
  context: Plugin.Context,
  handOffs: readonly ClaimedHandOff[],
  signal: AbortSignal,
): Promise<Map<string, SessionInfo>> {
  const sessions = new Set<string>();
  for (const {
    data: { handOff },
  } of handOffs) {
    for (const { sessionID } of handOff.children) sessions.add(sessionID);
    for (const { parentID } of [...handOff.launches, ...handOff.notices]) sessions.add(parentID);
    for (const { sessionID } of handOff.waits ?? []) sessions.add(sessionID);
    for (const { sessionID } of handOff.admissions ?? []) sessions.add(sessionID);
  }
  const kept = new Map<string, SessionInfo>();
  await Promise.all(
    [...sessions].map(async (sessionID) => {
      try {
        const session = await raceAbort(signal, context.session.get({ sessionID }, { signal }));
        if (session.location.directory === context.location.directory) kept.set(sessionID, session);
      } catch (error) {
        // A startup that failed put this child back for the next bridge to look up.
        if (signal.aborted && error instanceof Error && error.name === ErrorName.Abort) return;
        if (!(error instanceof Error && error.name === ErrorName.SessionNotFound))
          console.warn("omsago: Could not take over a session a closed bridge handed on", {
            sessionID,
            error,
          });
      }
    }),
  );
  return kept;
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
 * request that way. Its /global/health probes read the 404 as no server running, unless OmO's tmux
 * integration is on: OmO then takes a `serverUrl` it was given for the server of its own process
 * and skips the probe, so its panes would attach to this listener, which serves nothing. `loadOmo`
 * keeps those panes off, and the listener's lifetime stays `leaseLoopback`'s.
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

/** The process's loopback, shared on `globalThis` with every version of this module. */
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
 * OmO keeps the `serverUrl` its runtime started with, and the session tools of every instance go
 * through the client of the one it set up last. That instance's address has to answer while any
 * bridge is open, even when none is open in its own directory, so every bridge in the process
 * shares one listener, which outlives the last of them by the hand-off window. A reloaded bridge
 * adopts it, and a closed runtime keeps an address that answers rather than one that refuses and
 * sends OmO to its file storage.
 */
function leaseLoopback(placeholder: URL): Lease {
  const found: unknown = Reflect.get(globalThis, sessionLoopbackKey);
  let loopback: Loopback;
  if (isLoopback(found)) loopback = found;
  else {
    const listener = notFoundListener();
    if (listener === undefined) return { url: placeholder, release: () => Promise.resolve() };
    loopback = { url: listener.url, stop: listener.stop, holders: new Set(), expiry: undefined };
    Reflect.set(globalThis, sessionLoopbackKey, loopback);
  }
  clearTimeout(loopback.expiry);
  loopback.expiry = undefined;
  const holder = Symbol("omsago.bridge.loopback.holder");
  loopback.holders.add(holder);
  const stop = (): Promise<void> => {
    if (Reflect.get(globalThis, sessionLoopbackKey) === loopback)
      Reflect.deleteProperty(globalThis, sessionLoopbackKey);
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

type Transport = {
  readonly fetch: ((input: string | Request | URL, init?: RequestInit) => Promise<Response>) & {
    readonly preconnect: () => void;
  };
  /** Where the bridge's clients and the route registry send requests; follows `retire`. */
  readonly forward: Route;
  /** Sends every later request to `next` alone, so the transport keeps nothing else of the bridge. */
  readonly retire: (next: Route) => void;
};

/**
 * OmO keeps each legacy client it was given, and so its transport, after the bridge closes. Built
 * outside the bridge's scope, the transport reaches the bridge only through its current target.
 */
function bridgeTransport(internalUrl: URL, open: Route): Transport {
  let target = open;
  const forward: Route = (request) => target(request);
  const fetch = async (input: string | Request | URL, init?: RequestInit): Promise<Response> => {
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
  return {
    fetch: Object.assign(fetch, {
      preconnect() {
        unsupported("fetch.preconnect");
      },
    }),
    forward,
    retire(next) {
      target = next;
    },
  };
}

/**
 * A GET that lists or reads sessions, which any bridge answers from the host's records of the
 * session; a todo list reads as empty where the answering location offers no `todowrite`. The
 * status map is a bridge's own and is not a session read.
 */
function isSessionRead(request: Request): boolean {
  const [segment, operation] = new URL(request.url).pathname.split("/").filter(Boolean);
  return (
    request.method === LegacyMethod.Get &&
    segment === legacySessionSegment &&
    operation !== SessionOperation.Status
  );
}

/** The last open bridge the registry lists, in any directory, with the directory it serves. */
function openBridge(): { readonly directory: string; readonly route: Route } | undefined {
  let found: { readonly directory: string; readonly route: Route } | undefined;
  for (const [directory, entries] of sharedRegistry(routesKey))
    if (typeof directory === "string" && isSet(entries))
      for (const entry of entries) if (isRoute(entry)) found = { directory, route: entry };
  return found;
}

/** The request as another directory's bridge reads it: the client's own directory becomes its. */
function inDirectory(request: Request, from: string, to: string): Request {
  const url = new URL(request.url);
  if (url.searchParams.get(LegacyQuery.Directory) !== from) return request;
  url.searchParams.set(LegacyQuery.Directory, to);
  return new Request(url.toString(), request);
}

/**
 * A closed bridge's route: the latest open bridge in its directory answers, waiting up to
 * `successorMs` for a reloaded one, or 503. A session read made during a session's work does not
 * wait for a bridge that may never open: the host unloads an idle location, and OmO's session tools
 * still go through the client of the instance it set up last. An open bridge of another directory
 * answers it for that session's location, for as long as the work lasts. It holds only the
 * directory and that window.
 */
function handOffRoute(directory: string, successorMs: number, own: Route): Route {
  return async (request) => {
    const sessionRead = isSessionRead(request);
    const deadline = Date.now() + successorMs;
    for (;;) {
      const next = successor(routesKey, directory, own, isRoute);
      if (next !== undefined) return await next(request);
      // Asked on every pass: the work behind a read can end while this waits.
      const working = sessionRead && attributedSession() !== undefined;
      const elsewhere = working ? openBridge() : undefined;
      if (elsewhere !== undefined)
        return await elsewhere.route(inDirectory(request, directory, elsewhere.directory));
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new BridgeError(503, "The client bridge is closed");
      await raceAbort(request.signal, pause(Math.min(successorPollMs, remaining)));
    }
  };
}

/** OmO keeps this too, so it is shared rather than built in a bridge's scope. */
const workspaces: PluginInput["experimental_workspace"] = {
  register(_type: string, _adapter: WorkspaceAdapter) {
    unsupported("experimental_workspace.register");
  },
};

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
  const claiming = new Set<ClaimedHandOff>();
  let acceptingHandOffs = true;
  let started = false;
  let leaving = false;
  // The old client can reach this route during setup. Let it see the pending session state
  // without taking the hand-off before start() knows whether it can keep it.
  function* pendingHandOffs(): Iterable<ParkedHandOff["handOff"]> {
    if (leaving || !acceptingHandOffs) return;
    for (const { data } of claiming) yield data.handOff;
    if (started) return;
    const entries = sharedRegistry(handOffsKey).get(directory);
    if (!isSet(entries)) return;
    const now = Date.now();
    for (const entry of entries) {
      const snapshot = readHandOff(entry)?.data;
      if (snapshot !== undefined && snapshot.expires > now) yield snapshot.handOff;
    }
  }
  const sessions = sessionRoutes(context, {
    state: sessionState,
    retries,
    waits,
    holds,
    pendingHandOffs,
  });
  const events = clientEvents(context, retries, waits, holds, sessionState);
  let agentTuning: AgentTuning = new Map();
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
  const loopback = leaseLoopback(internalUrl);
  const route = async (request: Request): Promise<Response> => {
    let path: readonly string[] = [];
    try {
      const url = new URL(request.url);
      path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (path[0] === legacySessionSegment) return await sessions(request, path);
      if (request.method === LegacyMethod.Post && url.pathname === LegacyPath.ShowToast)
        return await showToast(request);
      return await discoveryRoute(context, request, { started, agentTuning });
    } catch (error) {
      // OmO reads a resolved todo or status error response as an empty answer, but not a rejection.
      if (
        request.signal.aborted ||
        error instanceof TodoLookupUnavailable ||
        error instanceof SessionLookupUnavailable ||
        !(error instanceof Error)
      )
        throw error;
      if (error instanceof z.ZodError)
        driftedContract("legacy request", {
          operation: operationOf(request.method, path),
          issues: error.issues.map(({ path: field, code }) => ({ path: field, code })),
        });
      if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof URIError)
        return errorResponse(new BridgeError(400, error.message));
      return errorResponse(error);
    }
  };
  // The bridge does not turn caller abandonment into a session interrupt.
  const transport = bridgeTransport(internalUrl, (request) =>
    raceAbort(request.signal, route(request)),
  );
  const unregister = register(routesKey, directory, transport.forward);
  const observed: LegacyObserver = {
    toolMetadata(sessionID, metadata) {
      const task = backgroundTask.safeParse(metadata);
      if (task.success) {
        holds.link(
          task.data.sessionId,
          task.data.backgroundTaskId,
          startedTask.safeParse(metadata).success,
        );
        return;
      }
      const sync = syncTask.safeParse(metadata);
      if (sync.success) {
        holds.synchronous(sync.data.sessionId);
        return;
      }
      const launch = launchedTask.safeParse(metadata);
      if (!launch.success) {
        if (Object.hasOwn(metadata, taskKey) && !pendingTask.safeParse(metadata).success)
          driftedContract("task metadata", { anchor: taskKey });
        return;
      }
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
        const [, taskID, childID] = agentResult.exec(output) ?? [];
        if (taskID === undefined || childID === undefined) {
          if (output.startsWith(agentLaunch))
            driftedContract("call_omo_agent result", { anchor: agentLaunch });
          return;
        }
        if (childID === pendingSession) events.queued(sessionID, taskID);
        else holds.link(childID, taskID);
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
  const config = { baseUrl: internalUrl.href, directory, fetch: transport.fetch };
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
    experimental_workspace: workspaces,
  } satisfies PluginInput;
  /** What this bridge adopted, taken once before stopping releases it, and parked once closed. */
  let handOff: IdleHoldHandOff | undefined;
  let parked = false;
  // A stopped or closed bridge stops claiming and checking what was handed on.
  const taking = new AbortController();
  let discardRestoredWaits: (() => void) | undefined;
  let stopClaiming = (): void => undefined;
  const leave = (): void => {
    leaving = true;
    stopClaiming();
    discardRestoredWaits?.();
    taking.abort();
  };
  const lookUp = async (handedOn: readonly ClaimedHandOff[], signal: AbortSignal) =>
    handedOn.length === 0
      ? new Map<string, SessionInfo>()
      : await stillHere(
          context,
          handedOn,
          AbortSignal.any([signal, taking.signal, AbortSignal.timeout(takeOverMs)]),
        );
  const restoredWaits = (handedOn: readonly ClaimedHandOff[]) =>
    waits.restore(handedOn.flatMap(({ data }) => data.handOff.waits ?? []));
  // A bridge that is leaving, or whose holds stopped, keeps none of these; the next bridge can.
  const restore = (
    handedOn: readonly ClaimedHandOff[],
    found: ReadonlyMap<string, SessionInfo>,
  ): void => {
    const present = new Set(found.keys());
    for (const handed of handedOn) {
      const snapshot = handed.data.handOff;
      const kept = new Set(present);
      for (const { sessionID, parentID } of snapshot.children)
        if (found.get(sessionID)?.parentID !== parentID) kept.delete(sessionID);
      if (leaving || !holds.restore(snapshot, kept)) unclaim(directory, handed);
      else sessionState.restore(snapshot.admissions ?? [], present);
    }
  };
  const release = (): void => {
    retries.stop();
    handOff ??= holds.handOff();
    holds.stop();
  };
  return {
    input,
    sessionState,
    observer,
    subagents: (parentID) => events.subagents(parentID),
    watchSubagents: (request, signal) => events.watchSubagents(request, signal),
    start: async (hooks, omo = { notices: true }) => {
      const startedAt = Date.now();
      if (!omo.notices) holds.stop();
      if (omo.taskTtlMs !== undefined) holds.expireLaunchesAfter(omo.taskTtlMs);
      if (omo.agentTuning !== undefined) agentTuning = omo.agentTuning;
      // Without OmO's notices this bridge holds no idle, so it leaves what was handed on alone.
      acceptingHandOffs = omo.notices;
      const handedOn = leaving || !omo.notices ? [] : claimHandOffs(directory);
      for (const handed of handedOn) claiming.add(handed);
      const finishWaits = restoredWaits(handedOn);
      const discard = () => {
        finishWaits(new Map());
      };
      discardRestoredWaits = discard;
      const checks = new AbortController();
      let found: ReadonlyMap<string, SessionInfo>;
      try {
        [, found] = await Promise.all([
          events.start(hooks, omo.notices),
          lookUp(handedOn, checks.signal),
        ]);
      } catch (error) {
        checks.abort();
        discard();
        for (const handed of handedOn) unclaim(directory, handed);
        throw error;
      } finally {
        for (const handed of handedOn) claiming.delete(handed);
        if (discardRestoredWaits === discard) discardRestoredWaits = undefined;
      }
      if (!leaving) finishWaits(found);
      restore(handedOn, found);
      if (handedOn.length > 0) events.refresh();
      started = true;
      if (!omo.notices || leaving) return;
      // What was handed on before this bridge started is its to take; a later hand-off belongs to
      // the bridge that starts after it, not to one that was already running.
      const claim = (): void => {
        const claimed = claimHandOffs(directory, startedAt);
        if (claimed.length === 0) return;
        for (const handed of claimed) claiming.add(handed);
        void lookUp(claimed, taking.signal).then((located) => {
          for (const handed of claimed) claiming.delete(handed);
          if (!leaving) restoredWaits(claimed)(located);
          restore(claimed, located);
          events.refresh();
        });
      };
      stopClaiming = register(claimersKey, directory, claim);
      // Another bridge may have parked one again while this one started.
      claim();
    },
    stop: async () => {
      leave();
      try {
        await events.stop();
      } finally {
        release();
      }
    },
    close: async () => {
      leave();
      if (!closed) transport.retire(handOffRoute(directory, successorMs, transport.forward));
      closed = true;
      unregister();
      unobserve();
      const [stopped, released] = await Promise.allSettled([
        events.close(),
        loopback.release(successorMs),
      ]);
      release();
      if (!parked) {
        parked = true;
        const held = handOff ?? holds.handOff();
        const waiting = waits.handOff();
        const admissions = sessionState.handOff();
        waits.clear();
        sessionState.clear();
        if (
          successorMs > 0 &&
          held.children.length +
            held.launches.length +
            held.notices.length +
            waiting.length +
            admissions.length >
            0
        ) {
          const handed = Date.now();
          const expires = handed + successorMs;
          park(
            directory,
            { handOff: { ...held, waits: waiting, admissions }, expires, handed },
            expires,
          );
        }
      }
      if (stopped.status === "rejected") throw stopped.reason;
      if (released.status === "rejected") throw released.reason;
    },
  };
}
