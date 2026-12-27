import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@opencode/plugin";
import type {
  SessionInfo,
  SessionMessageCompactionCompleted,
  SessionMessageInfo,
} from "@opencode/client";
import type { SessionCompaction } from "@opencode/plugin/promise/session";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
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
import { type TodoSource, completedBoundary, todoSource } from "./todo-source.js";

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
/** The last list written, apart from the checkpoints, so storing one never overwrites the other. */
export const writtenTodosKey = (sessionID: string): string => `omsago.todo-written:${sessionID}`;
type Options = { readonly signal: AbortSignal };

function legacyTodos(todos: readonly NativeTodo[]): Todo[] {
  return todos.map((todo) => ({
    content: todo.content,
    status: todo.status,
    priority: TodoPriority.Medium,
  }));
}

function writtenTodos(state: {
  readonly input: unknown;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}) {
  // The record's input precedes execute.before; the native result describes what ran.
  const result = state.metadata?.[nativeTodoListKey];
  return result === undefined
    ? todoInput.safeParse(state.input).data?.todos
    : nativeTodos.safeParse(result).data;
}

/** What a session's compactions left to find its list by. */
interface Stored {
  readonly checkpoints: Checkpoints;
  readonly written: NativeTodo[] | undefined;
}

async function readStored(storage: Plugin.Context["storage"], sessionID: string): Promise<Stored> {
  const [saved, written] = await Promise.all([
    storage.get(todoCheckpointKey(sessionID)),
    storage.get(writtenTodosKey(sessionID)),
  ]);
  return {
    checkpoints: checkpoints.safeParse(saved).data ?? [],
    written: nativeTodos.safeParse(written).data,
  };
}

/**
 * Keeps the list a finished `todowrite` ran with. A compaction that uses a background summary runs
 * no hook, so a list written since that request is in no checkpoint. OpenCode records the call only
 * once this hook returns, so no compaction can hide a write from it.
 */
export async function keepWrittenTodos(
  storage: Pick<Plugin.Context["storage"], "set">,
  event: ToolHooks["execute.after"],
): Promise<void> {
  // Code Mode records its own call, so no session record or compaction shows the inner one.
  if (event.tool !== NativeTool.TodoWrite || event.codemode || event.status === "error") return;
  const todos = writtenTodos({ input: event.input, metadata: event.result.metadata });
  if (todos !== undefined) await storage.set(writtenTodosKey(event.sessionID), todos);
}

// OpenCode 2.6.7 renders each hidden tail call on a line of its own, its input whole, and its
// outcome on the next line.
const renderedCall = `[Assistant tool call]: ${NativeTool.TodoWrite}(`;
const renderedError = "[Tool error]: ";

/** The rendered input of the last `todowrite` that did not fail. */
function lastRenderedWrite(recent: string): string | undefined {
  const lines = recent.split("\n");
  return lines
    .findLast(
      (line, i) =>
        line.startsWith(renderedCall) && lines[i + 1]?.startsWith(renderedError) !== true,
    )
    ?.slice(renderedCall.length, -1);
}

function parsedTodos(input: string): NativeTodo[] | undefined {
  try {
    return todoInput.safeParse(JSON.parse(input)).data?.todos;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function checkpointAt(boundary: SessionMessageCompactionCompleted, stored: Stored) {
  const exact = stored.checkpoints.find(
    (saved) => boundaryCheckpointID in saved && saved.boundaryID === boundary.id,
  );
  if (exact !== undefined) return exact.todos;
  const anchor = boundary.metadata?.[CompactionMetadataKey.KeepID];
  const recent = boundary.metadata?.[CompactionMetadataKey.Recent];
  if (typeof anchor !== "string" || typeof recent !== "string") return undefined;
  const later = lastRenderedWrite(recent);
  if (later === undefined)
    return stored.checkpoints.find(
      (saved) => anchorCheckpointID in saved && saved.anchorID === anchor,
    )?.todos;
  // The text only confirms that the kept list is the last one written, and never supplies one: a
  // user or a tool can put the same words in it.
  return isDeepStrictEqual(parsedTodos(later), stored.written) ? stored.written : undefined;
}

async function sourceList(
  source: TodoSource,
  stored: () => Stored | Promise<Stored>,
): Promise<NativeTodo[] | undefined> {
  switch (source.kind) {
    case "none":
      return [];
    case "write":
      return writtenTodos(source.run.state);
    case "checkpoint":
      return checkpointAt(source.boundary, await stored());
    default:
      return assertNever(source);
  }
}

async function nativeList(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  stored: () => Stored | Promise<Stored>,
): Promise<NativeTodo[] | undefined> {
  const source = todoSource(session, records);
  return source === undefined ? undefined : await sourceList(source, stored);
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
  const stored = await readStored(storage, session.id);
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
  const todos = await sourceList(source, () => readStored(storage, sessionID));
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
    todos = await nativeList(session, records, () => readStored(context.storage, sessionID));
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
