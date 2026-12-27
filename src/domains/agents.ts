import type { AgentConfig, Config } from "@opencode-ai/sdk";
import { Agent, Model, type Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { z } from "zod";
import {
  AgentMode,
  DefaultModelVariant,
  LegacyTool,
  NativeAction,
  PermissionEffect,
  permissionEffects,
} from "../enums.js";
import { watchMcpServers } from "./mcp.js";
import {
  type NativePermission,
  nativeAction,
  nativePermissions,
  placeGlobal,
} from "./permissions.js";
import { errorMessage, jsonRecord } from "./value.js";
import { planningCollaborators, type PlanningCollaborators, registerPlanning } from "./planning.js";
import { allowAgentScratch, readOnlyAgents, scratchRules } from "./scratch.js";

const modelVariant = z
  .string()
  .transform((value) => Model.VariantID.make(value))
  .optional();

/** Every legacy agent field the update applies, including the extras the SDK type omits. */
const agentSettings = z.object({
  prompt: z.string().optional(),
  description: z.string().optional(),
  mode: z.enum(AgentMode).optional(),
  color: z.string().optional(),
  maxSteps: z.number().int().positive().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  hidden: z.boolean().optional(),
  variant: modelVariant,
  reasoning: modelVariant,
  steps: z.number().int().positive().optional(),
  options: jsonRecord.optional(),
  providerOptions: jsonRecord.optional(),
  thinking: jsonRecord.optional(),
  reasoningEffort: z.string().optional(),
  maxTokens: z.number().int().positive().optional(),
  textVerbosity: z.string().optional(),
});

/**
 * The request options a valid legacy agent definition gives each request it runs, by agent name.
 * Native agents carry no such settings, so session requests seed them; see `seedAgentOptions`.
 * Typed keys are generation settings, and any other key is a provider option.
 */
export type AgentTuning = ReadonlyMap<string, Readonly<Record<string, unknown>>>;

function agentOptions(settings: z.infer<typeof agentSettings>): Record<string, unknown> {
  const { options, providerOptions, thinking, reasoningEffort, textVerbosity } = settings;
  const { temperature, top_p: topP, maxTokens } = settings;
  const fields = { thinking, reasoningEffort, textVerbosity, temperature, topP, maxTokens };
  const defined = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
  // Defined fields beat legacy `options`; OmO's explicit provider overrides beat its defaults.
  return { ...options, ...defined, ...providerOptions };
}

const toolToggles = z.record(z.string(), z.boolean());

/** A legacy agent entry whose every field already parsed, so applying it cannot throw. */
interface AgentOverride {
  readonly name: Agent.Name;
  readonly settings: z.infer<typeof agentSettings>;
  readonly model: Agent.Info["model"];
  /** The agent's own rules, which come after every global one. */
  readonly permissions: readonly NativePermission[];
}

const effect = z.enum(permissionEffects);

/**
 * Parses the top-level rules one entry at a time, so one bad rule cannot fail setup. Skipping it
 * would widen every agent, so an invalid effect denies its action and resource, and an entry of
 * the wrong shape denies its action for every resource.
 */
function globalPermissions(value: unknown): NativePermission[] {
  if (value === undefined) return [];
  const entries: [string, unknown][] =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.entries(value)
      : [["*", value]];
  const denied = (action: string, resource: string, rule: unknown): NativePermission => {
    console.warn("omsago: Denying an invalid permission rule", {
      permission: action,
      resource,
      rule: JSON.stringify(rule) ?? String(rule),
    });
    return { action: nativeAction(action), resource, effect: PermissionEffect.Deny };
  };
  return entries.flatMap(([action, rule]): NativePermission[] => {
    if (typeof rule === "string") {
      const parsed = effect.safeParse(rule);
      return [
        parsed.success
          ? { action: nativeAction(action), resource: "*", effect: parsed.data }
          : denied(action, "*", rule),
      ];
    }
    if (typeof rule !== "object" || rule === null || Array.isArray(rule))
      return [denied(action, "*", rule)];
    return Object.entries(rule).map(([resource, decision]) => {
      const parsed = effect.safeParse(decision);
      return parsed.success
        ? { action: nativeAction(action), resource, effect: parsed.data }
        : denied(action, resource, decision);
    });
  });
}

/**
 * Turns the legacy top-level `tools` toggles into global deny rules. Only `false` entries count,
 * because a native tool is available unless a rule denies it. The denials come before the
 * `permission` rules, and an agent's own toggles and permissions follow them all, so an explicit
 * rule of the agent can still allow the tool.
 */
function toolDenials(value: Config["tools"]): NativePermission[] {
  return Object.entries(value ?? {}).flatMap(([tool, enabled]): NativePermission[] =>
    enabled ? [] : [{ action: nativeAction(tool), resource: "*", effect: PermissionEffect.Deny }],
  );
}

/**
 * Allows skills, Code Mode, and the MCP servers with action `prefixes`, except where one of the
 * later `rules` allows a selection: OmO's explore keeps only its four LSP tools. A later denial
 * needs no exception, since it still wins.
 */
function skillAndMcpAccess(
  prefixes: Iterable<string>,
  rules: readonly NativePermission[],
): NativePermission[] {
  const selected = (matches: (action: string) => boolean) =>
    rules.some((rule) => rule.effect === PermissionEffect.Allow && matches(rule.action));
  return [
    ...[NativeAction.Skill, LegacyTool.SkillMcp, NativeAction.Execute].filter(
      (action) => !selected((rule) => rule === action),
    ),
    ...Array.from(prefixes)
      .filter((prefix) => !selected((rule) => rule.startsWith(prefix)))
      .map((prefix) => `${prefix}*`),
  ].map((action) => ({ action, resource: "*", effect: PermissionEffect.Allow }));
}

function prepareAgent(name: string, definition: AgentConfig): AgentOverride {
  const settings = agentSettings.parse(definition);
  const tools = toolToggles.parse(definition.tools ?? {});
  return {
    name: Agent.Name.make(name),
    settings,
    model:
      definition.model === undefined || definition.model === ""
        ? undefined
        : Model.Ref.parse(definition.model),
    permissions: [
      ...nativePermissions(
        Object.fromEntries(
          Object.entries(tools).map(([tool, enabled]) => [
            tool,
            enabled ? PermissionEffect.Allow : PermissionEffect.Deny,
          ]),
        ),
      ),
      ...nativePermissions(definition.permission),
    ],
  };
}

export async function registerAgents(
  context: Plugin.Context,
  config: Config,
  tools: readonly string[],
  editDenials: ReadonlySet<string> = new Set(),
): Promise<Registration & { readonly tuning: AgentTuning }> {
  const selection = z.object({ default_agent: z.string().optional() }).safeParse(config);
  const requested = selection.success ? selection.data.default_agent : undefined;
  if (!selection.success)
    console.warn("omsago: Ignoring a default_agent that is not an agent name", {
      reason: selection.error.message,
    });
  let defaultAgent = requested;
  const global = [...toolDenials(config.tools), ...globalPermissions(config.permission)];
  const removals: string[] = [];
  const overrides: AgentOverride[] = [];
  for (const [name, definition] of Object.entries(config.agent ?? {})) {
    if (definition === undefined) continue;
    if (definition.disable === true) {
      removals.push(name);
      continue;
    }
    try {
      overrides.push(prepareAgent(name, definition));
    } catch (error) {
      if (name === defaultAgent) defaultAgent = undefined;
      // Keeping a native agent that the config meant to restrict would widen its access.
      console.warn("omsago: Removing agent with an invalid definition", {
        agent: name,
        reason: errorMessage(error),
      });
      removals.push(name);
    }
  }
  const models = overrides.some(
    ({ model, settings: { variant, reasoning } }) =>
      reasoning !== undefined ||
      (model === undefined && variant !== undefined && variant !== DefaultModelVariant),
  )
    ? (await context.model.list({ location: { directory: context.location.directory } })).data
    : [];
  const readOnly = readOnlyAgents(config.agent, editDenials);
  const scratch = await scratchRules();
  let collaborators: PlanningCollaborators | undefined;
  await using scope = new AsyncDisposableStack();
  const servers = await watchMcpServers(context, config, tools, () => context.agent.reload());
  scope.defer(servers.dispose);
  const agents = await context.agent.transform((editor) => {
    for (const name of removals) editor.remove(name);
    for (const { name, settings, model, permissions } of overrides) {
      editor.update(name, (agent) => {
        agent.name = name;
        if (model !== undefined) agent.model = model;
        const { variant, reasoning } = settings;
        const selectedModel = agent.model;
        if (selectedModel !== undefined) {
          const offers = (id: Model.VariantID) =>
            models.some(
              (entry) =>
                entry.providerID === selectedModel.providerID &&
                entry.id === selectedModel.id &&
                entry.variants.some((offered) => offered.id === id),
            );
          // OmO's planner can carry reasoning separately from its fallback variant.
          if (reasoning !== undefined && offers(reasoning))
            agent.model = { ...selectedModel, variant: reasoning };
          else if (
            variant !== undefined &&
            (model !== undefined || variant === DefaultModelVariant || offers(variant))
          )
            agent.model = { ...selectedModel, variant };
        }
        const { head, tail } = placeGlobal(agent.permissions, global);
        // A legacy agent with its own prompt, like OmO's explore, replaces the native agent of the
        // same name. The native agent's allowlist would keep it from skills and MCP servers, so
        // allow them right after that `*` denial; every later rule still applies.
        const denial = head.findLastIndex(
          (rule) =>
            rule.action === "*" && rule.resource === "*" && rule.effect === PermissionEffect.Deny,
        );
        if (settings.prompt !== undefined && settings.prompt !== agent.system && denial !== -1)
          head.splice(
            denial + 1,
            0,
            ...skillAndMcpAccess(servers.prefixes(), [
              ...head.slice(denial + 1),
              ...tail,
              ...permissions,
            ]),
          );
        if (settings.prompt !== undefined) agent.system = settings.prompt;
        if (settings.description !== undefined) agent.description = settings.description;
        if (settings.mode !== undefined) agent.mode = settings.mode;
        if (settings.hidden !== undefined) agent.hidden = settings.hidden;
        if (settings.color !== undefined) agent.color = settings.color;
        const steps = settings.steps ?? settings.maxSteps;
        if (steps !== undefined) agent.steps = steps;
        const rules = [...head, ...tail, ...permissions];
        // OmO's denial of edits would also refuse the temporary files OpenCode asks for.
        agent.permissions = readOnly.has(name) ? allowAgentScratch(rules, scratch) : rules;
      });
    }
    collaborators = planningCollaborators(editor, config.agent);
    if (defaultAgent === undefined || editor.get(defaultAgent) === undefined) {
      if (requested !== undefined)
        console.warn("omsago: Keeping the native default agent", {
          default_agent: requested,
          reason: "it names no agent with a valid definition",
        });
      return;
    }
    editor.default(defaultAgent);
  });
  scope.defer(agents.dispose);
  // Stop watching before the transform goes, so servers closing at shutdown reload nothing.
  scope.defer(servers.dispose);
  scope.defer(await registerPlanning(context, config.agent, () => collaborators));
  const tuning = new Map(
    overrides.flatMap(({ name, settings }) => {
      const options = agentOptions(settings);
      return Object.keys(options).length === 0 ? [] : [[name, options] as const];
    }),
  );
  const owned = scope.move();
  return { dispose: () => owned.disposeAsync(), tuning };
}
