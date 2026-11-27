import { stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { AgentInfo, ModelInfo, SkillInfo } from "@opencode/client";
import type { Agent, Config, Project, ProviderListResponse } from "@opencode-ai/sdk";
import type { AppSkillsResponse } from "@opencode-ai/sdk/v2";
import type { AgentTuning } from "../domains/agents.js";
import { ModelCapabilityFormat, NativeAction, PermissionEffect } from "../enums.js";
import { unsupported } from "./errors.js";
import { LegacyMethod, LegacyPath, LegacyQuery } from "./http.js";

/**
 * The location OmO gives a skill it loads from inline content alone. A host skill without a file,
 * such as OpenCode's own `skill://opencode/SKILL.md`, needs it: OmO resolves any other location
 * against the working directory and fails to read it.
 */
const inlineSkillLocation = "<built-in>";

export function legacySkill(skill: SkillInfo): Required<AppSkillsResponse[number]> {
  return {
    name: skill.name,
    description: skill.description ?? "",
    location: isAbsolute(skill.path) ? skill.path : inlineSkillLocation,
    content: skill.content,
  };
}

export function currentProject(context: Plugin.Context): Project {
  return {
    id: context.location.project.id,
    worktree: context.location.project.directory,
    time: { created: 0 },
  };
}

/** What the bridge knows of plugin setup when a discovery request arrives. */
export type DiscoverySetup = {
  /** Whether setup has finished, so the inventory is complete. */
  readonly started: boolean;
  /** The request options of OmO's agent definitions, by agent name. */
  readonly agentTuning: AgentTuning;
};

const beforeSetup: DiscoverySetup = { started: false, agentTuning: new Map() };

function legacyAgent(
  agent: AgentInfo,
  tuning: AgentTuning,
): Agent & { hidden: boolean; variant?: string } {
  const effect = (name: string) =>
    agent.permissions.findLast((rule) => rule.action === name && rule.resource === "*")?.effect ??
    PermissionEffect.Ask;
  // OpenCode v1 listed an agent's temperature and top_p apart and its other settings as options.
  const { temperature, topP, ...options } = tuning.get(agent.id) ?? {};
  return {
    name: agent.id,
    mode: agent.mode,
    builtIn: false,
    hidden: agent.hidden,
    permission: {
      edit: effect(NativeAction.Edit),
      bash: Object.fromEntries(
        agent.permissions
          .filter((rule) => rule.action === NativeAction.Shell)
          .map((rule) => [rule.resource, rule.effect]),
      ),
    },
    tools: Object.fromEntries(
      agent.permissions
        .filter((rule) => rule.resource === "*")
        .map((rule) => [rule.action, rule.effect !== PermissionEffect.Deny]),
    ),
    options: { ...agent.request.settings, ...agent.request.body, ...options },
    ...(typeof temperature === "number" ? { temperature } : {}),
    ...(typeof topP === "number" ? { topP } : {}),
    ...(agent.description === undefined ? {} : { description: agent.description }),
    ...(agent.system === undefined ? {} : { prompt: agent.system }),
    ...(agent.steps === undefined ? {} : { maxSteps: agent.steps }),
    ...(agent.model === undefined
      ? {}
      : {
          model: { providerID: agent.model.providerID, modelID: agent.model.id },
          ...(agent.model.variant === undefined ? {} : { variant: agent.model.variant }),
        }),
  };
}

function releaseDate(model: ModelInfo): string {
  const date = new Date(model.time.released);
  if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  console.warn("omsago: Model has an invalid release date", {
    providerID: model.providerID,
    modelID: model.id,
    released: model.time.released,
  });
  return "";
}

function providerModel(model: ModelInfo) {
  const cost = model.cost.find((tier) => tier.tier === undefined);
  return {
    id: model.id,
    name: model.name,
    release_date: releaseDate(model),
    attachment: model.capabilities.input.some((input) => input !== ModelCapabilityFormat.Text),
    reasoning: model.variants.length > 0,
    temperature: model.capabilities.temperature === true,
    tool_call: model.capabilities.tools,
    limit: model.limit,
    status: model.status,
    options: { ...model.settings, ...model.body },
    headers: model.headers ?? {},
    variants: Object.fromEntries(
      model.variants.map((variant) => [variant.id, { ...variant.settings, ...variant.body }]),
    ),
    ...(cost === undefined
      ? {}
      : {
          cost: {
            input: cost.input,
            output: cost.output,
            cache_read: cost.cache.read,
            cache_write: cost.cache.write,
          },
        }),
  };
}

export async function discoveryRoute(
  context: Plugin.Context,
  request: Request,
  setup: DiscoverySetup = beforeSetup,
): Promise<Response> {
  const url = new URL(request.url);
  const location = {
    directory: url.searchParams.get(LegacyQuery.Directory) ?? context.location.directory,
  };
  const options = { signal: request.signal };
  if (request.method !== LegacyMethod.Get) return unsupported(`${request.method} ${url.pathname}`);
  switch (url.pathname) {
    case LegacyPath.CurrentProject:
      return Response.json(currentProject(context));
    case LegacyPath.Agent:
      return Response.json(
        (await context.agent.list({ location }, options)).data.map((agent) =>
          legacyAgent(agent, setup.agentTuning),
        ),
      );
    case LegacyPath.Skill:
      return Response.json((await context.skill.list({ location }, options)).data.map(legacySkill));
    case LegacyPath.Config: {
      const selected = (await context.model.default({ location }, options)).data;
      const agents = (await context.agent.list({ location }, options)).data;
      const config: Config = {
        agent: Object.fromEntries(
          agents.map((agent) => [
            agent.id,
            {
              ...(agent.system === undefined ? {} : { prompt: agent.system }),
              mode: agent.mode,
              ...(agent.model === undefined
                ? {}
                : { model: `${agent.model.providerID}/${agent.model.id}` }),
              ...(agent.description === undefined ? {} : { description: agent.description }),
            },
          ]),
        ),
        ...(selected === null ? {} : { model: `${selected.providerID}/${selected.id}` }),
      };
      // Setup's config hook must not consume a partial inventory. The public list is local
      // to this plugin context even when a legacy caller requests a different directory.
      if (!setup.started || location.directory !== context.location.directory)
        return Response.json(config);
      const skills = (await context.skill.list({ location }, options)).data;
      const candidates = new Set(
        skills
          .map(({ path }) => path)
          .filter((path) => isAbsolute(path) && extname(path).toLowerCase() === ".md"),
      );
      // OmO accepts individual Markdown files, but treats a directory (even foo.md) as a scan root.
      const paths = (
        await Promise.all(
          Array.from(candidates, async (path) =>
            (await stat(path).catch(() => undefined))?.isFile() === true ? [path] : [],
          ),
        )
      ).flat();
      return Response.json(paths.length === 0 ? config : { ...config, skills: { paths } });
    }
    case LegacyPath.Provider: {
      const providers = (await context.provider.list({ location }, options)).data;
      const models = (await context.model.list({ location }, options)).data;
      const selected = (await context.model.default({ location }, options)).data;
      const modelsByProvider = Map.groupBy(models, (model) => model.providerID);
      const connected: ProviderListResponse["connected"] = [];
      const defaults: [string, string][] = [];
      const all = providers.map((provider) => {
        const providerModels = modelsByProvider.get(provider.id) ?? [];
        const fallback = providerModels.find((model) => model.enabled);
        if (provider.activation !== "disabled" && fallback !== undefined)
          connected.push(provider.id);
        const defaultID = selected?.providerID === provider.id ? selected.id : fallback?.id;
        if (defaultID !== undefined) defaults.push([provider.id, defaultID]);
        return {
          id: provider.id,
          name: provider.name,
          env: [],
          npm: provider.package,
          models: Object.fromEntries(
            providerModels.map((model) => [model.id, providerModel(model)]),
          ),
        };
      });
      const result: ProviderListResponse = {
        all,
        connected,
        default: Object.fromEntries(defaults),
      };
      return Response.json(result);
    }
    default:
      return unsupported(`${request.method} ${url.pathname}`);
  }
}
