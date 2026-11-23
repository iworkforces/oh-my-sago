import type { Plugin } from "@opencode/plugin";
import type {
  SessionInfo,
  SessionMessageAssistantTool,
  SessionMessageCompactionCompleted,
  SessionMessageInfo,
} from "@opencode/client";
import type { SessionCompaction } from "@opencode/plugin/promise/session";
import type { Todo } from "@opencode-ai/sdk/v2";
import { z } from "zod";
import {
  AssistantContentKind,
  CompactionStatus,
  ErrorName,
  NativeTool,
  RecordType,
  TodoPriority,
  ToolRunStatus,
  todoStatuses,
} from "../enums.js";
import { nativeTodoListKey } from "../native-todo.js";
import { BridgeError } from "./errors.js";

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
// OpenCode 2.3.2 assigns copied records msg_<fork event ID>_<sequence>.
const forkedMessageID = /^msg_[a-zA-Z0-9]{26}_\d+$/;
type Options = { readonly signal: AbortSignal };

function legacyTodos(todos: readonly NativeTodo[]): Todo[] {
  return todos.map((todo) => ({
    content: todo.content,
    status: todo.status,
    priority: TodoPriority.Medium,
  }));
}

function latestTodoRun(records: readonly SessionMessageInfo[]) {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record?.type !== RecordType.Assistant) continue;
    const tool = record.content.findLast(
      (part): part is SessionMessageAssistantTool =>
        part.type === AssistantContentKind.Tool &&
        part.name === NativeTool.TodoWrite &&
        part.state.status === ToolRunStatus.Completed,
    );
    if (tool?.state.status === ToolRunStatus.Completed)
      return { assistantMessageID: record.id, id: tool.id, state: tool.state };
  }
  return undefined;
}

function writtenTodos(state: NonNullable<ReturnType<typeof latestTodoRun>>["state"]) {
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

function completedBoundary(records: readonly SessionMessageInfo[]) {
  return records.findLast(
    (r) => r.type === RecordType.Compaction && r.status === CompactionStatus.Completed,
  );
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

async function nativeList(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
  readStored: () => Checkpoints | Promise<Checkpoints>,
): Promise<NativeTodo[] | undefined> {
  const owned =
    session.fork === undefined ? records : records.filter((r) => !forkedMessageID.test(r.id));
  const revertID = session.revert?.messageID;
  if (session.fork !== undefined && revertID !== undefined && forkedMessageID.test(revertID))
    return [];
  const end = revertID === undefined ? owned.length : owned.findIndex((r) => r.id === revertID);
  if (end < 0) return undefined;
  const visible = owned.slice(0, end);
  const written = latestTodoRun(visible);
  if (written !== undefined) return writtenTodos(written.state);
  // This API omits tool records before the last completed compaction. A prior tool
  // observation alone cannot prove what that compaction hid.
  const boundary = completedBoundary(owned);
  if (boundary === undefined) return [];
  if (end < owned.indexOf(boundary)) return undefined;
  return checkpointAt(boundary, await readStored());
}

/** Capture the visible native list before this compaction hides its source records. */
export async function checkpointTodos(
  context: Plugin.Context,
  request: Pick<SessionCompaction, "sessionID" | "messages">,
  options: Options,
): Promise<void> {
  const { sessionID } = request;
  const [session, records] = await Promise.all([
    context.session.get({ sessionID }, options),
    context.session.context({ sessionID }, options),
  ]);
  if (session.location.directory !== context.location.directory) return;
  const boundary = records.findLast(
    (r) => r.type === RecordType.Compaction && r.status === CompactionStatus.Running,
  );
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
  const stored = await readCheckpoints(context.storage, sessionID);
  const source = anchor === undefined ? records : records.slice(0, records.indexOf(anchor));
  const todos = await nativeList(session, source, () => stored);
  if (todos === undefined) return;
  const candidate =
    boundary === undefined ? { anchorID: captured.id, todos } : { boundaryID: captured.id, todos };
  const completed = completedBoundary(records);
  const effective = completed === undefined ? undefined : checkpointAt(completed, stored);
  // A failed, interrupted, or unused candidate does not replace the effective boundary.
  options.signal.throwIfAborted();
  await context.storage.set(
    todoCheckpointKey(sessionID),
    completed === undefined || effective === undefined
      ? [candidate]
      : [{ boundaryID: completed.id, todos: effective }, candidate],
  );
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

/**
 * Returns the current list only if this successful call still owns it.
 * Tool events carry no tool name, so the call is identified from the session's tool records.
 */
export async function currentTodoUpdate(
  session: Plugin.Context["session"],
  observation: {
    readonly sessionID: string;
    readonly assistantMessageID: string;
    readonly id: string;
    readonly records: readonly SessionMessageInfo[];
  },
  options: Options,
): Promise<Todo[] | undefined> {
  const { records, sessionID, assistantMessageID, id } = observation;
  const latest = latestTodoRun(records);
  if (latest?.assistantMessageID !== assistantMessageID || latest.id !== id) return undefined;
  // Another write can finish while this event still holds an older batch snapshot.
  const current = latestTodoRun(await session.context({ sessionID }, options));
  if (current?.assistantMessageID !== assistantMessageID || current.id !== id) return undefined;
  const todos = writtenTodos(current.state);
  return todos === undefined ? undefined : legacyTodos(todos);
}
