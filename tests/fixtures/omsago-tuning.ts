import assert from "node:assert/strict";
import { z } from "zod";
import { PartKind, RecordType } from "../../src/enums.js";
import type { CliHost } from "./cli-host.js";
import { effortModel, testModel } from "./scripted-provider.js";

export const tuningPrompt = "Return the agent's request settings.";
export const sisyphusTuning = {
  maxTokens: 12345,
  providerOptions: {
    fixtureAgentOption: true,
    thinking: { type: "enabled", budgetTokens: 2048 },
  },
} as const;

const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    }),
  ),
});
const providerReceipt = z.strictObject({
  maxOutputTokens: z.number(),
  option: z.json(),
  thinking: z.json(),
});

/** Observes the real OmO agent's settings after both the bridge and OmO's model checks. */
export async function verifyAgentTuning(host: CliHost, agent: string): Promise<"passed"> {
  const { maxTokens, providerOptions } = sisyphusTuning;
  for (const { model, thinking } of [
    { model: effortModel, thinking: providerOptions.thinking },
    { model: testModel, thinking: null },
  ]) {
    const { id } = z
      .object({ data: z.object({ id: z.string() }) })
      .parse(await host.request("/api/session", { agent, model })).data;
    await host.request(`/api/session/${id}/prompt`, { text: tuningPrompt });
    await host.request(`/api/session/${id}/command`, { name: "fixture-wait", text: "" });
    const replies = records
      .parse(await host.request(`/api/session/${id}/context`))
      .data.flatMap((record) =>
        record.type === RecordType.Assistant
          ? (record.content ?? []).flatMap((part) =>
              part.type === PartKind.Text && part.text !== undefined
                ? [providerReceipt.parse(JSON.parse(part.text))]
                : [],
            )
          : [],
      );
    assert.deepEqual(
      replies,
      [{ maxOutputTokens: maxTokens, option: providerOptions.fixtureAgentOption, thinking }],
      `Provider settings for ${agent} on ${model.id}`,
    );
  }
  return "passed";
}
