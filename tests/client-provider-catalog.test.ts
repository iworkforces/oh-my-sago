import { expect, test } from "bun:test";
import type { ModelInfo, ProviderInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { discoveryRoute } from "../src/client/discovery.js";

const catalog = z.object({
  all: z.array(
    z.object({ id: z.string(), models: z.record(z.string(), z.object({ name: z.string() })) }),
  ),
  connected: z.array(z.string()),
  default: z.record(z.string(), z.string()),
});

const modelFields = {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 0 },
  cost: [],
  status: "active",
  limit: { context: 4096, output: 1024 },
} satisfies Partial<ModelInfo>;

function unused(): never {
  throw new Error("The provider route used an unrelated context capability");
}

test.each([100, 200])(
  "/provider groups models and selects defaults with linear reads (%i providers)",
  async (providerCount) => {
    const providers = Array.from({ length: providerCount }, (_, index): ProviderInfo => ({
      id: `provider-${index}`,
      name: `Provider ${index}`,
      activation: index === 0 ? "disabled" : "enabled",
      package: "fixture",
    })).reverse();
    let providerIDReads = 0;
    const models = Array.from({ length: providerCount * 10 }, (_, index): ModelInfo => {
      const providerIndex = index % providerCount;
      const providerID = providerIndex === 1 ? "unlisted" : `provider-${providerIndex}`;
      const modelIndex = Math.floor(index / providerCount);
      const replacement = modelIndex === 9;
      const id = `model-${replacement ? 0 : modelIndex}`;
      return {
        ...modelFields,
        id,
        modelID: id,
        get providerID() {
          providerIDReads += 1;
          return providerID;
        },
        name: `${providerID}/${replacement ? "replacement" : modelIndex}`,
        enabled: providerIndex !== 2 && modelIndex < 2,
      };
    });
    const selected: ModelInfo = {
      ...modelFields,
      id: "selected",
      modelID: "selected",
      providerID: "provider-3",
      name: "Unlisted selected model",
      enabled: true,
    };
    const location = { directory: "/fixture" };
    const context: Plugin.Context = {
      model: {
        list: () => Promise.resolve({ location, data: models }),
        default: () => Promise.resolve({ location, data: selected }),
        reload: unused,
        transform: unused,
      },
      provider: {
        list: () => Promise.resolve({ location, data: providers }),
        get: unused,
        reload: unused,
        transform: unused,
      },
      get agent() {
        return unused();
      },
      get aisdk() {
        return unused();
      },
      get app() {
        return unused();
      },
      get command() {
        return unused();
      },
      get credential() {
        return unused();
      },
      get event() {
        return unused();
      },
      get experimental() {
        return unused();
      },
      get generate() {
        return unused();
      },
      get integration() {
        return unused();
      },
      get location() {
        return unused();
      },
      get mcp() {
        return unused();
      },
      get options() {
        return unused();
      },
      get permission() {
        return unused();
      },
      get plugin() {
        return unused();
      },
      get reference() {
        return unused();
      },
      get rpc() {
        return unused();
      },
      get session() {
        return unused();
      },
      get shell() {
        return unused();
      },
      get skill() {
        return unused();
      },
      get storage() {
        return unused();
      },
      get tool() {
        return unused();
      },
      get vcs() {
        return unused();
      },
      get websearch() {
        return unused();
      },
      get worktree() {
        return unused();
      },
    };

    const response = await discoveryRoute(
      context,
      new Request("http://omsago.invalid/provider?directory=/fixture"),
    );

    expect(response.status).toBe(200);
    const result = catalog.parse(await response.json());
    const providerIDs = providers.map(({ id }) => id);
    expect(
      result.all.map(({ id, models: grouped }) => ({
        id,
        entries: Object.entries(grouped).map(([modelID, { name }]) => ({ modelID, name })),
      })),
    ).toEqual(
      providerIDs.map((id) => ({
        id,
        entries:
          id === "provider-1"
            ? []
            : [
                { modelID: "model-0", name: `${id}/replacement` },
                ...Array.from({ length: 8 }, (_, index) => ({
                  modelID: `model-${index + 1}`,
                  name: `${id}/${index + 1}`,
                })),
              ],
      })),
    );
    expect(result.connected).toEqual(providerIDs.slice(0, -3));
    expect(Object.entries(result.default)).toEqual([
      ...providerIDs
        .slice(0, -3)
        .map((id): [string, string] => [id, id === "provider-3" ? "selected" : "model-0"]),
      ["provider-0", "model-0"],
    ]);
    expect(providerIDReads, "model providerID reads").toBeLessThanOrEqual(models.length * 3);
  },
);
