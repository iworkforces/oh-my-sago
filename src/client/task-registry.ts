import { z } from "zod";
import { driftedContract } from "../drift.js";

export const OmoTaskRegistryKey = {
  Global: "__omoBackgroundTaskRegistry",
  ActiveTasks: "activeTasks",
} as const;

export function taskRegistry(): object | undefined {
  const registry: unknown = Reflect.get(globalThis, OmoTaskRegistryKey.Global);
  return typeof registry === "object" && registry !== null ? registry : undefined;
}

/**
 * OmO 5.1.81 registers a live snapshot reader for each task. bindAttemptSession projects the
 * current attempt onto that snapshot before prompting the child. Retries append another attempt
 * and have their own parent notice. Read only: never create or modify OmO's cross-runtime registry.
 */
export function activeTasks(): ReadonlyMap<unknown, unknown> | undefined {
  const registry = taskRegistry();
  if (registry === undefined) return undefined;
  const tasks: unknown = Reflect.get(registry, OmoTaskRegistryKey.ActiveTasks);
  return tasks instanceof Map ? tasks : undefined;
}

export type Reader = () => unknown;

export function isReader(value: unknown): value is Reader {
  return typeof value === "function";
}

export const OmoBackgroundStatus = {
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

/** What the bridge reads of a task on its first attempt that OmO has yet to start or still runs. */
export interface FirstAttemptTask {
  readonly queuedAt: Date;
  readonly sessionId?: string | undefined;
  readonly status: typeof OmoBackgroundStatus.Pending | typeof OmoBackgroundStatus.Running;
}

/**
 * A task on its first attempt that OmO has yet to start or still runs. A retried or finished task
 * is left out as such; one OmO no longer shapes as it did is left out and reported once.
 */
export function binding(
  read: Reader,
  taskID: string,
  parentID: string,
): FirstAttemptTask | undefined {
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

/** Whether OmO's registry still holds a parent's task as one it has yet to start or still runs. */
export function isLive(taskID: string, parentID: string): boolean {
  const read = activeTasks()?.get(taskID);
  return isReader(read) && binding(read, taskID, parentID) !== undefined;
}
