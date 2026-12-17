import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import {
  AssistantMessage,
  type ContentPart,
  Media,
  type ToolCallPart,
  ToolMessage,
  type ToolResultPart,
  UserMessage,
} from "@opencode/ai/effect";
import { Model } from "@opencode/plugin";
import type { SessionRequest, SessionRequestMessage } from "@opencode/plugin/promise/session";
import { Session } from "@opencode/schema/session";
import type { Hooks } from "@opencode-ai/plugin";
import type { Part } from "@opencode-ai/sdk";
import {
  ContentKind,
  LegacyTool,
  MessageRole,
  NativeTool,
  OmoAgentName,
  PartKind,
  ToolContentKind,
  ToolResultKind,
  ToolStateStatus,
} from "../src/enums.js";
import { hideMarkers, markerMetadata, showMarkers } from "../src/session/markers.js";
import { cleanInternalPrompts, transformMessages } from "../src/session/messages.js";

// Keep fixture content and metadata references rather than having the schema normalize them.
type AssistantHookMessage = Extract<
  SessionRequestMessage,
  { readonly role: typeof MessageRole.Assistant }
>;
const userMessage = (
  fields: Pick<UserMessage, "id" | "content"> & { readonly metadata?: Record<string, unknown> },
) => Object.assign(new UserMessage({ role: MessageRole.User, content: [] }), fields);
const assistantMessage = (
  fields: Pick<AssistantHookMessage, "id" | "content" | "providerMetadata">,
): AssistantHookMessage =>
  Object.assign(new AssistantMessage({ role: MessageRole.Assistant, content: [] }), fields);
const toolMessage = (fields: Pick<ToolMessage, "id" | "content">) =>
  Object.assign(new ToolMessage({ role: MessageRole.Tool, content: [] }), fields);

function request(messages: SessionRequest["messages"]): SessionRequest {
  return {
    sessionID: Session.ID.make("ses_history"),
    model: Model.Ref.parse("omsago-test/scripted"),
    messages,
    system: [],
    options: {},
  };
}

test("a text edit and injected message retain native media, reasoning, tool results and metadata", async () => {
  const media: ContentPart = {
    type: ContentKind.Media,
    media: Media.url("https://example.invalid/image.png", { mediaType: "image/png" }),
  };
  const reasoning: AssistantHookMessage["content"][number] = {
    type: ContentKind.Reasoning,
    text: "private thought",
    providerMetadata: { test: { signature: "signed" } },
  };
  const call: ContentPart = {
    type: ContentKind.ToolCall,
    id: "call-1",
    name: NativeTool.Read,
    input: { path: "/fixture" },
  };
  const result: ToolResultPart = {
    type: ContentKind.ToolResult,
    id: "call-1",
    name: NativeTool.Read,
    result: { type: ToolResultKind.Text, value: "original output" },
  };
  const user = userMessage({
    id: "user-1",
    metadata: { owner: "user" },
    content: [{ type: ContentKind.Text, text: "original" }, media],
  });
  const assistant = assistantMessage({
    id: "assistant-1",
    providerMetadata: { test: { message: "signed" } },
    content: [reasoning, call],
  });
  const tool = toolMessage({ id: "tool-1", content: [result] });
  const event = request([user, assistant, tool]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const first = output.messages[0];
      expect(first).toBeDefined();
      if (first === undefined) return;
      const part = first.parts.find((item) => item.type === PartKind.Text);
      if (part?.type === PartKind.Text) part.text = "edited";
      output.messages.push({
        info: { ...first.info, id: "injected" },
        parts: [
          {
            id: "injected:text",
            sessionID: event.sessionID,
            messageID: "injected",
            type: PartKind.Text,
            text: "injected reminder",
          },
        ],
      });
    },
  });
  expect(event.messages[0]?.content[0]).toEqual({ type: ContentKind.Text, text: "edited" });
  expect(event.messages[0]?.content[1]).toBe(media);
  expect(event.messages[0]?.metadata).toBe(user.metadata);
  expect(event.messages[1]).toBe(assistant);
  expect(event.messages[2]).toBe(tool);
  expect(event.messages[3]).toMatchObject({
    role: MessageRole.User,
    content: [{ type: ContentKind.Text, text: "injected reminder" }],
  });
});

test("cloned legacy messages can remove history and repair a tool result without dropping its file", async () => {
  const call: ContentPart = {
    type: ContentKind.ToolCall,
    id: "call-1",
    name: NativeTool.Read,
    input: { path: "/fixture" },
  };
  const file = { type: ToolContentKind.File, uri: "file:///fixture/image.png", mime: "image/png" };
  const result: ToolResultPart = {
    type: ContentKind.ToolResult,
    id: "call-1",
    name: NativeTool.Read,
    result: {
      type: ToolResultKind.Content,
      value: [{ type: ToolContentKind.Text, text: "old output" }, file],
    },
  };
  const event = request([
    userMessage({
      id: "discard",
      content: [{ type: ContentKind.Text, text: "discard me" }],
    }),
    assistantMessage({ id: "call", content: [call] }),
    toolMessage({ id: "result", content: [result] }),
  ]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      output.messages = structuredClone(output.messages).filter(
        (message) => message.info.id !== "discard",
      );
      const part = output.messages[0]?.parts[0];
      expect(part?.type).toBe(PartKind.Tool);
      if (part?.type === PartKind.Tool && part.state.status === ToolStateStatus.Completed)
        part.state.output = "repaired";
      const resultPart = output.messages[1]?.parts[0];
      if (
        resultPart?.type === PartKind.Tool &&
        resultPart.state.status === ToolStateStatus.Completed
      )
        resultPart.state.title = "display title";
    },
  });
  expect(event.messages.map((message) => message.id)).toEqual(["call", "result"]);
  expect(event.messages[0]?.content[0]).toBe(call);
  expect(event.messages[1]?.content[0]).toMatchObject({
    type: ContentKind.ToolResult,
    result: {
      type: ToolResultKind.Content,
      value: [{ type: ToolContentKind.Text, text: "repaired" }, file],
    },
  });
  const restored = event.messages[1]?.content[0];
  expect(
    restored?.type === ContentKind.ToolResult &&
      restored.result.type === ToolResultKind.Content &&
      restored.result.value[1],
  ).toBe(file);
});

test("unrepresentable media edits fail explicitly instead of losing the asset", async () => {
  const event = request([
    userMessage({
      content: [
        {
          type: ContentKind.Media,
          media: Media.url("https://example.invalid/a.png", { mediaType: "image/png" }),
        },
      ],
    }),
  ]);
  await assert.rejects(
    transformMessages(event, {
      async "experimental.chat.messages.transform"(_input, output) {
        const part = output.messages[0]?.parts[0];
        if (part?.type === PartKind.File) part.url = "https://example.invalid/b.png";
      },
    }),
    /file insertion or edit/,
  );
});

