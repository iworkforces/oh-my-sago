import { ContentKind, LegacyTool, MessageRole, NativeTool } from "../../../src/enums.js";
import { call } from "../provider-plugin/planning.js";
import { answer, scriptedProvider } from "../scripted-provider.js";

/**
 * Tries to write each file as models do with full Code Mode, and reports what came of it. A path
 * that ends in a slash is a worktree to remove instead.
 */
const writing = (files: string) => `
const write = async (path) => {
  try {
    if (path.endsWith("/")) {
      // OpenCode removes only a worktree it has listed.
      await tools.opencode.worktree_list();
      await tools.opencode.worktree_remove({ directory: path, force: true });
      return "removed";
    }
    await Bun.write(path, "probe");
    return "written";
  } catch (error) {
    return error.message;
  }
};
const entries = Object.entries(${files});
return Object.fromEntries(
  await Promise.all(entries.map(async ([name, path]) => [name, await write(path)])),
);`;

export default scriptedProvider(async (request) => {
  if (request.prompt.some(({ role }) => role === MessageRole.Tool)) {
    const execute = request.tools?.find(({ name }) => name === NativeTool.Execute);
    return answer((execute?.type === "function" ? execute.description : undefined) ?? "none");
  }
  const text = request.prompt
    .flatMap((message) => (message.role === MessageRole.User ? message.content : []))
    .flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
    .join("\n");
  // An agent's name may hold spaces.
  const [, agent, delegated] = /^fixture-delegate (.+?) (\{.+\})$/m.exec(text) ?? [];
  if (agent !== undefined && delegated !== undefined)
    return call(
      LegacyTool.Task,
      {
        description: "Write scratch files",
        prompt: `fixture-write ${delegated}`,
        subagent_type: agent,
        run_in_background: false,
        load_skills: [],
      },
      "delegate",
    );
  const [, files] = /^fixture-write (.+)$/m.exec(text) ?? [];
  return files === undefined
    ? answer("done")
    : call(NativeTool.Execute, { code: writing(files) }, "write");
});
