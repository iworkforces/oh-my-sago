import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { NativeTool } from "../enums.js";
import { NativeSessionHook } from "../hooks.js";

/**
 * One line that a string or template literal would break, held in an input block: Code Mode reads
 * the block's text verbatim as `inputs.<name>`, also where `full_codemode` is off.
 */
export const codeModeExample: { readonly name: string; readonly text: string } = {
  name: "cmd",
  text: "grep -rn -e '`[^`]*`' -e '\\$\\{' docs | cut -c1-200",
};

/**
 * What each request's `execute` tool adds to OpenCode's description. OpenCode suggests input blocks
 * only for multi-line text, and only with `full_codemode`, so shell commands, regexes and Markdown
 * still reach the parser as literals whose backticks, `${` and backslashes break the program or
 * silently change the text.
 */
export const codeModeGuidance: string = [
  "Put text that holds a backtick, `${`, a backslash or both kinds of quote, such as a shell command, regex, path, Markdown or source code, in an input block even when it is a single line, never in a string or template literal. In a template literal a backtick ends the literal, `${` interpolates and a backslash starts an escape, so the program fails to parse or the text silently changes. The block runs from its `// @input:` line to a line of just its tag, so pick a tag absent from the text:",
  `// @input: ${codeModeExample.name} <<'END'`,
  codeModeExample.text,
  "END",
  `Then use \`inputs.${codeModeExample.name}\` where the text belongs.`,
].join("\n");

/**
 * Adds the guidance to the `execute` tool of every request that offers it. Like the definitions in
 * tools.ts, it reshapes only the request's copy, and compaction requests offer the same tools.
 */
export async function registerCodeMode(context: Plugin.Context): Promise<() => Promise<void>> {
  await using scope = new AsyncDisposableStack();
  const offer = (event: SessionContext) => {
    const execute = event.tools[NativeTool.Execute];
    if (execute === undefined) return;
    event.tools[NativeTool.Execute] = {
      ...execute,
      description: `${execute.description}\n${codeModeGuidance}`,
    };
  };
  scope.defer((await context.session.hook(NativeSessionHook.Context, offer)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Generate, offer)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Compaction, offer)).dispose);
  const owned = scope.move();
  return () => owned.disposeAsync();
}