const textPart = (value: string) => ({ type: ContentKind.Text, text: value });
const readCall = (id: string, path: string): ToolCallPart => ({
  type: ContentKind.ToolCall,
  id,
  name: NativeTool.Read,
  input: { path },
});
const readResult = (id: string, value: string): ToolResultPart => ({
  type: ContentKind.ToolResult,
  id,
  name: NativeTool.Read,
  result: { type: ToolResultKind.Text, value },
});
const shellInput = (command: string) => ({ command, workdir: "/fixture", timeout: 5000 });
const shellCall = (id: string, command: string): ToolCallPart => ({
  type: ContentKind.ToolCall,
  id,
  name: NativeTool.Shell,
  input: shellInput(command),
});
const shellResult = (id: string, value: string): ToolResultPart => ({
  type: ContentKind.ToolResult,
  id,
  name: NativeTool.Shell,
  result: { type: ToolResultKind.Text, value },
});
const patchInput = (file: string) => ({
  patchText: `*** Begin Patch\n*** Add File: ${file}\n+one\n*** End Patch`,
});
const patchCall = (id: string, file: string): ToolCallPart => ({
  type: ContentKind.ToolCall,
  id,
  name: NativeTool.Patch,
  input: patchInput(file),
});
const patchResult = (id: string): ToolResultPart => ({
  type: ContentKind.ToolResult,
  id,
  name: NativeTool.Patch,
  result: { type: ToolResultKind.Text, value: "Success. Updated the following files:" },
});

test.each([
  { type: ToolResultKind.Json, value: { matched: 2 } },
  {
    type: ToolResultKind.Content,
    value: [
      { type: ToolContentKind.Text, text: "before file" },
      { type: ToolContentKind.File, uri: "file:///fixture/image.png", mime: "image/png" },
      { type: ToolContentKind.Text, text: "after file" },
    ],
  },
  { type: ToolResultKind.Error, value: { code: "not_found" } },
] satisfies ToolResultPart["result"][])(
  "a tool input edit preserves the native $type result",
  async (value) => {
    const call = readCall("call-1", "/original");
    const result: ToolResultPart = { ...readResult(call.id, ""), result: value };
    const event = request([
      assistantMessage({ content: [call] }),
      toolMessage({ content: [result] }),
    ]);
    await transformMessages(event, {
      async "experimental.chat.messages.transform"(_input, output) {
        const part = output.messages[0]?.parts[0];
        if (part?.type === PartKind.Tool) part.state.input = { filePath: "/changed" };
      },
    });
    expect(event.messages[0]?.content[0]).toEqual(readCall(call.id, "/changed"));
    expect(event.messages[1]?.content[0]).toBe(result);
  },
);

test("a status edit on the separately projected tool result is restored", async () => {
  const result = readResult("call-1", "original output");
  const event = request([
    assistantMessage({ content: [readCall(result.id, "/fixture")] }),
    toolMessage({ content: [result] }),
  ]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const part = output.messages[1]?.parts[0];
      if (part?.type === PartKind.Tool && part.state.status === ToolStateStatus.Completed) {
        const { input, time } = part.state;
        part.state = { status: ToolStateStatus.Error, input, time, error: "read failed" };
      }
    },
  });
  expect(event.messages[1]?.content[0]).toEqual({
    ...result,
    result: { type: ToolResultKind.Error, value: "read failed" },
  });
});

test("a native shell call is shown to legacy hooks as bash and restored as shell with its other input", async () => {
  const result = shellResult("call-1", "listing");
  const event = request([
    assistantMessage({ content: [shellCall("call-1", "ls")] }),
    toolMessage({ content: [result] }),
  ]);
  const projected: string[] = [];
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      for (const record of output.messages)
        for (const part of record.parts) if (part.type === PartKind.Tool) projected.push(part.tool);
      const part = output.messages[0]?.parts[0];
      if (part?.type === PartKind.Tool) part.state.input = { ...part.state.input, command: "pwd" };
    },
  });
  expect(projected).toEqual([LegacyTool.Bash, LegacyTool.Bash]);
  expect(event.messages[0]?.content[0]).toEqual(shellCall("call-1", "pwd"));
  expect(event.messages[1]?.content[0]).toBe(result);
});

test("a native patch call is shown to legacy hooks as apply_patch with its input and restored as patch", async () => {
  const result = patchResult("call-1");
  const event = request([
    assistantMessage({ content: [patchCall("call-1", "a.txt")] }),
    toolMessage({ content: [result] }),
  ]);
  const projected: { readonly tool: string; readonly input: unknown }[] = [];
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      for (const record of output.messages)
        for (const part of record.parts)
          if (part.type === PartKind.Tool)
            projected.push({ tool: part.tool, input: structuredClone(part.state.input) });
      const part = output.messages[0]?.parts[0];
      if (part?.type === PartKind.Tool) part.state.input = patchInput("b.txt");
    },
  });
  expect(projected.map(({ tool }) => tool)).toEqual([LegacyTool.ApplyPatch, LegacyTool.ApplyPatch]);
  expect(projected[0]?.input).toEqual(patchInput("a.txt"));
  expect(event.messages[0]?.content[0]).toEqual(patchCall("call-1", "b.txt"));
  expect(event.messages[1]?.content[0]).toBe(result);
});

/** Every call is answered exactly once by a tool message of its turn, and no result lacks a call. */
function expectPaired(messages: SessionRequest["messages"]): void {
  let open: string[] = [];
  for (const message of messages) {
    if (message.role === MessageRole.Assistant) {
      expect(open).toEqual([]);
      open = [];
    }
    for (const part of message.content) {
      if (part.type === ContentKind.ToolCall) open.push(part.id);
      if (part.type !== ContentKind.ToolResult) continue;
      expect(message.role).toBe(MessageRole.Tool);
      expect(open).toContain(part.id);
      open.splice(open.indexOf(part.id), 1);
    }
  }
  expect(open).toEqual([]);
}

test("duplicate call IDs use the first available call separately for inline and external results", async () => {
  const first = readCall("same", "/first");
  const second = readCall("same", "/second");
  const lifted = readResult("same", "inline first");
  const fallback = readResult("same", "inline second");
  const actual = readResult("same", "external first");
  const event = request([
    assistantMessage({ content: [first, second, lifted, fallback] }),
    toolMessage({ content: [actual] }),
  ]);
  await transformMessages(event, { async "experimental.chat.messages.transform"() {} });
  expect(event.messages.map(({ content }) => content)).toEqual([
    [first, second],
    [actual],
    [fallback],
  ]);
});

test.each([
  { scenario: "explicit call edit", edited: "edited first" },
  { scenario: "unchanged call", edited: undefined },
])("pruned duplicate-ID external answer: $scenario", async ({ edited }) => {
  const first = readCall("same", "/first");
  const second = readCall("same", "/second");
  const other = readCall("other", "/other");
  const inlineFirst = readResult("same", "inline first");
  const inlineSecond = readResult("same", "inline second");
  const externalFirst = readResult("same", "external first");
  const externalOther = readResult("other", "external other");
  const event = request([
    assistantMessage({ content: [first, second, other, inlineFirst, inlineSecond] }),
    toolMessage({ content: [externalFirst, externalOther] }),
  ]);

  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const [calls, results] = output.messages;
      const call = calls?.parts[0];
      assert.ok(call?.type === PartKind.Tool && call.state.status === ToolStateStatus.Completed);
      assert.ok(results);
      expect(call.state.output).toBe("external first");
      if (edited !== undefined) call.state.output = edited;
      results.parts.splice(0, 1);
    },
  });

  expect(event.messages.map(({ content }) => content)).toEqual([
    [first, second, other],
    [externalOther],
    [edited === undefined ? inlineFirst : readResult("same", edited)],
    [inlineSecond],
  ]);
  expect(event.messages[1]?.content[0]).toBe(externalOther);
  expect(event.messages[3]?.content[0]).toBe(inlineSecond);
  expectPaired(event.messages);
});

