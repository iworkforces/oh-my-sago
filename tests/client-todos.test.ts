import { expect, test } from "bun:test";
import type { SessionMessageCompactionCompleted } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import { keepWrittenTodos, sourceTodos, todoCheckpointKey } from "../src/client/todos.js";
import { NativeTool, TodoPriority, TodoStatus } from "../src/enums.js";

type Storage = Pick<Plugin.Context["storage"], "get" | "set">;
type Item = { readonly content: string; readonly status: TodoStatus };

const sessionID = "ses_todos";
const anchored: Item[] = [{ content: "before the anchor", status: TodoStatus.Pending }];
const kept: Item[] = [{ content: "after the anchor (1)", status: TodoStatus.InProgress }];
const other: Item[] = [{ content: "never kept", status: TodoStatus.Completed }];

/** A finished `todowrite` as OpenCode renders it; a model may send fields the tool drops. */
const call = (todos: readonly Item[], outcome = "[Tool result]: Todos updated") =>
  `[Assistant tool call]: todowrite(${JSON.stringify({ todos: todos.map((todo) => ({ ...todo, priority: "high" })) })})\n${outcome}`;

/** The list a session answers behind a boundary whose kept tail reads `recent`. */
async function listBehind(recent: string): Promise<unknown> {
  const values = new Map<string, Awaited<ReturnType<Storage["get"]>>>([
    [todoCheckpointKey(sessionID), [{ anchorID: "anchor", todos: [...anchored] }]],
  ]);
  const storage: Storage = {
    get: async (key) => values.get(key),
    set: async (key, value) => {
      values.set(key, value);
    },
  };
  const write: Partial<ToolHooks["execute.after"]> = {
    tool: NativeTool.TodoWrite,
    codemode: false,
    input: { todos: kept },
    status: "completed",
    result: { metadata: { todos: [...kept] } },
  };
  await Reflect.apply(keepWrittenTodos, undefined, [storage, { ...write, sessionID }]);
  const boundary: SessionMessageCompactionCompleted = {
    id: "boundary",
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: "summary",
    time: { created: 1 },
    metadata: { keepID: "anchor", recent },
  };
  const source = { kind: "checkpoint", key: "checkpoint boundary", boundary };
  const listed: unknown = await Reflect.apply(sourceTodos, undefined, [storage, sessionID, source]);
  return listed;
}

const legacy = (todos: readonly Item[]) =>
  todos.map((todo) => ({ ...todo, priority: TodoPriority.Medium }));

test.each([
  ["the kept write came last", ["[User]: go", call(other), call(kept)], legacy(kept)],
  ["a write that failed followed it", [call(kept), call(other, "[Tool error]: no")], legacy(kept)],
  ["no write followed the anchor", ["[Assistant]: done"], legacy(anchored)],
  ["another write came last", [call(kept), call(other)], undefined],
  ["the last write cannot be read", [call(kept), "[Assistant tool call]: todowrite({)"], undefined],
])("the list behind a compaction when %s", async (_case, recent, expected) => {
  expect(await listBehind(recent.join("\n\n"))).toEqual(expected);
});
