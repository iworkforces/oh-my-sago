import type { SkillInfo } from "@opencode/client";
import { Plugin } from "@opencode/plugin";
import { ContentKind, MessageRole, OmoAgentName } from "../../../src/enums.js";
import { answer, type Script, scriptedProvider } from "../scripted-provider.js";

type Call = readonly [toolName: string, input: Readonly<Record<string, unknown>>];

function calls(...entries: readonly Call[]): Awaited<ReturnType<Script>> {
  return {
    ...answer(""),
    content: entries.map(([toolName, input]) => ({
      type: ContentKind.ToolCall,
      toolCallId: toolName,
      toolName,
      input: JSON.stringify(input),
    })),
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
}

let hostSkills: (() => Promise<readonly SkillInfo[]>) | undefined;

const provider = scriptedProvider(async (request) => {
  const prompt = request.prompt.flatMap((message) =>
    message.role === MessageRole.User
      ? message.content.flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
      : [],
  );
  const answered = request.prompt.some((message) => message.role === MessageRole.Tool);
  if (prompt.some((text) => text.includes("fixture-subagent-child"))) {
    if (!answered)
      return calls(
        ["skill", { name: "OpenCode" }],
        ["skill_mcp", { mcp_name: "fixture-mcp-selected", tool_name: "ping" }],
        ["execute", { code: "return await tools.fixture.ping({})" }],
      );
    // load_skills reaches the child as system text: the fixture body and the host's own copy.
    const system = request.prompt
      .flatMap((message) => (message.role === MessageRole.System ? [message.content] : []))
      .join("\n");
    const opencode = (await hostSkills?.())?.find((skill) => skill.id === "opencode");
    return answer(
      opencode !== undefined &&
        system.includes(opencode.content.trim()) &&
        system.includes("Fixture skill.")
        ? "skills injected"
        : "skills missing",
    );
  }
  if (prompt.includes("fixture-subagent"))
    return answered
      ? answer("done")
      : calls([
          "task",
          {
            description: "Probe subagent access",
            prompt: "fixture-subagent-child",
            subagent_type: OmoAgentName.Explore,
            run_in_background: false,
            load_skills: ["OpenCode", "fixture-mcp-selected"],
          },
        ]);
  const server = prompt.find((text) => text.startsWith("fixture-mcp-"));
  if (server === undefined || answered) return answer("done");
  return calls(["skill_mcp", { mcp_name: server, tool_name: "ping" }]);
});

export default Plugin.define({
  id: provider.id,
  async setup(context) {
    hostSkills = async () =>
      (await context.skill.list({ location: { directory: context.location.directory } })).data;
    return provider.setup(context);
  },
});