test.each([
  { scenario: "no-op", pruneCall: false, edit: false, pruneResult: false },
  { scenario: "first call pruned", pruneCall: true, edit: false, pruneResult: false },
  { scenario: "cloned and edited parts", pruneCall: true, edit: true, pruneResult: false },
  { scenario: "second result pruned", pruneCall: true, edit: true, pruneResult: true },
])(
  "same-ID external results keep their calls: $scenario",
  async ({ pruneCall, edit, pruneResult }) => {
    const first = readCall("same", "/first");
    const second = readCall("same", "/second");
    const firstOutput = readResult("same", "first output");
    const secondOutput = readResult("same", "second output");
    const assistant = assistantMessage({ id: "calls", content: [first, second] });
    const firstTool = toolMessage({ id: "first", content: [firstOutput] });
    const secondTool = toolMessage({ id: "second", content: [secondOutput] });
    const event = request([assistant, firstTool, secondTool]);

    await transformMessages(event, {
      async "experimental.chat.messages.transform"(_input, output) {
        if (edit) output.messages = structuredClone(output.messages);
        const [calls, , result] = output.messages;
        assert.ok(calls && result);
        const call = calls.parts[1];
        const answer = result.parts[0];
        assert.ok(call?.type === PartKind.Tool && call.state.status === ToolStateStatus.Completed);
        assert.ok(
          answer?.type === PartKind.Tool && answer.state.status === ToolStateStatus.Completed,
        );
        if (pruneCall) calls.parts = [call];
        if (edit) {
          call.state.input = { filePath: "/second-edited" };
          if (pruneResult) call.state.output = "recovered second output";
          else answer.state.output = "edited second output";
        }
        if (pruneResult) result.parts = [];
      },
    });

    if (!pruneCall) {
      expect(event.messages[0]).toBe(assistant);
      expect(event.messages[1]).toBe(firstTool);
      expect(event.messages[2]).toBe(secondTool);
    } else {
      expect(event.messages).toHaveLength(2);
      expect(event.messages[0]?.content).toEqual([
        edit ? readCall("same", "/second-edited") : second,
      ]);
      if (edit) {
        expect(event.messages[1]?.content).toEqual([
          readResult("same", pruneResult ? "recovered second output" : "edited second output"),
        ]);
      } else {
        expect(event.messages[0]?.content[0]).toBe(second);
        expect(event.messages[1]).toBe(secondTool);
      }
    }
    expectPaired(event.messages);
  },
);

test("a recovered same-ID result precedes the next call's retained result", async () => {
  const firstOutput = readResult("same", "first output");
  const secondOutput = readResult("same", "second output");
  const assistant = assistantMessage({
    content: [readCall("same", "/first"), readCall("same", "/second")],
  });
  const firstTool = toolMessage({ content: [firstOutput] });
  const secondTool = toolMessage({ content: [secondOutput] });
  const event = request([assistant, firstTool, secondTool]);

  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      output.messages.splice(1, 1);
    },
  });

  expect(event.messages).toHaveLength(3);
  expect(event.messages[0]).toBe(assistant);
  expect(event.messages[1]?.content[0]).toBe(firstOutput);
  expect(event.messages[2]).toBe(secondTool);
  expectPaired(event.messages);
});

test("pruning a same-ID call drops both the inline and external results that belonged to it", async () => {
  const second = readCall("same", "/second");
  const secondOutput = readResult("same", "inline second");
  const event = request([
    assistantMessage({
      content: [
        readCall("same", "/first"),
        second,
        readResult("same", "inline first"),
        secondOutput,
      ],
    }),
    toolMessage({ content: [readResult("same", "external first")] }),
  ]);

  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      output.messages[0]?.parts.splice(0, 1);
    },
  });

  expect(event.messages.map(({ content }) => content)).toEqual([[second], [secondOutput]]);
  expect(event.messages[1]?.content[0]).toBe(secondOutput);
  expectPaired(event.messages);
});

test("injected same-ID calls use their unbacked results, not a removed native call's result", async () => {
  const removed = readCall("same", "/removed");
  const pending = readCall("same", "/pending");
  const orphan = readResult("same", "orphaned output");
  const event = request([
    assistantMessage({ content: [removed, pending] }),
    toolMessage({ content: [orphan] }),
  ]);

  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const record = output.messages[0];
      assert.ok(record);
      const [completed, running] = record.parts;
      assert.ok(
        completed?.type === PartKind.Tool && completed.state.status === ToolStateStatus.Completed,
      );
      assert.ok(running?.type === PartKind.Tool);
      const { state } = completed;
      const injected = ["one", "two"].map((value) => ({
        ...completed,
        id: "injected:" + value,
        state: { ...state, input: { filePath: "/" + value }, output: value },
      }));
      record.parts = [running, ...injected];
    },
  });

  expect(event.messages.map(({ content }) => content)).toEqual([
    [pending, readCall("same", "/one"), readCall("same", "/two")],
    [{ ...orphan, result: { type: ToolResultKind.Error, value: "Tool result missing" } }],
    [readResult("same", "one")],
    [readResult("same", "two")],
  ]);
  expectPaired(event.messages);
});

test("a provider-executed pair stays inline beside a client call with the same ID", async () => {
  const providerCall = { ...readCall("same", "/provider"), providerExecuted: true };
  const providerResult = { ...readResult("same", "provider output"), providerExecuted: true };
  const clientCall = readCall("same", "/client");
  const clientResult = readResult("same", "client output");
  const assistant = assistantMessage({ content: [providerCall, clientCall, providerResult] });
  const tool = toolMessage({ content: [clientResult] });
  const event = request([assistant, tool]);

  await transformMessages(event, { async "experimental.chat.messages.transform"() {} });

  expect(event.messages).toHaveLength(2);
  expect(event.messages[0]).toBe(assistant);
  expect(event.messages[1]).toBe(tool);
});

test("a call id reused across turns shows and edits only the result of its own turn", async () => {
  const firstResult = readResult("call-1", "first output");
  const secondTool = toolMessage({
    id: "tool-2",
    content: [readResult("call-1", "second output")],
  });
  const event = request([
    userMessage({ id: "user-1", content: [textPart("first")] }),
    assistantMessage({ id: "assistant-1", content: [readCall("call-1", "/first")] }),
    toolMessage({ id: "tool-1", content: [firstResult] }),
    userMessage({ id: "user-2", content: [textPart("second")] }),
    assistantMessage({ id: "assistant-2", content: [readCall("call-1", "/second")] }),
    secondTool,
  ]);
  const shown: string[] = [];
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      for (const message of output.messages) {
        const part = message.parts[0];
        if (!message.info.id.startsWith("assistant") || part?.type !== PartKind.Tool) continue;
        if (part.state.status !== ToolStateStatus.Completed) continue;
        shown.push(part.state.output);
        if (message.info.id === "assistant-1") part.state.output = "first edited";
      }
    },
  });
  expect(shown).toEqual(["first output", "second output"]);
  expect(event.messages[2]?.content).toEqual([
    { ...firstResult, result: { type: ToolResultKind.Text, value: "first edited" } },
  ]);
  expect(event.messages[5]).toBe(secondTool);
  expectPaired(event.messages);
});

