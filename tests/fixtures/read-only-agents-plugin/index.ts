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
    await file(path).write("probe");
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
  // A session keeps its earlier commands, so only those after the last answered call count. OmO holds
  // a child for two seconds after each prompt: a call it refused meanwhile is made again.
  const answered = request.prompt.findLastIndex(
    (message) =>
      message.role === MessageRole.Tool &&
      !JSON.stringify(message.content).includes("skipped by gate: reserved"),
  );
  const next = request.prompt.length;
  const text = request.prompt
    .slice(answered + 1)
    .flatMap((message) => (message.role === MessageRole.User ? message.content : []))
    .flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
    .join("\n");
  // The target is an agent, whose name may hold spaces, or the session of a child to continue.
  const [, target, delegated] = /^fixture-delegate (.+?) (\{.+\})$/m.exec(text) ?? [];
  if (target !== undefined && delegated !== undefined)
    return call(
      LegacyTool.Task,
      {
        description: "Write scratch files",
        prompt: `fixture-write ${delegated}`,
        ...(target.startsWith("ses_") ? { task_id: target } : { subagent_type: target }),
        run_in_background: false,
        load_skills: [],
      },
      `delegate-${next}`,
    );
  const [, files] = /^fixture-write (.+)$/m.exec(text) ?? [];
  if (files !== undefined)
    return call(NativeTool.Execute, { code: writing(files) }, `write-${next}`);
  const execute = request.tools?.find(({ name }) => name === NativeTool.Execute);
  return answer((execute?.type === "function" ? execute.description : undefined) ?? "none");
});
