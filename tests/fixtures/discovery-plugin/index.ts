import { join } from "node:path";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import omsago from "../../../src/index.js";
import { ContentKind, MessageRole } from "../../../src/enums.js";
import { nativeOwnersFile } from "../discovery-commands.js";
import { answer, scriptedProvider } from "../scripted-provider.js";

const requests: string[][] = [];
const provider = scriptedProvider(async (request) => {
  const texts = request.prompt.flatMap((message) =>
    message.role === MessageRole.User
      ? message.content.flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
      : [],
  );
  requests.push(texts);
  const input = texts.find((text) => text.startsWith("DISCOVERY_SKILL "));
  if (input === undefined || request.prompt.some((message) => message.role === MessageRole.Tool))
    return answer("discovery complete");
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: "discovery-skill",
        toolName: "skill",
        input: JSON.stringify({ name: input.slice("DISCOVERY_SKILL ".length) }),
      },
    ],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
});

export default Plugin.define({
  id: "discovery-fixture",
  async setup(context) {
    await using scope = new AsyncDisposableStack();
    const providerCleanup = await provider.setup(context);
    if (providerCleanup) scope.defer(providerCleanup);
    const ownersFile = Bun.file(join(context.location.directory, nativeOwnersFile));
    const owners = (await ownersFile.exists())
      ? z.array(z.string()).parse(await ownersFile.json())
      : [];
    scope.defer(
      (
        await context.command.transform((editor) => {
          for (const name of owners)
            editor.add({
              name,
              description: "NATIVE owner",
              async execute({ sessionID, prompt, delivery }) {
                await context.session.prompt({
                  sessionID,
                  text: `NATIVE_OWNER ${prompt.text}`,
                  delivery,
                });
              },
            });
        })
      ).dispose,
    );
    const cleanup = await omsago.setup(context);
    if (cleanup) scope.defer(cleanup);
    scope.defer(
      (
        await context.command.transform((editor) => {
          editor.add({
            name: "discovery-wait",
            async execute(event) {
              await context.session.wait(
                { sessionID: event.sessionID },
                { signal: AbortSignal.timeout(30_000) },
              );
            },
          });
          editor.add({
            name: "discovery-requests",
            async execute() {
              await Bun.write(
                join(context.location.directory, "discovery-requests.json"),
                JSON.stringify(requests),
              );
            },
          });
        })
      ).dispose,
    );
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