test("a hook that drops a tool message leaves every call answered", async () => {
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/answered"), readCall("call-2", "/interrupted")],
  });
  const result = readResult("call-1", "output");
  const event = request([
    userMessage({ id: "user", content: [textPart("read both")] }),
    assistant,
    toolMessage({ id: "tool", content: [result] }),
    userMessage({ id: "next", content: [textPart("continue")] }),
  ]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      output.messages = output.messages.filter((message) => message.info.id !== "tool");
    },
  });
  expect(event.messages.map((message) => message.role)).toEqual([
    MessageRole.User,
    MessageRole.Assistant,
    MessageRole.Tool,
    MessageRole.Tool,
    MessageRole.User,
  ]);
  expect(event.messages[1]).toBe(assistant);
  expect(event.messages[2]?.content[0]).toBe(result);
  expect(event.messages[3]?.content).toMatchObject([
    {
      type: ContentKind.ToolResult,
      id: "call-2",
      name: NativeTool.Read,
      result: { type: ToolResultKind.Error },
    },
  ]);
  expectPaired(event.messages);
});

test("dropping a tool call drops its orphaned result and keeps the surviving message metadata", async () => {
  const kept = { ...readCall("call-1", "/kept"), providerMetadata: undefined };
  const assistant = {
    role: MessageRole.Assistant,
    id: "assistant",
    providerMetadata: { test: { message: "signed" } },
    native: { test: { message: "replacement" } },
    content: [textPart("reading"), kept, readCall("call-2", "/dropped")],
  } satisfies AssistantHookMessage;
  const keptTool = toolMessage({
    id: "tool-1",
    content: [readResult("call-1", "kept")],
  });
  const event = request([
    userMessage({ id: "user", content: [textPart("read")] }),
    assistant,
    keptTool,
    toolMessage({ id: "tool-2", content: [readResult("call-2", "dropped")] }),
  ]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const record = output.messages.find((message) => message.info.id === "assistant");
      if (record === undefined) return;
      record.parts = record.parts.filter(
        (part) => part.type !== PartKind.Tool || part.callID !== "call-2",
      );
    },
  });
  expect(event.messages.map((message) => message.id)).toEqual(["user", "assistant", "tool-1"]);
  const rebuilt = event.messages[1];
  expect(rebuilt?.content).toEqual([textPart("reading"), kept]);
  expect(rebuilt?.content[1]).toBe(kept);
  expect(rebuilt?.role === MessageRole.Assistant && rebuilt.providerMetadata).toBe(
    assistant.providerMetadata,
  );
  expect(rebuilt?.role === MessageRole.Assistant && rebuilt.native).toBe(assistant.native);
  expect(event.messages[2]).toBe(keptTool);
  expectPaired(event.messages);
});

test("hook-created tool parts restore to native names and arguments from either legacy shape", async () => {
  const event = request([
    userMessage({ id: "user", content: [textPart("read")] }),
    assistantMessage({ id: "assistant", content: [textPart("reading")] }),
  ]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const record = output.messages[1];
      if (record === undefined) return;
      const created = (callID: string, tool: string, input: Record<string, unknown>): Part => ({
        id: `created:${callID}`,
        sessionID: event.sessionID,
        messageID: record.info.id,
        type: PartKind.Tool,
        callID,
        tool,
        state: {
          status: ToolStateStatus.Completed,
          input,
          output: callID,
          title: tool,
          metadata: {},
          time: { start: 0, end: 0 },
        },
      });
      record.parts.push(
        created("native-shape", NativeTool.Read, { path: "/native-shape" }),
        created("legacy-shape", LegacyTool.Read, { filePath: "/legacy-shape" }),
        created("legacy-name", LegacyTool.Bash, shellInput("ls")),
        created("native-name", NativeTool.Shell, shellInput("ls")),
      );
    },
  });
  expect(event.messages[1]?.content.slice(1)).toEqual([
    readCall("native-shape", "/native-shape"),
    readCall("legacy-shape", "/legacy-shape"),
    shellCall("legacy-name", "ls"),
    shellCall("native-name", "ls"),
  ]);
  const results = [
    readResult("native-shape", "native-shape"),
    readResult("legacy-shape", "legacy-shape"),
    shellResult("legacy-name", "legacy-name"),
    shellResult("native-name", "native-name"),
  ];
  expect(event.messages.slice(2)).toEqual(
    results.map((result) => toolMessage({ content: [result] })),
  );
  expectPaired(event.messages);
});

test("an edited reasoning part is sent without its signature while unchanged reasoning stays native", async () => {
  const kept: AssistantHookMessage["content"][number] = {
    type: ContentKind.Reasoning,
    text: "kept thought",
    providerMetadata: { test: { signature: "kept" } },
  };
  const event = request([
    userMessage({ id: "user", content: [textPart("think")] }),
    assistantMessage({
      id: "assistant",
      content: [
        {
          type: ContentKind.Reasoning,
          text: "first thought",
          encrypted: "opaque",
          providerMetadata: { test: { signature: "first" } },
        },
        kept,
      ],
    }),
  ]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const part = output.messages[1]?.parts[0];
      if (part?.type === PartKind.Reasoning) part.text = "edited thought";
    },
  });
  expect(event.messages[1]?.content).toEqual([
    { type: ContentKind.Reasoning, text: "edited thought" },
    kept,
  ]);
  expect(event.messages[1]?.content[1]).toBe(kept);
});

test("a duplicated record does not reuse its native message identity or provider metadata", async () => {
  const assistant = assistantMessage({
    id: "assistant",
    providerMetadata: { test: { itemId: "item-1" } },
    content: [textPart("answer")],
  });
  const event = request([userMessage({ id: "user", content: [textPart("ask")] }), assistant]);
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      const record = output.messages[1];
      if (record !== undefined) output.messages.push(structuredClone(record));
    },
  });
  expect(event.messages[1]).toBe(assistant);
  const duplicate = assistantMessage({ content: assistant.content });
  expect(event.messages[2]).toEqual(duplicate);
});

test("a transform that throws leaves the request untouched", async () => {
  const messages: SessionRequest["messages"] = [
    userMessage({ id: "user", content: [textPart("read")] }),
    assistantMessage({ id: "assistant", content: [readCall("call-1", "/fixture")] }),
    toolMessage({ id: "tool", content: [readResult("call-1", "output")] }),
  ];
  const snapshot = structuredClone(messages);
  const failures: NonNullable<Hooks["experimental.chat.messages.transform"]>[] = [
    async (_input, output) => {
      output.messages = output.messages.filter((message) => message.info.id !== "tool");
      throw new Error("hook failed");
    },
    async (_input, output) => {
      const part = output.messages[1]?.parts[0];
      if (part?.type === PartKind.Tool) part.tool = "renamed";
    },
  ];
  for (const failure of failures) {
    const event = request(messages);
    await assert.rejects(
      transformMessages(event, { "experimental.chat.messages.transform": failure }),
    );
    expect(event.messages).toBe(messages);
    expect(event.messages).toEqual(snapshot);
  }
});

