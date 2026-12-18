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
  "Use a plain JavaScript string for simple one-line commands. For text containing backticks, `${`, backslashes or both kinds of quote, use an input block even on one line to avoid escaping or interpolation.",
  "Choose a tag absent from the text. Only the opening delimiter starts with `//`. Before sending, check that each closing tag is alone at column 1 with no spaces, quotes, `//` or semicolon. Start JavaScript on the next line.",
  "If an input block `has no closing ... line`, resend the complete program with the exact tag named in the error on its own line.",
  "This example returns the command verbatim:",
  `// @input: ${codeModeExample.name} <<'END'`,
  codeModeExample.text,
  "END",
  `return inputs.${codeModeExample.name};`,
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
