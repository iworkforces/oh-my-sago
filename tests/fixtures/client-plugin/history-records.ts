import assert from "node:assert/strict";
import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client";
import { clientMetadata } from "../../../src/client/state.js";
import type { Json } from "../../../src/domains/value.js";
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

/** One stored prompt, its reply, and the `system` and `tools` its legacy user message must show. */
export interface StoredTurn {
  readonly user: SessionMessageUser;
  readonly reply: SessionMessageAssistant;
  readonly shown: { readonly system?: string; readonly tools?: Readonly<Record<string, boolean>> };
  /** The variant the stored prompt chose; the session model's own shows when it chose none. */
  readonly variant?: string;
}

/**
 * Adjacent turns with contrasting stored overrides: every setting with provider options that must
 * not show, an enabled tool with no `system`, no metadata, and a value that does not parse though
 * part of it is valid.
 */
export function storedTurns(): readonly StoredTurn[] {
  const turn = (
    id: string,
    created: number,
    stored: Json | undefined,
    shown: StoredTurn["shown"],
    variant?: string,
  ): StoredTurn => ({
    user: {
      type: RecordType.User,
      id,
      time: { created },
      text: id,
      ...(stored === undefined ? {} : { metadata: { [clientMetadata]: stored } }),
    },
    reply: {
      type: RecordType.Assistant,
      id: `${id}-reply`,
      time: { created: created + 1 },
      agent: "reply-agent",
      model: testModel,
      content: [{ type: AssistantContentKind.Text, text: `${id} answer` }],
    },
    shown,
    ...(variant === undefined ? {} : { variant }),
  });
  return [
    turn(
      "review",
      31,
      {
        system: "Review only.",
        tools: { write: false, bash: true },
        variant: "high",
        temperature: 0.2,
        topP: 0.9,
        topK: 40,
        maxOutputTokens: 512,
        options: { reasoningEffort: "low", secret: "provider option" },
        params: { secret: "provider param" },
      },
      { system: "Review only.", tools: { write: false, bash: true } },
      "high",
    ),
    turn("implement", 33, { tools: { write: true } }, { tools: { write: true } }),
    turn("plain", 35, undefined, {}),
    turn(
      "damaged",
      37,
      { system: "damaged system", tools: { write: "no" }, secret: "raw stored value" },
      {},
    ),
  ];
}
