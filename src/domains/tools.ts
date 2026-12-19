import { isAbsolute, posix } from "node:path";
import type { Hooks, ToolContext } from "@opencode-ai/plugin";
import type { SkillInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import type { Info } from "@opencode/plugin/promise/tool";
import { z } from "zod";
import {
  type Json,
  type JsonRecord,
  degradedMetadata,
  errorMessage,
  inputSchema,
  jsonRecord,
  legacyArguments,
  legacyName,
  metadata,
  nativeArguments,
} from "./value.js";
import { mcpAction } from "./mcp.js";
import { nativeAction } from "./permissions.js";
import { LegacyTool, NativeAction, NativeTool, ToolContentKind } from "../enums.js";
import { forSession } from "../client/toast-session.js";
import { driftedContract } from "../drift.js";
import { LegacyHook, NativeSessionHook, NativeToolHook } from "../hooks.js";
import { nativeTodoListKey } from "../native-todo.js";

type ToolArgs = NonNullable<Hooks["tool"]>[string]["args"];
type AskInput = Parameters<ToolContext["ask"]>[0];
/**
 * The legacy context plus the `callID` OmO keys the metadata a tool publishes by, which the SDK's
 * type omits.
 */
type LegacyToolContext = ToolContext & { readonly callID: string };
const titleKey = "title";
const skillMcpCall = z.object({
  mcp_name: z.string(),
  tool_name: z.string().optional(),
  resource_name: z.string().optional(),
  prompt_name: z.string().optional(),
});
const skillHeader = "## Skill: ";
const loadedSkill = /^## Skill: (.*)\n\n\*\*Base directory\*\*: (.*)\n/;
/** Sees what legacy tools and commands do in a session. */
export interface LegacyObserver {
  /** Metadata a legacy tool publishes while it runs. */
  toolMetadata(sessionID: string, metadata: Readonly<Record<string, unknown>>): void;
  /**
   * A tool call legacy hooks handled since then, with the arguments they left it, also when a hook
   * failed and the call does not run.
   */
  toolCall(sessionID: string, tool: string, args: unknown, since: number): void;
  /** The text a tool call returned, before legacy hooks change it. */
  toolResult(sessionID: string, tool: string, output: string): void;
  /**
   * A command, named without its slash, that legacy hooks handled in the session since then, also
   * when a hook failed.
   */
  command(sessionID: string, name: string, since: number): void;
}

function describedInput(args: ToolArgs) {
  const descriptionArgs = Object.fromEntries(
    Object.entries(args).map(([key, argument]) => {
      const original = z.instanceof(z.ZodType).parse(argument);
      const copy = z.clone(original, original.def);
      const meta = z.globalRegistry.get(original);
      if (meta !== undefined) z.globalRegistry.add(copy, meta);
      return [key, copy];
    }),
  );
  return z.toJSONSchema(z.object(descriptionArgs), { io: "input" });
}

async function hostSkills(context: Plugin.Context): Promise<readonly SkillInfo[]> {
  return (await context.skill.list({ location: { directory: context.location.directory } })).data;
}

/**
 * OpenCode's rules name a skill by its ID, while OmO asks for the name of the skill it loads. OmO's
 * own skill named like the ID of one of OpenCode's, such as OmO's `browser`, is checked as
 * `omo:<name>`, so rules for OpenCode's skill leave it alone.
 */
function skillResource(skills: readonly SkillInfo[], name: string): string {
  const skill = skills.find((item) => item.name === name);
  if (skill !== undefined) return skill.id;
  return skills.some(({ id }) => id === name) ? `omo:${name}` : name;
}

/**
 * OmO gives a skill without a file its working directory as base directory. OpenCode keeps the
 * files of such a skill, `skill://<id>/SKILL.md`, under `skill://<id>`.
 */
async function withSkillBase(context: Plugin.Context, output: string): Promise<string> {
  const loaded = loadedSkill.exec(output);
  if (loaded === null && output.startsWith(skillHeader))
    driftedContract("skill header", { anchor: skillHeader });
  if (loaded === null || loaded[2] !== process.cwd()) return output;
  const [header, name] = loaded;
  let skills: readonly SkillInfo[];
  try {
    skills = await hostSkills(context);
  } catch (error) {
    console.warn("omsago: Keeping the base directory OmO reported for a skill", {
      skill: name,
      reason: errorMessage(error),
    });
    return output;
  }
  const skill = skills.find((item) => item.name === name && !isAbsolute(item.path));
  if (skill === undefined) return output;
  return `## Skill: ${name}\n\n**Base directory**: ${posix.dirname(skill.path)}\n${output.slice(header.length)}`;
}

export async function prepareTools(
  context: Plugin.Context,
  hooks: Hooks,
  observer: LegacyObserver,
): Promise<readonly Info[]> {
  const tools: Info[] = [];
  for (const [name, definition] of Object.entries(hooks.tool ?? {})) {
    const schema = z.object(definition.args);
    let described: ReturnType<typeof describedInput>;
    try {
      described = describedInput(definition.args);
    } catch (error) {
      // zod throws a plain Error, not a ZodError, for types JSON Schema cannot represent.
      console.warn("omsago: Skipping tool whose arguments have no JSON Schema", {
        tool: name,
        reason: errorMessage(error),
      });
      continue;
    }
    tools.push({
      name,
      description: definition.description,
      input: described,
      output: { type: "string" },
      options: { codemode: false, permission: nativeAction(name) },
      async execute(input: Json, call) {
        call.signal.throwIfAborted();
        const progress = new Map<Promise<void>, number>();
        let nextProgress = 0;
        let progressFailure: { readonly order: number; readonly reason: unknown } | undefined;
        const args = schema.parse(input);
        const ask = async (request: AskInput) => {
          const action = nativeAction(request.permission);
          const skills = action === NativeAction.Skill ? await hostSkills(context) : undefined;
          const resources = (patterns: readonly string[]) =>
            skills === undefined ? patterns : patterns.map((item) => skillResource(skills, item));
          await context.permission.assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action,
            resources: resources(request.patterns),
            save: resources(request.always),
            metadata: degradedMetadata(request.metadata, `${name} permission request`),
            source: { type: "tool", messageID: call.messageID, id: call.id },
          });
        };
        if (name === LegacyTool.SkillMcp) {
          // OmO's own MCP clients run the call, past OpenCode's checks. OmO skips an empty
          // operation and itself rejects a call that names none or several.
          const { mcp_name, tool_name, resource_name, prompt_name } = skillMcpCall.parse(args);
          const resources = [tool_name, resource_name, prompt_name].flatMap((item) =>
            item === undefined || item === "" ? [] : [mcpAction(mcp_name, item)],
          );
          if (resources.length > 0)
            await ask({
              permission: LegacyTool.SkillMcp,
              patterns: resources,
              always: resources,
              metadata: args,
            });
        }
        const legacyContext: LegacyToolContext = {
          callID: call.id,
          sessionID: call.sessionID,
          messageID: call.messageID,
          agent: call.agent,
          directory: context.location.directory,
          worktree: context.location.project.directory,
          abort: call.signal,
          metadata(update) {
            observer.toolMetadata(call.sessionID, update.metadata ?? {});
            const pending = call.progress(
              degradedMetadata(
                { ...update.metadata, [titleKey]: update.title },
                `${name} progress`,
              ),
            );
            if (progress.has(pending)) return;
            const order = nextProgress++;
            progress.set(pending, order);
            void pending.then(
              () => {
                progress.delete(pending);
              },
              (reason: unknown) => {
                progress.delete(pending);
                if (progressFailure === undefined || order < progressFailure.order) {
                  progressFailure = { order, reason };
                }
              },
            );
          },
          ask,
        };
        const returned = await forSession(call.sessionID, () =>
          definition.execute(args, legacyContext),
        );
        const result =
          name === LegacyTool.Skill && typeof returned === "string"
            ? await withSkillBase(context, returned)
            : returned;
        if (progressFailure === undefined) {
          await Promise.all(progress.keys());
        } else {
          // Already-rejected updates compete in submission order. Later updates cannot win
          // and already have rejection handlers.
          const outstanding: Promise<void>[] = [];
          for (const [pending, order] of progress) {
            if (order > progressFailure.order) break;
            outstanding.push(pending);
          }
          const failure = Promise.withResolvers<void>();
          outstanding.push(failure.promise);
          const drained = Promise.all(outstanding);
          failure.reject(progressFailure.reason);
          await drained;
        }
        const resultMetadata = name === LegacyTool.Skill ? metadata({ name: args["name"] }) : {};
        if (typeof result === "string")
          return { output: result, content: result, metadata: resultMetadata };
        return {
          output: result.output,
          content: [
            { type: ToolContentKind.Text, text: result.output },
            ...(result.attachments ?? []).map((file) => ({
              type: ToolContentKind.File,
              uri: file.url,
              mime: file.mime,
              ...(file.filename === undefined ? {} : { name: file.filename }),
            })),
          ],
          metadata: degradedMetadata(
            { ...resultMetadata, ...result.metadata, [titleKey]: result.title },
            `${name} result`,
          ),
        };
      },
    });
  }
  const prepared: Info[] = [];
  for (const definition of tools) {
    let output: { description: string; parameters: JsonRecord };
    try {
      output = { description: definition.description, parameters: inputSchema(definition.input) };
      await hooks[LegacyHook.ToolDefinition]?.({ toolID: definition.name }, output);
    } catch (error) {
      console.warn("omsago: Leaving tool as registered after a failed definition", {
        tool: definition.name,
        reason: errorMessage(error),
      });
      // A custom tool exists only here, so it registers as defined without the failed reshaping.
      prepared.push(definition);
      continue;
    }
    prepared.push({ ...definition, description: output.description, input: output.parameters });
  }
  return prepared;
}

