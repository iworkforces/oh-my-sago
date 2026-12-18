import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hooks } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import type { Config } from "@opencode-ai/sdk";
import { Mcp, Model, Plugin } from "@opencode/plugin";
import { z } from "zod";
import { registerDomains } from "../../../src/domains/index.js";
import {
  AgentMode,
  ContentKind,
  LegacyTool,
  MessageRole,
  McpServerType,
  NativeAction,
  NativeTool,
  PartKind,
  PermissionEffect,
  ReasoningEffort,
  TodoStatus,
} from "../../../src/enums.js";
import { DomainFixtureAgent, DomainFixturePatch } from "../identities.js";
import {
  addGptModel,
  answer,
  scriptedProvider,
  type Script,
  variantHeader,
} from "../scripted-provider.js";

const seededAgents = DomainFixtureAgent.Seeded;
const configuredServer = "bridge-configured";
/** Defined natively and by the legacy config; the native definition registers first and stays. */
const nativeServer = "bridge-native";
/** Probe modes whose permission request reached the legacy `permission.ask` hook. */
const probed = new Set<string>();
/** Every permission type the legacy `permission.ask` hook saw. */
const askedTypes = new Set<string>();
const probeArgs = z.object({ mode: z.string() });
const todoProbes = ["fixture todo", "throw-after", "invalid-after"] as const;

const hooks: Hooks = {
  tool: {
    bridge_echo: tool({
      description: "Echo the supplied message after checking permission.",
      args: { message: tool.schema.string() },
      async execute(input, context) {
        await context.ask({
          permission: "bridge_echo",
          patterns: ["fixture"],
          always: [],
          metadata: {},
        });
        context.metadata({ title: "echo progress", metadata: { seen: true } });
        return { title: "echo result", output: input.message, metadata: { owner: "legacy" } };
      },
    }),
    bridge_probe: tool({
      description: "Report how a probe mode came through the bridge's hooks.",
      args: { mode: tool.schema.string() },
      async execute(input, context) {
        const cycle: Record<string, unknown> = { kept: "yes" };
        cycle["self"] = cycle;
        const unrepresentable = input.mode === "cyclic" ? { cycle, big: 1n } : {};
        await context.ask({
          permission: "bridge_probe",
          patterns: [input.mode],
          always: [],
          metadata: { ...unrepresentable, phase: "ask" },
        });
        context.metadata({
          title: "probe progress",
          metadata: { ...unrepresentable, phase: "progress" },
        });
        return {
          title: "probe result",
          output: `probe ${input.mode}${probed.has(input.mode) ? " asked" : ""}`,
          metadata: { ...unrepresentable, owner: "probe" },
        };
      },
    }),
    // Named like OmO's delegating tool, which no native tool shares.
    task: tool({
      description: "Delegate work like OmO's task tool.",
      args: { prompt: tool.schema.string() },
      async execute() {
        return "unreachable";
      },
    }),
    bridge_unrepresentable: tool({
      description: "Accept a Date, which JSON Schema cannot represent.",
      args: { when: tool.schema.date() },
      async execute() {
        return "unreachable";
      },
    }),
  },
  async config(input) {
    input.tools = { fixture_hidden: false, fixture_shown: true };
  },
  async "tool.definition"(event, output) {
    if (event.toolID === "question") {
      output.description = "reshaped before the hook failed";
      throw new Error("fixture definition hook failure");
    }
  },
  async "tool.execute.before"(event, output) {
    if (event.tool === "bridge_echo") {
      const args = z.object({ message: z.string() }).parse(output.args);
      output.args = { message: `${args.message} before` };
    }
    if (event.tool === "bridge_probe" && probeArgs.parse(output.args).mode === "throw-before")
      throw new Error("fixture before hook failure");
    if (event.tool === LegacyTool.Bash)
      output.args = {
        ...z.looseObject({ command: z.string() }).parse(output.args),
        command: "printf shell-edited",
      };
  },
  async "tool.execute.after"(event, output) {
    if (event.tool === "bridge_echo") output.output += " after";
    if (event.tool === NativeTool.TodoWrite) {
      output.output += " after";
      output.title = "fixture todo after";
      output.metadata = { owner: "legacy", todos: [] };
      const args = z
        .object({ todos: z.array(z.object({ content: z.string() })) })
        .parse(event.args);
      if (args.todos[0]?.content === "throw-after")
        throw new Error("fixture todo after hook failure");
      if (args.todos[0]?.content === "invalid-after") Object.assign(output, { output: 17 });
    }
    if (event.tool === "bridge_probe" && probeArgs.parse(event.args).mode === "throw-after") {
      output.output += " mutated";
      output.metadata = { mutated: true };
      throw new Error("fixture after hook failure");
    }
  },
  async "permission.ask"(input, output) {
    askedTypes.add(input.type);
    // The ask names its target agent: only the one agent may be delegated to.
    if (input.type === "task")
      output.status = [input.pattern ?? []].flat().includes(seededAgents.Unsupported)
        ? PermissionEffect.Allow
        : PermissionEffect.Deny;
    if (input.type !== "bridge_probe") return;
    const [mode = ""] = [input.pattern ?? []].flat();
    probed.add(mode);
    if (mode === "throw-permission") {
      output.status = PermissionEffect.Deny;
      throw new Error("fixture permission hook failure");
    }
    if (mode === "invalid-status") Object.assign(output, { status: "sometimes" });
  },
  async "shell.env"(_input, output) {
    output.env["OMSAGO_FIXTURE_ENV"] = "partial";
    throw new Error("fixture shell.env failure");
  },
  async "command.execute.before"(event, output) {
    if (event.command === "bridge-failing") throw new Error("fixture command hook failure");
    for (const part of output.parts) if (part.type === PartKind.Text) part.text += " command hook";
  },
};

