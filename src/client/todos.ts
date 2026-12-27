import type { Plugin } from "@opencode/plugin";
import type {
  SessionInfo,
  SessionMessageCompactionCompleted,
  SessionMessageInfo,
} from "@opencode/client";
import type { SessionCompaction } from "@opencode/plugin/promise/session";
import type { Todo } from "@opencode-ai/sdk/v2";
import { z } from "zod";
import {
  CompactionStatus,
  ErrorName,
  NativeTool,
  RecordType,
  TodoPriority,
  todoStatuses,
} from "../enums.js";
import { nativeTodoListKey } from "../native-todo.js";
import { BridgeError, assertNever } from "./errors.js";
import { type TodoRun, type TodoSource, completedBoundary, todoSource } from "./todo-source.js";

const nativeTodos = z.array(
  z.object({ content: z.string(), status: z.enum(todoStatuses) }).strip(),
);
const todoInput = z.object({ todos: nativeTodos });
type NativeTodo = z.infer<typeof nativeTodos>[number];
const boundaryCheckpoint = z.object({ boundaryID: z.string(), todos: nativeTodos });
const anchorCheckpoint = z.object({ anchorID: z.string(), todos: nativeTodos });
const checkpoints = z.array(z.union([boundaryCheckpoint, anchorCheckpoint])).max(2);
type Checkpoints = z.infer<typeof checkpoints>;
const boundaryCheckpointID = "boundaryID" satisfies keyof z.infer<typeof boundaryCheckpoint>;
const anchorCheckpointID = "anchorID" satisfies keyof z.infer<typeof anchorCheckpoint>;

const CompactionMetadataKey = { KeepID: "keepID", Recent: "recent" } as const;
export const todoCheckpointKey = (sessionID: string): string => `omsago.todo:${sessionID}`;
type Options = { readonly signal: AbortSignal };

function legacyTodos(todos: readonly NativeTodo[]): Todo[] {
  return todos.map((todo) => ({
    content: todo.content,
    status: todo.status,
    priority: TodoPriority.Medium,
  }));
}

function writtenTodos(state: TodoRun["state"]) {
  // The record's input precedes execute.before; the native result describes what ran.
  const result = state.metadata?.[nativeTodoListKey];
  return result === undefined
    ? todoInput.safeParse(state.input).data?.todos
    : nativeTodos.safeParse(result).data;
}

async function readCheckpoints(
  storage: Plugin.Context["storage"],
  sessionID: string,
): Promise<Checkpoints> {
  return checkpoints.safeParse(await storage.get(todoCheckpointKey(sessionID))).data ?? [];
}

function checkpointAt(boundary: SessionMessageCompactionCompleted, stored: Checkpoints) {
  const exact = stored.find(
    (saved) => boundaryCheckpointID in saved && saved.boundaryID === boundary.id,
  );
  if (exact !== undefined) return exact.todos;
  const anchor = boundary.metadata?.[CompactionMetadataKey.KeepID];
  const recent = boundary.metadata?.[CompactionMetadataKey.Recent];
  // 2.3.2 renders every hidden tail tool call here, without truncating its name.
  // Use the text only to rule out a later write, never to reconstruct one.
  if (
    typeof anchor !== "string" ||
    typeof recent !== "string" ||
    recent.includes(`[Assistant tool call]: ${NativeTool.TodoWrite}(`)
  )
    return undefined;
  return stored.find((saved) => anchorCheckpointID in saved && saved.anchorID === anchor)?.todos;
}

async function sourceList(
  source: TodoSource,
  readStored: () => Checkpoints | Promise<Checkpoints>,
): Promise<NativeTodo[] | undefined> {
  switch (source.kind) {
    case "none":
      return [];
    case "write":
      return writtenTodos(source.run.state);
    case "checkpoint":
      return checkpointAt(source.boundary, await readStored());
    default:
      return assertNever(source);
  }
}

async function nativeList(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  readStored: () => Checkpoints | Promise<Checkpoints>,
): Promise<NativeTodo[] | undefined> {
  const source = todoSource(session, records);
  return source === undefined ? undefined : await sourceList(source, readStored);
}

/**
 * The compaction these records show running. A compaction request without one asks for a summary
 * OpenCode writes in the background, long before the compaction that may use it.
 */
export function runningCompaction(
  records: readonly SessionMessageInfo[],
): SessionMessageInfo | undefined {
  return records.findLast(
    (r) => r.type === RecordType.Compaction && r.status === CompactionStatus.Running,
  );
}

