import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cliHost } from "./cli-host.js";
import { testFiles } from "./mention-cases.js";
import { commandCases } from "./mention-command-cases.js";
import { testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const plugin = fileURLToPath(new URL("./domain-mention-plugin/", import.meta.url));
const paths = testFiles(directory);
await Promise.all(paths.map((file) => Bun.write(file.path, file.contents)));
await using host = await cliHost(directory, [plugin]);
const created = z.object({ data: z.object({ id: z.string() }) });
const session = async () =>
  created.parse(await host.request("/api/session", { location: { directory }, model: testModel }))
    .data.id;

await host.request(`/api/session/${await session()}/command`, {
  name: "fixture-mention-sdk",
  text: "",
});

for (const scenario of commandCases(directory)) {
  const id = await session();
  const { text, files, agents } = scenario.input;
  await host.request(`/api/session/${id}/command`, {
    name: scenario.name,
    text,
    files: [...files],
    agents: [...agents],
  });
  await host.request(`/api/session/${id}/command`, {
    name: "fixture-mention-check",
    text: scenario.name,
  });
}

console.log(JSON.stringify({ runtime: host.runtime, sdk: "passed", commands: "passed" }));