/**
 * OpenCode offers each request the native tools its model and agent may use, such as `patch` or
 * `edit` and `write` by model. OmO writes every definition it has seen into the prompt of this
 * request and each later one as a tool to call, so a native tool is defined, under its native ID,
 * only when a request offers it. The definition reshapes that request's tool and leaves the registered one alone: the
 * Promise editor rewraps an updated tool's execute on the plugin runtime, which drops the caller's
 * context, and native events such as `form.created` then lose the location the TUI needs.
 */
async function defineOfferedTools(
  context: Plugin.Context,
  define: NonNullable<Hooks[typeof LegacyHook.ToolDefinition]>,
): Promise<AsyncDisposableStack> {
  await using scope = new AsyncDisposableStack();
  const natives = new Set((await context.tool.list()).map(({ id }) => id));
  const failed = new Set<string>();
  const offer = async (event: SessionContext) => {
    for (const [id, offered] of Object.entries(event.tools)) {
      if (!natives.has(id)) continue;
      const schema = JSON.stringify(offered.input);
      let output: { description: string; parameters: JsonRecord };
      try {
        output = { description: offered.description, parameters: jsonRecord.parse(offered.input) };
        await define({ toolID: id }, output);
        output = {
          description: z.string().parse(output.description),
          parameters: jsonRecord.parse(output.parameters),
        };
      } catch (error) {
        if (!failed.has(id))
          console.warn("omsago: Offering a tool as registered after a failed definition", {
            tool: id,
            reason: errorMessage(error),
          });
        failed.add(id);
        continue;
      }
      if (
        output.description === offered.description &&
        JSON.stringify(output.parameters) === schema
      )
        continue;
      event.tools[id] = { ...offered, description: output.description, input: output.parameters };
    }
  };
  scope.defer((await context.session.hook(NativeSessionHook.Context, offer)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Generate, offer)).dispose);
  scope.defer((await context.session.hook(NativeSessionHook.Compaction, offer)).dispose);
  return scope.move();
}

