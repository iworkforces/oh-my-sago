import type { Hooks } from "@opencode-ai/plugin";
import type { Config } from "@opencode-ai/sdk";
import { Model, type Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { LegacyObserver } from "./tools.js";
import { CompatibilityError, errorMessage } from "./value.js";
import { expandCommand } from "./command-expansion.js";
import { commandTextParts } from "./command-parts.js";
import { promptInput } from "./prompt.js";
import { AgentMode, PartKind } from "../enums.js";
import { LegacyHook } from "../hooks.js";
import { applySwitch, resolveSwitch } from "../session/model.js";
import { forSession } from "../client/toast-session.js";

/** OmO's git instructions name the tracking branch with this literal, which expands nothing. */
const upstream = "@{upstream}";

/** Parses a command's `model` once; a bad reference fails that command's runs, not registration. */
function commandModel(name: string, model: string | undefined): Model.Ref | Error | undefined {
  if (model === undefined || model === "") return undefined;
  try {
    return Model.Ref.parse(model);
  } catch (error) {
    return new CompatibilityError(`command ${name}: model ${model} (${errorMessage(error)})`);
  }
}

/** OpenCode runs a command as a child when its agent is a subagent, unless it sets `subtask`. */
async function runsAsSubagent(context: Plugin.Context, agent: string): Promise<boolean> {
  const { data } = await context.agent.list({
    location: { directory: context.location.directory },
  });
  return data.find((entry) => entry.id === agent)?.mode === AgentMode.Subagent;
}

export async function registerCommands(
  context: Plugin.Context,
  hooks: Hooks,
  config: Config,
  observer: LegacyObserver,
): Promise<Registration> {
  // The host's own commands and those of plugins set up before this one keep their names.
  const visible = new Set(
    (await context.command.list({ location: { directory: context.location.directory } })).data.map(
      ({ name }) => name,
    ),
  );
  return context.command.transform((editor) => {
    for (const [name, definition] of Object.entries(config.command ?? {})) {
      if (visible.has(name)) continue;
      const model = commandModel(name, definition.model);
      const agent = definition.agent === "" ? undefined : definition.agent;
      editor.add({
        name,
        ...(definition.description === undefined ? {} : { description: definition.description }),
        async execute(event) {
          if (definition.subtask === true) throw new CompatibilityError(`command ${name}: subtask`);
          if (/!`|@\{/.test(definition.template.replaceAll(upstream, "")))
            throw new CompatibilityError(`command ${name}: shell or file expansion`);
          if (model instanceof Error) throw model;
          if (
            agent !== undefined &&
            definition.subtask === undefined &&
            (await runsAsSubagent(context, agent))
          )
            throw new CompatibilityError(`command ${name}: subtask`);
          const switching = await resolveSwitch(context, event.sessionID, { agent, model });
          const argumentsText = event.prompt.text;
          const expanded = expandCommand(definition.template, argumentsText);
          const id = crypto.randomUUID();
          const output: Parameters<NonNullable<Hooks[typeof LegacyHook.CommandExecuteBefore]>>[1] =
            {
              parts: [
                {
                  type: PartKind.Text,
                  id,
                  messageID: id,
                  sessionID: event.sessionID,
                  text: expanded.text,
                },
              ],
            };
          // OmO answers a dispatch once, keyed by the first identity field it finds. Without one it
          // skips the same command and arguments for 100 ms, which drops an intentional repeat.
          const dispatch = {
            command: name,
            sessionID: event.sessionID,
            arguments: argumentsText,
            messageID: id,
          };
          const since = Date.now();
          try {
            await forSession(event.sessionID, async () => {
              await hooks[LegacyHook.CommandExecuteBefore]?.(dispatch, output);
            });
          } finally {
            observer.command(event.sessionID, name, since);
          }
          const prompt = promptInput(
            event.prompt,
            expanded,
            commandTextParts(name, { id, text: expanded.text }, output.parts),
          );
          await applySwitch(context, event.sessionID, switching);
          await context.session.prompt({
            sessionID: event.sessionID,
            ...prompt,
            delivery: event.delivery,
          });
        },
      });
    }
  });
}
