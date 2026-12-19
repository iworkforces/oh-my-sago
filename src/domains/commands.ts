import type { Hooks } from "@opencode-ai/plugin";
import type { Config } from "@opencode-ai/sdk";
import { Model, type Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { LegacyObserver } from "./tools.js";
import { CompatibilityError, errorMessage } from "./value.js";
import { expandCommand } from "./command-expansion.js";
import { promptInput } from "./prompt.js";
import { PartKind } from "../enums.js";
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
      editor.add({
        name,
        ...(definition.description === undefined ? {} : { description: definition.description }),
        async execute(event) {
          if (definition.subtask === true) throw new CompatibilityError(`command ${name}: subtask`);
          if (/!`|@\{/.test(definition.template.replaceAll(upstream, "")))
            throw new CompatibilityError(`command ${name}: shell or file expansion`);
          if (model instanceof Error) throw model;
          const switching = await resolveSwitch(context, event.sessionID, {
            agent: definition.agent === "" ? undefined : definition.agent,
            model,
          });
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
          const since = Date.now();
          try {
            await forSession(event.sessionID, async () => {
              await hooks[LegacyHook.CommandExecuteBefore]?.(
                { command: name, sessionID: event.sessionID, arguments: argumentsText },
                output,
              );
            });
          } finally {
            observer.command(event.sessionID, name, since);
          }
          const text = output.parts
            .map((part) => {
              if (part.type !== PartKind.Text)
                throw new CompatibilityError(`command ${name}: ${part.type} part`);
              return part.text;
            })
            .join("\n");
          await applySwitch(context, event.sessionID, switching);
          await context.session.prompt({
            sessionID: event.sessionID,
            ...promptInput(event.prompt, expanded, text),
            delivery: event.delivery,
          });
        },
      });
    }
  });
}