export async function registerTools(
  context: Plugin.Context,
  hooks: Hooks,
  definitions: readonly Info[],
  observer: LegacyObserver,
): Promise<() => Promise<void>> {
  await using scope = new AsyncDisposableStack();
  const define = hooks[LegacyHook.ToolDefinition];
  // The registry lists only native tools until the transform below adds the custom ones.
  if (define !== undefined) scope.use(await defineOfferedTools(context, define));
  const transform = await context.tool.transform((editor) => {
    for (const definition of definitions) editor.add(definition);
  });
  scope.defer(transform.dispose);
  const before = await context.tool.hook(NativeToolHook.ExecuteBefore, async (event) => {
    const name = event.tool;
    const output = { args: legacyArguments(name, event.input) };
    const since = Date.now();
    try {
      await forSession(event.sessionID, async () => {
        await hooks[LegacyHook.ToolExecuteBefore]?.(
          { tool: legacyName(name), sessionID: event.sessionID, callID: event.id },
          output,
        );
      });
    } finally {
      observer.toolCall(event.sessionID, legacyName(name), output.args, since);
    }
    event.input = nativeArguments(name, output.args);
  });
  scope.defer(before.dispose);
  // The tool already ran: a failing after-hook keeps its result instead of failing the call, and a
  // typed tool error would read as a declined call that interrupts the turn.
  const after = await context.tool.hook(NativeToolHook.ExecuteAfter, async (event) => {
    if (event.status === "error") return;
    try {
      const content = event.result.content;
      const text =
        typeof content === "string"
          ? content
          : (content ?? [])
              .flatMap((part) => (part.type === ToolContentKind.Text ? [part.text] : []))
              .join("\n");
      observer.toolResult(event.sessionID, legacyName(event.tool), text);
      const output = {
        title:
          typeof event.result.metadata?.[titleKey] === "string"
            ? event.result.metadata[titleKey]
            : "",
        output: text,
        metadata: structuredClone(event.result.metadata ?? {}),
      };
      // OpenCode publishes the result (and therefore the native Todo list) after this hook returns.
      await forSession(event.sessionID, async () => {
        await hooks[LegacyHook.ToolExecuteAfter]?.(
          {
            tool: legacyName(event.tool),
            sessionID: event.sessionID,
            callID: event.id,
            args: legacyArguments(event.tool, event.input),
          },
          output,
        );
      });
      const edited = z
        .object({
          output: z.string(),
          title: z.string(),
          metadata: z.record(z.string(), z.unknown()),
        })
        .parse(output);
      const changedContent =
        edited.output === text
          ? content
          : [
              { type: ToolContentKind.Text, text: edited.output },
              ...(typeof content === "string"
                ? []
                : (content ?? []).filter((part) => part.type !== ToolContentKind.Text)),
            ];
      const todos: unknown =
        event.tool === NativeTool.TodoWrite
          ? event.result.metadata?.[nativeTodoListKey]
          : undefined;
      event.result = {
        ...event.result,
        ...(typeof event.result.output === "string" ? { output: edited.output } : {}),
        ...(changedContent === undefined ? {} : { content: changedContent }),
        metadata: metadata({
          ...edited.metadata,
          ...(todos === undefined ? {} : { [nativeTodoListKey]: todos }),
          [titleKey]: edited.title,
        }),
      };
    } catch (error) {
      console.warn("omsago: Keeping the tool result after tool.execute.after failed", {
        tool: event.tool,
        reason: errorMessage(error),
      });
    }
  });
  scope.defer(after.dispose);
  const owned = scope.move();
  return () => owned.disposeAsync();
}