const done = "<system-reminder>\n[BACKGROUND TASK COMPLETED]\n</system-reminder>";
const initiator = "<!-- OMO_INTERNAL_INITIATOR -->";
const noReply = "<!-- OMO_INTERNAL_NOREPLY -->";

test("the model gets OmO notices without markers or a reminder repeated within the turn", () => {
  const next = "<system-reminder>\n[BACKGROUND TASK ERROR]\n</system-reminder>";
  const metadata = { owner: "omo" };
  const deposit = userMessage({
    id: "deposit",
    metadata,
    content: [textPart(`${done}\n${initiator}\n\n${noReply}`)],
  });
  const reply = userMessage({
    id: "reply",
    content: [textPart(`${done}\n${initiator}`)],
  });
  const merged = userMessage({
    id: "merged",
    content: [textPart(`${done}\n\n${next}`)],
  });
  const assistant = assistantMessage({ id: "assistant", content: [textPart("ack")] });
  const repeated = userMessage({ id: "repeated", content: [textPart(done)] });
  const messages = cleanInternalPrompts("ses_history", [
    deposit,
    reply,
    merged,
    assistant,
    repeated,
  ]);
  const cleanedDeposit = userMessage({
    id: deposit.id,
    metadata,
    content: [textPart(done)],
  });
  const cleanedMerged = userMessage({ id: merged.id, content: [textPart(next)] });
  expect(messages).toEqual([cleanedDeposit, cleanedMerged, assistant, repeated]);
  expect(messages[2]).toBe(assistant);
  expect(messages[3]).toBe(repeated);
});

test("the model gets an OmO notice it read in an earlier turn again only when OmO asks with it alone", () => {
  const next = "<system-reminder>\n[BACKGROUND TASK ERROR]\n</system-reminder>";
  const metadata = { [markerMetadata]: [initiator, noReply] };
  const notice = userMessage({ id: "notice", metadata, content: [textPart(done)] });
  const read = assistantMessage({ id: "read", content: [textPart("noted")] });
  const merged = userMessage({
    id: "merged",
    metadata,
    content: [textPart(`${done}\n\n${next}`)],
  });
  const woken = userMessage({
    id: "woken",
    content: [textPart('<background-result kind="subagent" />')],
  });
  const idle = assistantMessage({ id: "idle", content: [textPart("waiting")] });
  const asked = userMessage({ id: "asked", metadata, content: [textPart(done)] });
  const answered = assistantMessage({ id: "answered", content: [textPart("again")] });
  const quoted = userMessage({
    id: "quoted",
    content: [textPart(`Why twice?\n${done}`)],
  });
  const messages = cleanInternalPrompts("ses_history", [
    notice,
    read,
    merged,
    woken,
    idle,
    asked,
    answered,
    quoted,
  ]);
  const cleanedMerged = userMessage({ id: merged.id, metadata, content: [textPart(next)] });
  expect(messages).toEqual([notice, read, cleanedMerged, woken, idle, asked, answered, quoted]);
  expect(messages[5]).toBe(asked);
  expect(messages[7]).toBe(quoted);
});

const reportMessage = (id: string, childID: string, text: string) =>
  userMessage({
    id,
    metadata: { source: "subagent", childID, agent: OmoAgentName.Explore, state: "completed" },
    content: [textPart(text)],
  });
const childReport = (
  id: string,
  childID: string,
  answer: string,
  state = "completed",
  description = "look around",
) =>
  reportMessage(
    id,
    childID,
    `<background-result kind="subagent" sessionID="${childID}" state="${state}" description="${description}">\n${answer}\n</background-result>`,
  );
const taskCall = (id: string): ToolCallPart => ({
  type: ContentKind.ToolCall,
  id,
  name: "task",
  input: {},
});
const taskResult = (id: string, value: string): ToolResultPart => ({
  type: ContentKind.ToolResult,
  id,
  name: "task",
  result: { type: ToolResultKind.Text, value },
});
const syncOutput =
  "Task completed in 2s.\n\n---\n\nFirst finding.\nweighing it\nSecond   finding.\n\n<task_metadata>\nsession_id: ses_sync\n</task_metadata>";

test("the model gets a child's answer once when a tool of the parent already returned it", () => {
  const asked = userMessage({ id: "asked", content: [textPart("delegate")] });
  const calls = assistantMessage({
    id: "calls",
    content: [taskCall("sync"), taskCall("look")],
  });
  const results = toolMessage({
    id: "results",
    content: [
      taskResult("sync", syncOutput),
      { ...taskResult("look", "The image shows\na cat."), name: "look_at" },
    ],
  });
  const messages = cleanInternalPrompts("ses_history", [
    asked,
    calls,
    results,
    childReport("synced", "ses_sync", "First finding.\n\nSecond finding."),
    childReport("looked", "ses_look", "The image shows a cat.", "completed", "look_at: the image"),
  ]);
  expect(messages).toEqual([asked, calls, results]);
});

test("the model keeps a child's report no tool returned in full, and one that alone asks", () => {
  const asked = userMessage({ id: "asked", content: [textPart("delegate")] });
  const call = assistantMessage({
    id: "call",
    content: [
      taskCall("sync"),
      taskCall("launch"),
      { ...taskCall("count"), name: "bash" },
      { ...taskCall("look"), name: "look_at" },
    ],
  });
  const launched =
    "Background task launched.\n\nWait for <system-reminder> notification first.\n\n<task_metadata>\nsession_id: ses_short\n</task_metadata>";
  const result = toolMessage({
    id: "result",
    content: [
      taskResult("sync", syncOutput),
      taskResult("launch", launched),
      { ...taskResult("count", "0"), name: "bash" },
      { ...taskResult("look", "No"), name: "look_at" },
    ],
  });
  const partial = childReport("partial", "ses_sync", "First finding.\n\nA finding not returned.");
  const background = childReport("background", "ses_background", "First finding.");
  const short = childReport("short", "ses_short", "no");
  const zero = childReport("zero", "ses_zero", "0");
  const unlooked = childReport("unlooked", "ses_unlooked", "No");
  const running = childReport(
    "running",
    "ses_sync",
    "First finding.\n\nBackground work still running:\n- shell (sh_1): sleep 9",
    "running",
  );
  const shell = reportMessage(
    "shell",
    "ses_sync",
    '<background-result kind="shell" id="sh_1" state="completed" command="sleep 9">\nFirst finding.\n</background-result>',
  );
  const retired = reportMessage(
    "retired",
    "ses_sync",
    '<subagent sessionID="ses_sync" state="completed" description="look around">\nFirst finding.\n</subagent>',
  );
  const answered = assistantMessage({ id: "answered", content: [textPart("done")] });
  const woken = childReport("woken", "ses_sync", "First finding.");
  const history = [
    asked,
    call,
    result,
    partial,
    background,
    short,
    zero,
    unlooked,
    running,
    shell,
    retired,
    answered,
    woken,
  ];
  const messages = cleanInternalPrompts("ses_history", history);
  expect(messages).toEqual(history);
  expect(messages[12]).toBe(woken);
});

