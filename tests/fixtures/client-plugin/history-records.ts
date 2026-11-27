import assert from "node:assert/strict";
import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client";
import {
  AssistantContentKind,
  PromptFileSourceKind,
  RecordType,
  SessionOutcome,
  ToolContentKind,
  ToolRunStatus,
} from "../../../src/enums.js";
import { testModel } from "../scripted-provider.js";

/** Records as a newer host could store them, with variants the pinned union does not name. */
export function hostRecords(values: readonly unknown[]): SessionMessageInfo[] {
  return values.filter(
    (value): value is SessionMessageInfo => typeof value === "object" && value !== null,
  );
}

export function historyRecords(): {
  readonly assertReads: (operation: string, expected: readonly string[]) => void;
  readonly model: { readonly providerID: string; readonly id: string };
  readonly user: SessionMessageUser;
  readonly oldReply: SessionMessageAssistant;
  readonly middle: SessionMessageAssistant;
  readonly reply: SessionMessageAssistant;
  readonly extraUsers: readonly SessionMessageInfo[];
  readonly earlier: SessionMessageInfo[];
  readonly rows: SessionMessageInfo[];
  readonly appended: SessionMessageUser;
} {
  const touched = new Set<string>();
  const assertReads = (operation: string, expected: readonly string[]) => {
    assert.deepEqual(touched, new Set(expected), operation);
    touched.clear();
  };
  const fileUser = (id: string, created: number) =>
    ({
      type: RecordType.User,
      id,
      time: { created },
      text: id,
      files: [
        {
          source: { type: PromptFileSourceKind.Inline },
          mime: "text/plain",
          get data() {
            touched.add(`${id}:file`);
            return "YQ==";
          },
        },
      ],
    }) satisfies SessionMessageInfo;
  const toolReply = (id: string, created: number): SessionMessageAssistant => ({
    type: RecordType.Assistant,
    id,
    time: { created },
    agent: "reply-agent",
    model: testModel,
    content: [
      {
        type: AssistantContentKind.Tool,
        id: "call",
        name: "fixture-tool",
        time: { created, ran: created + 1, completed: created + 2 },
        get state(): SessionMessageAssistantTool["state"] {
          touched.add(`${id}:tool`);
          return {
            status: ToolRunStatus.Completed,
            input: { argument: "tool input" },
            content: [
              { type: ToolContentKind.Text, text: "tool output" },
              { type: ToolContentKind.File, mime: "text/plain", uri: "file:///result.txt" },
            ],
          };
        },
      },
    ],
  });
  const model = { providerID: "switched-provider", id: "switched-model" };
  const user = fileUser("latest-user", 11);
  const oldReply = { ...toolReply("old", 2), error: { type: "api", message: "original error" } };
  const middle = toolReply("middle-reply", 12);
  const reply = toolReply("reply", 16);
  const extraUsers = [
    { type: RecordType.Synthetic, id: "synthetic", time: { created: 7 }, text: "synthetic" },
    { type: RecordType.System, id: "system", time: { created: 8 }, text: "system" },
    {
      type: RecordType.Skill,
      id: "skill",
      time: { created: 9 },
      text: "skill",
      skill: "id",
      name: "skill",
    },
  ] satisfies SessionMessageInfo[];
  const earlier: SessionMessageInfo[] = [
    fileUser("old-user", 1),
    oldReply,
    { type: RecordType.Idle, id: "old-idle", time: { created: 5 }, outcome: SessionOutcome.Failed },
    {
      type: RecordType.AgentSwitched,
      id: "agent-switch",
      time: { created: 6 },
      agent: "switched-agent",
    },
    { type: RecordType.ModelSwitched, id: "model-switch", time: { created: 6 }, model },
    ...extraUsers,
    {
      type: RecordType.Idle,
      id: "orphan-idle",
      time: { created: 10 },
      outcome: SessionOutcome.Failed,
    },
  ];
  const rows: SessionMessageInfo[] = [
    ...earlier,
    user,
    middle,
    {
      type: RecordType.Idle,
      id: "middle-idle",
      time: { created: 15 },
      outcome: SessionOutcome.Interrupted,
    },
    reply,
    {
      type: RecordType.Idle,
      id: "reply-idle",
      time: { created: 19 },
      outcome: SessionOutcome.Succeeded,
    },
  ];
  const appended = fileUser("appended-user", 20);
  return { assertReads, model, user, oldReply, middle, reply, extraUsers, earlier, rows, appended };
}
