import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { NativeAgentName, OmoAgentName, RecordType } from "../../src/enums.js";
import type { CliLocation } from "./cli-host.js";
import { testModel } from "./scripted-provider.js";

/** The file in a location that lists the commands the fixture plugin registers before OmO sets up. */
export const nativeOwnersFile = "native-owners.json";

const created = z.object({ data: z.object({ id: z.string() }) });
const records = z.object({
  data: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const listed = z.object({
  data: z.array(z.object({ name: z.string(), description: z.string().optional() })),
});

export async function markdown(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, text);
}

/** OmO's project config for a scenario: no telemetry or fallback, no MCP server that needs a network. */
export async function writeOmoConfig(directory: string): Promise<void> {
  await markdown(
    join(directory, ".omo", "omo.json"),
    JSON.stringify({
      "[opencode]": {
        telemetry: false,
        model_fallback: false,
        disabled_mcps: ["websearch", "context7", "grep_app"],
        disabled_skills: ["security-research", "security-review"],
        agents: { [OmoAgentName.Sisyphus]: { model: "omsago-test/scripted" } },
      },
    }),
  );
}

type Run = { readonly name: string; readonly text: string; readonly times?: number };

/** Runs a command `times` times in one new session and returns the user texts it stored. */
async function runCommand(
  host: CliLocation,
  directory: string,
  { name, text, times = 1 }: Run,
): Promise<{ readonly id: string; readonly texts: string[] }> {
  const { id } = created.parse(
    await host.request("/api/session", {
      location: { directory },
      agent: NativeAgentName.Build,
      model: testModel,
    }),
  ).data;
  for (let run = 0; run < times; run++)
    await host.request(`/api/session/${id}/command`, { name, text });
  await host.request(`/api/session/${id}/command`, { name: "discovery-wait", text: "" });
  const stored = records.parse(await host.request(`/api/session/${id}/context`)).data;
  return {
    id,
    texts: stored.flatMap((record) =>
      record.type === RecordType.User && record.text !== undefined ? [record.text] : [],
    ),
  };
}

export type CommandReading = {
  readonly description: string | undefined;
  readonly texts: readonly string[];
};

/** What the host lists as a command's description, and the user text one run of it stores. */
export async function readCommand(
  host: CliLocation,
  directory: string,
  { name, text }: Run,
): Promise<CommandReading> {
  const command = listed
    .parse(await host.request("/api/command"))
    .data.find((entry) => entry.name === name);
  assert.ok(command !== undefined, `${name} is not listed`);
  const { texts } = await runCommand(host, directory, { name, text });
  return { description: command.description, texts };
}

/** The user texts of every request the scripted provider has answered, as the model received them. */
async function providerRequests(
  host: CliLocation,
  directory: string,
  session: string,
): Promise<string[][]> {
  await host.request(`/api/session/${session}/command`, { name: "discovery-requests", text: "" });
  return z
    .array(z.array(z.string()))
    .parse(await Bun.file(join(directory, "discovery-requests.json")).json());
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** OmO's `git` command tells the model to read the tracking branch with a literal `@{upstream}`. */
export async function checkUpstreamLiteral(host: CliLocation, directory: string): Promise<void> {
  const { texts } = await runCommand(host, directory, { name: "git", text: "check upstream" });
  assert.ok(
    texts[0]?.includes("git rev-parse --abbrev-ref @{upstream}") === true,
    `the git command's user text lacks the upstream literal: ${texts[0]?.slice(0, 300)}`,
  );
}

/** A command OmO expands must reach the model once per turn, also when it is run twice in a row. */
export async function checkSingleExpansion(host: CliLocation, directory: string): Promise<void> {
  const { id, texts } = await runCommand(host, directory, {
    name: "legacy-only",
    text: "ARG1",
    times: 2,
  });
  assert.equal(texts.length, 2, JSON.stringify(texts));
  for (const text of texts) {
    assert.equal(occurrences(text, "<auto-slash-command>"), 1, text);
    assert.equal(occurrences(text, "LEGACY_ONLY ARG1"), 1, text);
    assert.ok(!text.includes("$ARGUMENTS"), text);
  }
  assert.equal(texts[1], texts[0], "each run expands to the same prompt");
  const model = (await providerRequests(host, directory, id)).filter((request) =>
    request.some((text) => text.includes("LEGACY_ONLY")),
  );
  assert.deepEqual(model.at(-1), texts, "the model receives the stored prompts");
}