test("a child report needs one earlier output with both the child ID and all answer lines", () => {
  const before = childReport("before", "ses_child", "first\nsecond");
  const split = toolMessage({
    id: "split",
    content: [taskResult("one", "session:ses_child\nfirst"), taskResult("two", "second")],
  });
  const partial = childReport("partial", "ses_child", "first\nsecond");
  const complete = toolMessage({
    id: "complete",
    content: [taskResult("three", "prefix:ses_child:suffix\nsecond\nfirst")],
  });
  const after = childReport("after", "ses_child", "first\nsecond");
  expect(cleanInternalPrompts("ses_history", [before, split, partial, complete, after])).toEqual([
    before,
    split,
    partial,
    complete,
  ]);
});

test("OmO reads back the markers a stored prompt was saved without", async () => {
  const hidden = hideMarkers(`${done}\n${initiator}\n\n${noReply}`);
  expect(hidden).toEqual({ text: done, markers: [initiator, noReply] });
  const stored = userMessage({
    id: "notice",
    metadata: { [markerMetadata]: hidden.markers },
    content: [textPart(hidden.text)],
  });
  const event = request([stored]);
  const shown: string[] = [];
  await transformMessages(event, {
    async "experimental.chat.messages.transform"(_input, output) {
      for (const part of output.messages.flatMap((message) => message.parts))
        if (part.type === PartKind.Text) shown.push(part.text);
    },
  });
  expect(shown).toEqual([showMarkers(event.sessionID, hidden.text, stored.metadata)]);
  expect(shown[0]).toContain(initiator);
  expect(shown[0]).toContain(noReply);
  expect(event.messages[0]).toBe(stored);
});

test("a stored prompt whose markers are not a string list reads as having none, said once", async () => {
  const stored = userMessage({
    id: "poisoned",
    metadata: { [markerMetadata]: "oops" },
    content: [textPart(`${done}\nplain prompt`)],
  });
  const event = { ...request([stored]), sessionID: Session.ID.make("ses_poisoned_markers") };
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const shown: string[] = [];
    for (let read = 0; read < 2; read++)
      await transformMessages(event, {
        async "experimental.chat.messages.transform"(_input, output) {
          for (const part of output.messages.flatMap((message) => message.parts))
            if (part.type === PartKind.Text) shown.push(part.text);
        },
      });
    expect(shown).toEqual([`${done}\nplain prompt`, `${done}\nplain prompt`]);
    expect(event.messages[0]).toBe(stored);
    // Without markers the prompt is the user's own, which keeps the reminder it quotes.
    expect(cleanInternalPrompts(event.sessionID, event.messages)[0]).toBe(stored);
    expect(showMarkers(event.sessionID, "text", { [markerMetadata]: [1] })).toBe("text");
    expect(warnings.mock.calls).toEqual([
      [
        "omsago: Ignoring stored metadata of an unexpected shape",
        { sessionID: "ses_poisoned_markers", key: markerMetadata },
      ],
    ]);
  } finally {
    warnings.mockRestore();
  }
});

// A newer host can send what the pinned types lack. Each such value below is a known shape with its
// discriminant replaced, and is reported once by that type string, never by its content.
const unknownPart = (type: string) => Object.assign(textPart("private words"), { type });
const unknownResultKind = (type: string): ToolResultPart["result"] =>
  Object.assign({ type: ToolResultKind.Text, value: "private words" }, { type });
const unknownRoleMessage = (
  fields: Pick<AssistantHookMessage, "id" | "content"> & {
    readonly metadata?: Record<string, unknown>;
  },
) => Object.assign(assistantMessage(fields), { role: "developer" });

/** The details of each warning `body` logged. */
async function warnedDetails(body: () => Promise<void>): Promise<unknown[]> {
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await body();
    return warnings.mock.calls.map((call: readonly unknown[]): unknown => call[1]);
  } finally {
    warnings.mockRestore();
  }
}

const editFirstText: NonNullable<Hooks["experimental.chat.messages.transform"]> = async (
  _input,
  output,
) => {
  const part = output.messages[0]?.parts[0];
  if (part?.type === PartKind.Text) part.text = "edited";
};

test("known shapes are not reported", async () => {
  const kinds = [
    { type: ToolResultKind.Text, value: "text" },
    { type: ToolResultKind.Json, value: { matched: 1 } },
    { type: ToolResultKind.Error, value: "failed" },
    { type: ToolResultKind.Content, value: [{ type: ToolContentKind.Text, text: "content" }] },
  ] satisfies ToolResultPart["result"][];
  const messages: SessionRequest["messages"] = [
    userMessage({
      id: "user",
      content: [
        textPart("ask"),
        {
          type: ContentKind.Media,
          media: Media.url("https://example.invalid/a.png", { mediaType: "image/png" }),
        },
      ],
    }),
    assistantMessage({
      id: "assistant",
      content: kinds.map((_, index) => readCall(`call-${index}`, "/fixture")),
    }),
    toolMessage({
      id: "tool",
      content: kinds.map((result, index) => ({ ...readResult(`call-${index}`, ""), result })),
    }),
  ];
  const event = request(messages);
  const details = await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": editFirstText });
    cleanInternalPrompts(event.sessionID, event.messages);
  });
  expect(details).toEqual([]);
  expect(event.messages.slice(1)).toEqual(messages.slice(1));
});

test("a part of an unknown content kind stays native beside an edited text, reported once", async () => {
  const unknown = unknownPart("future-citation");
  const user = userMessage({
    id: "user",
    metadata: { owner: "user" },
    content: [textPart("original"), unknown],
  });
  const assistant = assistantMessage({
    id: "assistant",
    content: [unknownPart("future-citation"), textPart("answer")],
  });
  const event = request([user, assistant]);
  const shown: string[][] = [];
  const details = await warnedDetails(async () => {
    for (let pass = 0; pass < 2; pass++)
      await transformMessages(event, {
        async "experimental.chat.messages.transform"(input, output) {
          shown.push(output.messages.flatMap((record) => record.parts.map((part) => part.type)));
          await editFirstText(input, output);
        },
      });
  });
  expect(shown[0]).toEqual([PartKind.Text, PartKind.Snapshot, PartKind.Snapshot, PartKind.Text]);
  expect(event.messages[0]?.content).toEqual([{ type: ContentKind.Text, text: "edited" }, unknown]);
  expect(event.messages[0]?.content[1]).toBe(unknown);
  expect(event.messages[0]?.metadata).toBe(user.metadata);
  expect(event.messages[1]).toBe(assistant);
  expect(details).toEqual([{ type: "future-citation" }]);
  expect(JSON.stringify(details)).not.toContain("private words");
});