function asked(request: Parameters<Script>[0], text: string): boolean {
  return request.prompt.some(
    (message) =>
      message.role === MessageRole.User &&
      message.content.some((part) => part.type === ContentKind.Text && part.text.includes(text)),
  );
}

function probeMode(request: Parameters<Script>[0]): string | undefined {
  for (const message of request.prompt)
    if (message.role === MessageRole.User)
      for (const part of message.content) {
        const mode =
          part.type === ContentKind.Text ? /Probe ([\w-]+)\./.exec(part.text)?.[1] : undefined;
        if (mode !== undefined) return mode;
      }
  return undefined;
}

let calls = 0;
const script: Script = async (request) => {
  if (asked(request, "Report the active variant."))
    return answer(request.headers?.[variantHeader] ?? "no variant");
  const toolMessage = request.prompt.findLast((message) => message.role === MessageRole.Tool);
  if (toolMessage) {
    const todo = toolMessage.content.find(
      (part) => part.type === ContentKind.ToolResult && part.toolName === NativeTool.TodoWrite,
    );
    return answer(todo?.type === ContentKind.ToolResult ? JSON.stringify(todo.output) : "done");
  }
  const mode = probeMode(request);
  if (mode !== undefined)
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: `probe-${mode}`,
          toolName: "bridge_probe",
          input: JSON.stringify({ mode }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  const todo = todoProbes.find((probe) => asked(request, `Write the todos: ${probe}.`));
  if (todo !== undefined)
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "todowrite-1",
          toolName: NativeTool.TodoWrite,
          input: JSON.stringify({
            todos: [{ content: todo, status: TodoStatus.Pending }],
          }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  if (asked(request, "Run the shell tool."))
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "shell-1",
          toolName: NativeTool.Shell,
          input: JSON.stringify({ command: "printf shell-before", timeout: 5000 }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  if (asked(request, "Run the input block.")) {
    // Run the example omsago appends, including its closing line. The host may show its own first.
    const execute = request.tools?.find((item) => item.name === NativeTool.Execute);
    const description = execute?.type === "function" ? (execute.description ?? "") : "";
    const start = description.lastIndexOf("\n// @input: ");
    if (start < 0) throw new Error("Missing execute input block example");
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "execute-1",
          toolName: NativeTool.Execute,
          input: JSON.stringify({ code: description.slice(start + 1) }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  }
  if (asked(request, "Run the patch tool."))
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "patch-1",
          toolName: NativeTool.Patch,
          input: JSON.stringify({ patchText: DomainFixturePatch.text }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  const delegate = asked(request, "Run the subagent tool.")
    ? seededAgents.Control
    : asked(request, "Run the allowed subagent tool.")
      ? seededAgents.Unsupported
      : undefined;
  if (delegate !== undefined)
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "subagent-1",
          toolName: NativeAction.Subagent,
          input: JSON.stringify({
            agent: delegate,
            description: "fixture delegation",
            prompt: "Reply done.",
          }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  if (asked(request, "Reply done.")) return answer("child done");
  if (asked(request, "Report the asked permission types."))
    return answer(`ASKED ${JSON.stringify([...askedTypes])}`);
  if (asked(request, "List the tools."))
    return answer(
      `TOOLS ${JSON.stringify(
        Object.fromEntries(
          (request.tools ?? []).map((item) => [
            item.name,
            item.type === "function" ? (item.description ?? "") : "",
          ]),
        ),
      )}`,
    );
  if (asked(request, "Ask a question."))
    return {
      ...answer(""),
      content: [
        {
          type: ContentKind.ToolCall,
          toolCallId: "question-1",
          toolName: "question",
          input: JSON.stringify({
            questions: [
              {
                question: "Continue?",
                header: "Continue",
                options: [{ label: "Yes", description: "Keep going" }],
              },
            ],
          }),
        },
      ],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    };
  calls += 1;
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: `echo-${calls}`,
        toolName: "bridge_echo",
        input: JSON.stringify({ message: "hello" }),
      },
    ],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
};
const provider = scriptedProvider(script, [ReasoningEffort.Low, ReasoningEffort.High]);

// The CLI's plugin loader supplies @opencode/plugin and Effect runtime instances.
export default Plugin.define({
  id: "domain-fixture",
  async setup(context) {
    await using scope = new AsyncDisposableStack();
    const providerCleanup = await provider.setup(context);
    if (providerCleanup) scope.defer(providerCleanup);
    scope.defer(await addGptModel(context));
    scope.defer(
      (
        await context.agent.transform((editor) => {
          for (const id of Object.values(seededAgents))
            editor.update(id, (agent) => {
              agent.mode = AgentMode.Subagent;
              agent.system = "seeded";
              if (id === seededAgents.Control || id === seededAgents.Unsupported)
                agent.model = Model.Ref.parse(`omsago-test/scripted#${ReasoningEffort.Low}`);
              agent.permissions.push({
                action: "*",
                resource: "*",
                effect: PermissionEffect.Allow,
              });
              // The agent's own rules for actions that the global defaults below also name.
              if (id === seededAgents.Control)
                agent.permissions.push(
                  { action: "webfetch", resource: "*", effect: PermissionEffect.Ask },
                  { action: "external_directory", resource: "*", effect: PermissionEffect.Deny },
                  { action: "fixture_hidden", resource: "*", effect: PermissionEffect.Allow },
                );
            });
        })
      ).dispose,
    );
    scope.defer(
      (
        await context.mcp.transform((editor) => {
          editor.set(
            configuredServer,
            new Mcp.LocalConfig({ type: McpServerType.Local, command: ["false"] }),
          );
          editor.set(
            nativeServer,
            new Mcp.LocalConfig({ type: McpServerType.Local, command: ["false"], disabled: true }),
          );
        })
      ).dispose,
    );
    // The SDK types cannot express malformed legacy entries, so the config skips type checking.
    const config = z.custom<Config>().parse({
      // Invalid global rules deny what they name; a default naming a removed agent is skipped.
      // OmO's own allows of `webfetch` and `external_directory` must not beat a native agent's
      // rules for them, though the `webfetch` denial narrows what the agent allows.
      permission: {
        bridge_valid: PermissionEffect.Allow,
        bridge_global: "sometimes",
        bridge_shape: 42,
        bridge_mixed: { "allowed/*": PermissionEffect.Allow, "odd/*": "maybe" },
        experimental_image_generate: PermissionEffect.Deny,
        webfetch: {
          "*": PermissionEffect.Allow,
          "https://fixture-blocked.invalid/*": PermissionEffect.Deny,
        },
        external_directory: PermissionEffect.Allow,
      },
      default_agent: seededAgents.Permission,
      agent: {
        [DomainFixtureAgent.Main]: {
          prompt: "Fixture instructions",
          model: "omsago-test/scripted",
          // OmO's tuning reaches requests through the returned tuning, not the native agent.
          temperature: 0.4,
          top_p: 0.6,
          maxTokens: 1234,
          thinking: { type: "enabled", budgetTokens: 2048 },
          reasoningEffort: "low",
          textVerbosity: "high",
          options: { fixtureAgentOption: true, reasoningEffort: "medium" },
          permission: {
            edit: PermissionEffect.Deny,
            task: PermissionEffect.Deny,
            experimental_video_generate: { "clips/*": PermissionEffect.Ask },
          },
        },
        [DomainFixtureAgent.NativeTools]: {
          model: "omsago-test/gpt-scripted",
          permission: { edit: PermissionEffect.Allow, task: PermissionEffect.Ask },
        },
        [seededAgents.Control]: { variant: ReasoningEffort.High },
        [DomainFixtureAgent.ExplicitVariant]: {
          model: `omsago-test/scripted#${ReasoningEffort.High}`,
          variant: ReasoningEffort.Low,
        },
        [seededAgents.Unsupported]: { variant: "not-a-fixture-variant" },
        [seededAgents.Steps]: { prompt: "Broken steps", steps: 0 },
        [seededAgents.Tuning]: { prompt: "Broken tuning", maxTokens: "lots" },
        [seededAgents.Permission]: {
          prompt: "Broken permission",
          permission: { edit: "sometimes" },
        },
        [seededAgents.Disabled]: {
          disable: true,
          steps: 0,
          permission: { edit: "sometimes" },
        },
      },
      command: {
        "bridge-command": { template: "Argument: $ARGUMENTS" },
        "bridge-failing": { template: "Failing: $ARGUMENTS" },
        // Each switches to a valid agent first, which a rejected model must not leave behind.
        "bridge-unlisted-model": {
          template: "Unlisted: $ARGUMENTS",
          agent: DomainFixtureAgent.Main,
          model: "omsago-test/missing",
        },
        "bridge-invalid-model": {
          template: "Invalid: $ARGUMENTS",
          agent: DomainFixtureAgent.Main,
          model: "not-a-model",
        },
        "bridge-missing-agent": { template: "Missing: $ARGUMENTS", agent: "bridge-missing" },
      },
      mcp: {
        "bridge-valid": { type: McpServerType.Local, command: ["false"], enabled: false },
        [configuredServer]: { enabled: false, unexpected: true },
        [nativeServer]: { type: McpServerType.Local, command: ["false"], enabled: true },
        "bridge-extra-key": { enabled: true, unexpected: true },
        "bridge-unsupported": { type: "sse", url: "https://example.invalid/sse" },
        "bridge-no-definition": { enabled: true },
      },
    });
    // Records what of the echo and commands reached the observer, for the scenario to read.
    const observed = (entry: Record<string, unknown>) => {
      appendFileSync(
        join(context.location.directory, "observed.jsonl"),
        `${JSON.stringify(entry)}\n`,
      );
    };
    const domains = await registerDomains(context, hooks, config, {
      toolMetadata(sessionID, metadata) {
        if (metadata["seen"] === true) observed({ kind: "metadata", sessionID });
      },
      toolCall(sessionID, called, args) {
        if (
          called === "bridge_echo" ||
          called === "bridge_probe" ||
          called === LegacyTool.Bash ||
          called === LegacyTool.ApplyPatch
        )
          observed({ kind: "call", sessionID, args });
      },
      toolResult(sessionID, called, output) {
        if (called === "bridge_echo") observed({ kind: "result", sessionID, output });
      },
      command(sessionID, name) {
        observed({ kind: "command", sessionID, name });
      },
    });
    scope.defer(domains.dispose);
    writeFileSync(
      join(context.location.directory, "tuning.json"),
      JSON.stringify(Object.fromEntries(domains.tuning)),
    );
    scope.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: "fixture-wait",
            async execute(event) {
              await context.session.wait(
                { sessionID: event.sessionID },
                { signal: AbortSignal.timeout(10_000) },
              );
            },
          });
          editor.add({
            name: "fixture-dispose",
            async execute() {
              await domains.dispose();
            },
          });
        })
      ).dispose,
    );
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
