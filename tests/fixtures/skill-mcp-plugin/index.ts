import { answer, scriptedProvider } from "../scripted-provider.js";

export default scriptedProvider(async (request) => {
  const prompt = request.prompt.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );
  const server = prompt.find((text) => text.startsWith("fixture-mcp-"));
  if (server === undefined || request.prompt.some((message) => message.role === "tool"))
    return answer("done");
  return {
    ...answer(""),
    content: [
      {
        type: "tool-call",
        toolCallId: "probe",
        toolName: "skill_mcp",
        input: JSON.stringify({ mcp_name: server, tool_name: "ping" }),
      },
    ],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
});