test("an edit to a part of an unknown content kind is rejected and leaves the request untouched", async () => {
  const messages: SessionRequest["messages"] = [
    userMessage({ id: "user", content: [textPart("ask"), unknownPart("future-attachment")] }),
  ];
  const snapshot = structuredClone(messages);
  const edits: NonNullable<Hooks["experimental.chat.messages.transform"]>[] = [
    async (_input, output) => {
      const part = output.messages[0]?.parts[1];
      if (part?.type === PartKind.Snapshot) part.snapshot = "changed";
    },
    async (_input, output) => {
      const record = output.messages[0];
      const opaque = record?.parts[1];
      if (record !== undefined && opaque !== undefined)
        record.parts[1] = {
          id: opaque.id,
          sessionID: opaque.sessionID,
          messageID: opaque.messageID,
          type: PartKind.Text,
          text: "replaced",
        };
    },
    async () => {
      throw new Error("hook failed");
    },
  ];
  await warnedDetails(async () => {
    const untouched = request(messages);
    await transformMessages(untouched, { async "experimental.chat.messages.transform"() {} });
    expect(untouched.messages).toEqual(snapshot);
    for (const edit of edits) {
      const event = request(messages);
      await assert.rejects(
        transformMessages(event, { "experimental.chat.messages.transform": edit }),
      );
      expect(event.messages).toBe(messages);
      expect(event.messages).toEqual(snapshot);
    }
  });
});

test("media of an unknown source stays native beside an edited text, reported once", async () => {
  const known = Media.url("https://example.invalid/a.png", { mediaType: "image/png" });
  const media: ContentPart = {
    type: ContentKind.Media,
    media: Object.assign(known, {
      source: Object.assign({ ...known.source }, { type: "future-stream" }),
    }),
  };
  const user = userMessage({ id: "user", content: [textPart("original"), media] });
  const event = request([user]);
  const details = await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": editFirstText });
  });
  expect(event.messages[0]?.content).toEqual([{ type: ContentKind.Text, text: "edited" }, media]);
  expect(event.messages[0]?.content[1]).toBe(media);
  expect(details).toEqual([{ type: "future-stream" }]);
});

test("a tool result of an unknown kind stays native and paired, also when a hook drops its message", async () => {
  const call = readCall("call-1", "/fixture");
  const result: ToolResultPart = {
    ...readResult(call.id, ""),
    result: unknownResultKind("future-image"),
  };
  const assistant = assistantMessage({ id: "assistant", content: [call] });
  const tool = toolMessage({ id: "tool", content: [result] });
  const messages = [userMessage({ id: "user", content: [textPart("read")] }), assistant, tool];
  const details = await warnedDetails(async () => {
    const kept = request(messages);
    await transformMessages(kept, { "experimental.chat.messages.transform": editFirstText });
    expect(kept.messages[1]).toBe(assistant);
    expect(kept.messages[2]).toBe(tool);
    expectPaired(kept.messages);
    const dropped = request(messages);
    await transformMessages(dropped, {
      async "experimental.chat.messages.transform"(_input, output) {
        output.messages = output.messages.filter((record) => record.info.id !== "tool");
      },
    });
    expect(dropped.messages[1]).toBe(assistant);
    expect(dropped.messages[2]?.content[0]).toBe(result);
    expectPaired(dropped.messages);
  });
  expect(details).toEqual([{ type: "future-image" }]);
});

test("a part of an unknown content kind stays in its tool message beside an edited result", async () => {
  const unknown = Object.assign(readResult("call-1", "private words"), { type: "future-note" });
  const result = readResult("call-1", "output");
  const event = request([
    assistantMessage({ id: "assistant", content: [readCall("call-1", "/fixture")] }),
    toolMessage({ id: "tool", content: [result, unknown] }),
  ]);
  const details = await warnedDetails(async () => {
    await transformMessages(event, {
      async "experimental.chat.messages.transform"(_input, output) {
        const part = output.messages[1]?.parts[0];
        if (part?.type === PartKind.Tool && part.state.status === ToolStateStatus.Completed) {
          const { input, time } = part.state;
          part.state = { status: ToolStateStatus.Error, input, time, error: "read failed" };
        }
      },
    });
  });
  expect(event.messages[1]?.content).toEqual([
    { ...result, result: { type: ToolResultKind.Error, value: "read failed" } },
    unknown,
  ]);
  expect(event.messages[1]?.content[1]).toBe(unknown);
  expect(details).toEqual([{ type: "future-note" }]);
});

test("a child's report is kept when a tool result of an unknown kind could not have returned it", async () => {
  const asked = userMessage({ id: "asked", content: [textPart("delegate")] });
  const calls = assistantMessage({ id: "calls", content: [taskCall("sync"), taskCall("odd")] });
  const results = toolMessage({
    id: "results",
    content: [
      taskResult("sync", syncOutput),
      { ...taskResult("odd", ""), result: unknownResultKind("future-diff") },
    ],
  });
  const lost = childReport("lost", "ses_odd", "Only the unknown result could say this.");
  let messages: SessionRequest["messages"] = [];
  const details = await warnedDetails(async () => {
    messages = cleanInternalPrompts("ses_history", [
      asked,
      calls,
      results,
      childReport("synced", "ses_sync", "First finding.\n\nSecond finding."),
      lost,
    ]);
  });
  expect(messages).toEqual([asked, calls, results, lost]);
  expect(details).toEqual([{ type: "future-diff" }]);
});

test("a message of an unknown role stays where it was with its id, metadata and content", async () => {
  const user = userMessage({ id: "user", content: [textPart("original")] });
  const note = unknownRoleMessage({
    id: "note",
    metadata: { owner: "host" },
    content: [textPart("private words"), readResult("call-1", "foreign")],
  });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const result = readResult("call-1", "output");
  const tool = toolMessage({ id: "tool", content: [result] });
  const later = unknownRoleMessage({ id: "later", content: [textPart("private words")] });
  const next = userMessage({ id: "next", content: [textPart("continue")] });
  const event = request([user, note, assistant, tool, later, next]);
  const details = await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": editFirstText });
  });
  expect(event.messages.map((message) => message.id)).toEqual([
    "user",
    "note",
    "assistant",
    "tool",
    "later",
    "next",
  ]);
  expect(event.messages[0]?.content[0]).toEqual({ type: ContentKind.Text, text: "edited" });
  expect([1, 2, 3, 4, 5].map((index) => event.messages[index])).toEqual([
    note,
    assistant,
    tool,
    later,
    next,
  ]);
  expect(event.messages[1]).toBe(note);
  expect(event.messages[1]?.metadata).toEqual({ owner: "host" });
  expect(event.messages[4]).toBe(later);
  expect(details).toEqual([{ role: "developer" }]);
});

test("a message of an unknown role takes no part in the tool pairing around it", async () => {
  const result = readResult("call-1", "output");
  const note = unknownRoleMessage({
    id: "note",
    content: [readCall("call-1", "/foreign"), readResult("call-1", "foreign")],
  });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const event = request([
    userMessage({ id: "user", content: [textPart("read")] }),
    assistant,
    note,
    toolMessage({ id: "tool", content: [result] }),
  ]);
  await warnedDetails(async () => {
    await transformMessages(event, {
      async "experimental.chat.messages.transform"(_input, output) {
        output.messages = output.messages.filter((record) => record.info.id !== "tool");
      },
    });
  });
  expect(event.messages[1]).toBe(assistant);
  expect(event.messages[2]).toBe(note);
  expect(event.messages[3]?.content[0]).toBe(result);
});

/** The request holds exactly these message objects, in this order. */
function expectOrder(
  actual: SessionRequest["messages"],
  expected: SessionRequest["messages"],
): void {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((message, index) => {
    expect(actual[index]).toBe(message);
  });
}

