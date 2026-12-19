import type {
  SessionInfo,
  SessionMessageAssistantTool,
  SessionMessageCompactionCompleted,
  SessionMessageInfo,
} from "@opencode/client";
import {
  AssistantContentKind,
  CompactionStatus,
  NativeTool,
  RecordType,
  ToolRunStatus,
} from "../enums.js";

// OpenCode 2.3.2 assigns copied records msg_<fork event ID>_<sequence>.
const forkedMessageID = /^msg_[a-zA-Z0-9]{26}_\d+$/;

/** Whether `id` names a record `session` holds only because it was forked from another. */
export function copiedRecord(session: SessionInfo, id: string): boolean {
  return session.fork !== undefined && forkedMessageID.test(id);
}

export interface TodoRun {
  readonly assistantMessageID: string;
  readonly id: string;
  readonly state: Extract<
    SessionMessageAssistantTool["state"],
    { readonly status: typeof ToolRunStatus.Completed }
  >;
}

export function latestTodoRun(records: readonly SessionMessageInfo[]): TodoRun | undefined {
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

export function completedBoundary(
  records: readonly SessionMessageInfo[],
): SessionMessageCompactionCompleted | undefined {
  return records.findLast(
    (r) => r.type === RecordType.Compaction && r.status === CompactionStatus.Completed,
  );
}

/** Where a session's effective list comes from; sources with one key stand for one list. */
export type TodoSource =
  | { readonly kind: "none"; readonly key: "" }
  | { readonly kind: "write"; readonly key: string; readonly run: TodoRun }
  | {
      readonly kind: "checkpoint";
      readonly key: string;
      readonly boundary: SessionMessageCompactionCompleted;
    };

/** Undefined when the records cannot establish the list. */
export function todoSource(
  session: SessionInfo,
  records: readonly SessionMessageInfo[],
): TodoSource | undefined {
  const owned =
    session.fork === undefined ? records : records.filter((r) => !copiedRecord(session, r.id));
  const revertID = session.revert?.messageID;
  if (revertID !== undefined && copiedRecord(session, revertID)) return { kind: "none", key: "" };
  const end = revertID === undefined ? owned.length : owned.findIndex((r) => r.id === revertID);
  if (end < 0) return undefined;
  const run = latestTodoRun(revertID === undefined ? owned : owned.slice(0, end));
  if (run !== undefined)
    return { kind: "write", key: `write ${run.assistantMessageID} ${run.id}`, run };
  // This API omits tool records before the last completed compaction. A prior tool
  // observation alone cannot prove what that compaction hid.
  const boundary = completedBoundary(owned);
  if (boundary === undefined) return { kind: "none", key: "" };
  if (end < owned.indexOf(boundary)) return undefined;
  return { kind: "checkpoint", key: `checkpoint ${boundary.id}`, boundary };
}