/** Capture the visible native list before this compaction hides its source records. */
export async function checkpointTodos(
  storage: Plugin.Context["storage"],
  request: Pick<SessionCompaction, "messages">,
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  options: Options,
): Promise<void> {
  const boundary = runningCompaction(records);
  // A background compaction request ends before the measured assistant used as its anchor.
  const prefix =
    boundary === undefined ? new Set(request.messages.map((message) => message.id)) : undefined;
  const last = prefix === undefined ? -1 : records.findLastIndex((record) => prefix.has(record.id));
  const anchor =
    last < 0
      ? undefined
      : records
          .slice(last + 1)
          .find(
            (record) =>
              record.type === RecordType.Assistant &&
              record.time.completed !== undefined &&
              record.tokens !== undefined &&
              record.tokens.input + record.tokens.cache.read + record.tokens.cache.write > 0,
          );
  const captured = boundary ?? anchor;
  if (captured === undefined) return;
  const stored = await readCheckpoints(storage, session.id);
  const source = anchor === undefined ? records : records.slice(0, records.indexOf(anchor));
  const todos = await nativeList(session, source, () => stored);
  if (todos === undefined) return;
  const candidate =
    boundary === undefined ? { anchorID: captured.id, todos } : { boundaryID: captured.id, todos };
  const completed = completedBoundary(records);
  const effective = completed === undefined ? undefined : checkpointAt(completed, stored);
  // A failed, interrupted, or unused candidate does not replace the effective boundary.
  options.signal.throwIfAborted();
  await storage.set(
    todoCheckpointKey(session.id),
    completed === undefined || effective === undefined
      ? [candidate]
      : [{ boundaryID: completed.id, todos: effective }, candidate],
  );
}

/** The list `session.todo` answers for a source, or undefined when its checkpoint is missing. */
export async function sourceTodos(
  storage: Plugin.Context["storage"],
  sessionID: string,
  source: TodoSource,
): Promise<Todo[] | undefined> {
  const todos = await sourceList(source, () => readCheckpoints(storage, sessionID));
  return todos === undefined ? undefined : legacyTodos(todos);
}

/** The native records could not establish a list. This is not a successful empty lookup. */
export class TodoLookupUnavailable extends BridgeError {
  constructor(sessionID: string, cause?: unknown) {
    super(503, `Native todo list for session ${sessionID} is unavailable`);
    this.cause = cause;
  }
}

export async function sessionTodos(
  context: Plugin.Context,
  sessionID: string,
  options: Options,
): Promise<Todo[]> {
  let todos: NativeTodo[] | undefined;
  try {
    const [tools, session] = await Promise.all([
      context.tool.list(),
      context.session.get({ sessionID }, options),
    ]);
    if (!tools.some((tool) => tool.name === NativeTool.TodoWrite)) return [];
    const records = await context.session.context({ sessionID }, options);
    todos = await nativeList(session, records, () => readCheckpoints(context.storage, sessionID));
  } catch (error) {
    if (
      options.signal.aborted ||
      (error instanceof Error && error.name === ErrorName.SessionNotFound)
    )
      throw error;
    throw new TodoLookupUnavailable(sessionID, error);
  }
  if (todos === undefined) throw new TodoLookupUnavailable(sessionID);
  return legacyTodos(todos);
}

/** A list and the key of the write or checkpoint it comes from. */
export interface TodoUpdate {
  readonly key: string;
  readonly todos: Todo[];
}

/**
 * Returns the current list only if this successful call still owns it.
 * Tool events carry no tool name, so the call is identified from the session's tool records.
 */
export async function currentTodoUpdate(
  sessions: Plugin.Context["session"],
  observation: {
    readonly session: SessionInfo;
    readonly assistantMessageID: string;
    readonly id: string;
    readonly records: readonly SessionMessageInfo[];
  },
  options: Options,
): Promise<TodoUpdate | undefined> {
  const { records, session, assistantMessageID, id } = observation;
  const latest = todoSource(session, records);
  if (
    latest?.kind !== "write" ||
    latest.run.assistantMessageID !== assistantMessageID ||
    latest.run.id !== id
  )
    return undefined;
  // The write may have been superseded or reverted since the batch was read.
  const request = { sessionID: session.id };
  const [info, history] = await Promise.all([
    sessions.get(request, options),
    sessions.context(request, options),
  ]);
  const current = todoSource(info, history);
  if (current?.kind !== "write" || current.key !== latest.key) return undefined;
  const todos = writtenTodos(current.run.state);
  if (todos === undefined) return undefined;
  return { key: current.key, todos: legacyTodos(todos) };
}
