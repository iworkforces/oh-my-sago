import type { Plugin } from "@opencode/plugin";
import type { AgentInfo, ModelInfo } from "@opencode/client";
import type { Agent, Config, Project, ProviderListResponse } from "@opencode-ai/sdk";
import { ModelCapabilityFormat, NativeAction, PermissionEffect } from "../enums.js";
import { unsupported } from "./errors.js";
import { LegacyMethod, LegacyPath, LegacyQuery } from "./http.js";

export function currentProject(context: Plugin.Context): Project {
  return {
    id: context.location.project.id,
    worktree: context.location.project.directory,
    time: { created: 0 },
  };
}

function legacyAgent(agent: AgentInfo): Agent & { hidden: boolean; variant?: string } {
  const effect = (name: string) =>
    agent.permissions.findLast((rule) => rule.action === name && rule.resource === "*")?.effect ??
    PermissionEffect.Ask;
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
    options: { ...agent.request.settings, ...agent.request.body },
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

export async function discoveryRoute(context: Plugin.Context, request: Request): Promise<Response> {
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
      return Response.json((await context.agent.list({ location }, options)).data.map(legacyAgent));
    case LegacyPath.Skill:
      return Response.json(
        (await context.skill.list({ location }, options)).data.map((skill) => ({
          name: skill.name,
          description: skill.description ?? "",
          location: skill.path,
          content: skill.content,
        })),
      );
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
      return Response.json(config);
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