const keepAsSent: NonNullable<Hooks["experimental.chat.messages.transform"]> = async () => {};
const dropTool: NonNullable<Hooks["experimental.chat.messages.transform"]> = async (
  _input,
  output,
) => {
  output.messages = output.messages.filter((record) => record.info.id !== "tool");
};
const unknownNote = (id: string) =>
  unknownRoleMessage({ id, content: [textPart("private words")] });

test("a message of an unknown role between an assistant and its tool message keeps that position", async () => {
  const user = userMessage({ id: "user", content: [textPart("read")] });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const note = unknownRoleMessage({
    id: "note",
    metadata: { owner: "host" },
    content: [textPart("private words")],
  });
  const tool = toolMessage({ id: "tool", content: [readResult("call-1", "output")] });
  const event = request([user, assistant, note, tool]);
  await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": keepAsSent });
  });
  expectOrder(event.messages, [user, assistant, note, tool]);
  expect(event.messages[2]?.metadata).toEqual({ owner: "host" });
  expectPaired(event.messages);
});

test("a message of an unknown role still follows its assistant when a hook drops the tool message", async () => {
  const result = readResult("call-1", "output");
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const note = unknownNote("note");
  const event = request([
    userMessage({ id: "user", content: [textPart("read")] }),
    assistant,
    note,
    toolMessage({ id: "tool", content: [result] }),
  ]);
  await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": dropTool });
  });
  expect(event.messages).toHaveLength(4);
  expect(event.messages[1]).toBe(assistant);
  expect(event.messages[2]).toBe(note);
  expect(event.messages[3]?.role).toBe(MessageRole.Tool);
  expect(event.messages[3]?.content[0]).toBe(result);
  expectPaired(event.messages);
});

test("a message of an unknown role first in the request stays first", async () => {
  const note = unknownNote("note");
  const user = userMessage({ id: "user", content: [textPart("read")] });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const tool = toolMessage({ id: "tool", content: [readResult("call-1", "output")] });
  const event = request([note, user, assistant, tool]);
  await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": keepAsSent });
  });
  expectOrder(event.messages, [note, user, assistant, tool]);
});

test("a message of an unknown role last in the request stays after the tool message", async () => {
  const user = userMessage({ id: "user", content: [textPart("read")] });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const tool = toolMessage({ id: "tool", content: [readResult("call-1", "output")] });
  const note = unknownNote("note");
  const event = request([user, assistant, tool, note]);
  await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": keepAsSent });
  });
  expectOrder(event.messages, [user, assistant, tool, note]);
});

test("consecutive messages of an unknown role keep their order between an assistant and its tool message", async () => {
  const user = userMessage({ id: "user", content: [textPart("read")] });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const first = unknownNote("first");
  const second = unknownNote("second");
  const tool = toolMessage({ id: "tool", content: [readResult("call-1", "output")] });
  const event = request([user, assistant, first, second, tool]);
  await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": keepAsSent });
  });
  expectOrder(event.messages, [user, assistant, first, second, tool]);
});

test("a message of an unknown role between two user messages stays between them, after the tool results", async () => {
  const user = userMessage({ id: "user", content: [textPart("read")] });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const before = userMessage({ id: "before", content: [textPart("one")] });
  const note = unknownNote("note");
  const after = userMessage({ id: "after", content: [textPart("two")] });
  const tool = toolMessage({ id: "tool", content: [readResult("call-1", "output")] });
  const event = request([user, assistant, before, note, after, tool]);
  await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": keepAsSent });
  });
  expectOrder(event.messages, [user, assistant, tool, before, note, after]);
});

test("a user message between an assistant and its tool message still follows the tool message", async () => {
  const user = userMessage({ id: "user", content: [textPart("read")] });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const between = userMessage({ id: "between", content: [textPart("meanwhile")] });
  const tool = toolMessage({ id: "tool", content: [readResult("call-1", "output")] });
  const event = request([user, assistant, between, tool]);
  await transformMessages(event, { "experimental.chat.messages.transform": keepAsSent });
  expectOrder(event.messages, [user, assistant, tool, between]);
});

test("a message of an unknown role after a tool message that keeps nothing follows the last repaired message", async () => {
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/fixture")],
  });
  const first = unknownNote("first");
  const stray = toolMessage({ id: "tool", content: [readResult("other", "stray")] });
  const last = unknownNote("last");
  const event = request([
    userMessage({ id: "user", content: [textPart("read")] }),
    assistant,
    first,
    stray,
    last,
  ]);
  await warnedDetails(async () => {
    await transformMessages(event, { "experimental.chat.messages.transform": keepAsSent });
  });
  expect(event.messages).toHaveLength(5);
  expect(event.messages[1]).toBe(assistant);
  expect(event.messages[2]).toBe(first);
  expect(event.messages[3]?.role).toBe(MessageRole.Tool);
  expect(event.messages[3]?.content).toEqual([
    {
      type: ContentKind.ToolResult,
      id: "call-1",
      name: NativeTool.Read,
      result: { type: ToolResultKind.Error, value: "Tool result missing" },
    },
  ]);
  expect(event.messages[4]).toBe(last);
});

test("the tool pairing around a message of an unknown role is the one of the request without it", async () => {
  const user = userMessage({ id: "user", content: [textPart("read")] });
  const assistant = assistantMessage({
    id: "assistant",
    content: [readCall("call-1", "/a"), readCall("call-2", "/b")],
  });
  const tool = toolMessage({ id: "tool", content: [readResult("call-1", "output")] });
  const note = unknownNote("note");
  for (const hook of [keepAsSent, dropTool]) {
    const without = request([user, assistant, tool]);
    const noted = request([user, assistant, note, tool]);
    await warnedDetails(async () => {
      await transformMessages(without, { "experimental.chat.messages.transform": hook });
      await transformMessages(noted, { "experimental.chat.messages.transform": hook });
    });
    expect(noted.messages).toContain(note);
    expect(noted.messages.filter((message) => message !== note)).toEqual(without.messages);
    expectPaired(noted.messages);
  }
});

test("an edit to a message of an unknown role is rejected", async () => {
  const messages: SessionRequest["messages"] = [
    userMessage({ id: "user", content: [textPart("ask")] }),
    unknownRoleMessage({ id: "note", content: [textPart("private words")] }),
  ];
  const edits: NonNullable<Hooks["experimental.chat.messages.transform"]>[] = [
    async (_input, output) => {
      const part = output.messages[1]?.parts[0];
      if (part?.type === PartKind.Snapshot) part.snapshot = "changed";
    },
    async (_input, output) => {
      output.messages[1]?.parts.push({
        id: "added",
        sessionID: "ses_history",
        messageID: "note",
        type: PartKind.Text,
        text: "added",
      });
    },
    async (_input, output) => {
      const record = output.messages[1];
      if (record !== undefined) output.messages.push(structuredClone(record));
    },
  ];
  await warnedDetails(async () => {
    for (const edit of edits) {
      const event = request(messages);
      await assert.rejects(
        transformMessages(event, { "experimental.chat.messages.transform": edit }),
      );
      expect(event.messages).toBe(messages);
    }
  });
});
