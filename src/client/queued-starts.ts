import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { driftedContract } from "../drift.js";
import { NativeTool, TodoStatus } from "../enums.js";
import { stoppedSince } from "./omo-files.js";
import { isBusy } from "./sessions.js";
import { raceAbort } from "./signal.js";
import { sessionTodos } from "./todos.js";

const OmoTaskRegistryKey = {
  Global: "__omoBackgroundTaskRegistry",
  ActiveTasks: "activeTasks",
} as const;

function taskRegistry(): object | undefined {
  const registry: unknown = Reflect.get(globalThis, OmoTaskRegistryKey.Global);
  return typeof registry === "object" && registry !== null ? registry : undefined;
}

/**
 * OmO 5.1.81 registers a live snapshot reader for each task. bindAttemptSession projects the
 * current attempt onto that snapshot before prompting the child. Retries append another attempt
 * and have their own parent notice. Read only: never create or modify OmO's cross-runtime registry.
 */
function activeTasks(): ReadonlyMap<unknown, unknown> | undefined {
  const registry = taskRegistry();
  if (registry === undefined) return undefined;
  const tasks: unknown = Reflect.get(registry, OmoTaskRegistryKey.ActiveTasks);
  return tasks instanceof Map ? tasks : undefined;
}

type Reader = () => unknown;

function isReader(value: unknown): value is Reader {
  return typeof value === "function";
}

const OmoBackgroundStatus = {
  Pending: "pending",
  Running: "running",
  Completed: "completed",
  Error: "error",
  Cancelled: "cancelled",
  Interrupt: "interrupt",
} as const;

/** A registered task as OmO 5.1.84 shapes it, in any state, after any number of attempts. */
const registryTask = z.object({
  id: z.string(),
  parentSessionId: z.string(),
  queuedAt: z.date(),
  sessionId: z.string().optional(),
  status: z.enum(OmoBackgroundStatus),
  attempts: z.array(z.object({ attemptNumber: z.number().int().positive() })).nonempty(),
});
/** A task on its first attempt that OmO has yet to start or still runs. */
const firstAttempt = registryTask.extend({
  status: z.enum([OmoBackgroundStatus.Pending, OmoBackgroundStatus.Running]),
  attempts: z.tuple([z.object({ attemptNumber: z.literal(1) })]),
});

/**
 * A task on its first attempt that OmO has yet to start or still runs. A retried or finished task
 * is left out as such; one OmO no longer shapes as it did is left out and reported once.
 */
function binding(read: Reader, taskID: string, parentID: string) {
  const snapshot = read();
  const task = firstAttempt.safeParse(snapshot);
  if (!task.success) {
    const registered = registryTask.safeParse(snapshot);
    if (!registered.success)
      driftedContract("background task registry", {
        taskID,
        fields: [...new Set(registered.error.issues.map(({ path }) => path.join(".")))],
      });
    return undefined;
  }
  return task.data.id === taskID && task.data.parentSessionId === parentID ? task.data : undefined;
}

type Launch = {
  readonly parentID: string;
  readonly messageID: string;
  attempts: number;
  done: boolean;
  delivery?: Promise<void>;
};

/** The primary request hook runs before the model, even if the native event stream is behind. */
export class QueuedStarts {
  readonly #context: Plugin.Context;
  readonly #signal: AbortSignal;
  /** A launch and its admission promise disappear when OmO retires its reader. */
  readonly #launches = new WeakMap<Reader, Launch>();

  constructor(context: Plugin.Context, signal: AbortSignal) {
    this.#context = context;
    this.#signal = signal;
  }

  queued(parentID: string, taskID: string): void {
    if (this.#signal.aborted) return;
    const tasks = activeTasks();
    const read = tasks?.get(taskID);
    // OmO archives a fast task, so an ID its registry lacks is normal. A registry laid out
    // otherwise, or a reader that is not a function, is drift, and the launch goes unbound.
    if (tasks === undefined || (read !== undefined && !isReader(read))) {
      driftedContract("background task registry layout", {
        anchor:
          taskRegistry() === undefined
            ? OmoTaskRegistryKey.Global
            : tasks === undefined
              ? OmoTaskRegistryKey.ActiveTasks
              : "reader",
      });
      return;
    }
    if (!isReader(read) || this.#launches.has(read)) return;
    const task = binding(read, taskID, parentID);
    if (task === undefined) return;
    const launch: Launch = {
      parentID,
      messageID: `msg_${crypto.randomUUID()}`,
      attempts: 0,
      done: false,
    };
    this.#launches.set(read, launch);
    // The child's execution may already have started when the pending metadata arrives.
    if (task.status === OmoBackgroundStatus.Running && task.sessionId !== undefined)
      void this.#notify(read, taskID, launch, task.sessionId);
  }

  async running(childID: string): Promise<void> {
    if (this.#signal.aborted) return;
    for (const [id, read] of activeTasks() ?? []) {
      if (typeof id !== "string" || !isReader(read)) continue;
      const launch = this.#launches.get(read);
      if (launch === undefined) continue;
      const task = binding(read, id, launch.parentID);
      if (task?.status === OmoBackgroundStatus.Running && task.sessionId === childID) {
        await this.#notify(read, id, launch, childID);
        return;
      }
    }
  }

  async #notify(read: Reader, taskID: string, launch: Launch, childID: string): Promise<void> {
    if (launch.done || (launch.attempts >= 2 && !launch.delivery)) return;
    // Share the checks as well as the actual send across concurrent running signals.
    launch.delivery ??= this.#deliver(read, taskID, launch, childID)
      .catch((error: unknown) => {
        if (!this.#signal.aborted)
          console.warn("omsago: Could not deliver a queued task start", {
            parentID: launch.parentID,
            childID,
            error,
          });
      })
      .finally(() => {
        delete launch.delivery;
      });
    await launch.delivery;
  }

  async #deliver(read: Reader, taskID: string, launch: Launch, childID: string): Promise<void> {
    const { parentID } = launch;
    const signal = this.#signal;
    const options = { signal };
    const [todos, child] = await raceAbort(
      signal,
      Promise.all([
        sessionTodos(this.#context, parentID, options),
        this.#context.session.get({ sessionID: childID }, options),
      ]),
    );
    const task = binding(read, taskID, parentID);
    if (
      signal.aborted ||
      child.parentID !== parentID ||
      child.location.directory !== this.#context.location.directory ||
      child.time.idle !== undefined ||
      !isBusy(child) ||
      activeTasks()?.get(taskID) !== read ||
      task?.status !== OmoBackgroundStatus.Running ||
      task.sessionId !== childID ||
      stoppedSince(child.location.directory, parentID, task.queuedAt.getTime())
    )
      return;

    if (todos.some((todo) => todo.status === TodoStatus.Pending)) {
      // Reuse the inbox ID: the host may have admitted a send whose acknowledgement was lost.
      launch.attempts++;
      await raceAbort(
        signal,
        this.#context.session.synthetic(
          {
            sessionID: parentID,
            id: launch.messageID,
            description: "Queued background task started",
            text: `Previously queued task ${taskID} started in child session ${childID}. If it corresponds to an existing ${TodoStatus.Pending} Todo, use ${NativeTool.TodoWrite} now to mark it ${TodoStatus.InProgress} and preserve every other row. Do not create a Todo or wait for completion.`,
            metadata: { source: "omsago.queued-start", taskID, childID },
            delivery: "steer",
            resume: true,
          },
          options,
        ),
      );
    }
    launch.done = true;
  }
}
