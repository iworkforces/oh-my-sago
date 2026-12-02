import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { cliHost } from "./cli-host.js";
import { testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const config = join(directory, ".omo");
const formatterScript = join(directory, "formatter.mjs");
const permissions = join(directory, "edit-permissions.jsonl");
const plugins = ["./formatter-provider-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
const agent = "formatter-fixture";
const permissionReceipt = z.object({ resources: z.array(z.string()), effect: z.string() });

await mkdir(config);
await Bun.write(
  formatterScript,
  [
    "import { appendFileSync } from 'node:fs';",
    "const [file, stamp] = process.argv.slice(2);",
    "appendFileSync(file + '.runs', stamp + '\\n');",
    "appendFileSync(file, stamp + '\\n');",
  ].join("\n"),
);

async function run(hashlineEdit: boolean) {
  await Bun.write(
    join(config, "omo.json"),
    JSON.stringify({
      "[opencode]": {
        hashline_edit: hashlineEdit,
        telemetry: false,
        model_fallback: false,
        disabled_mcps: ["websearch", "context7", "grep_app"],
      },
    }),
  );
  const formatters = Object.fromEntries(
    ["formatted", "fallback"].map((stamp) => [
      stamp,
      { command: [process.execPath, formatterScript, "$FILE", stamp], extensions: [".omsfmt"] },
    ]),
  );
  await using host = await cliHost(
    directory,
    plugins,
    {
      agent: { [agent]: { mode: "primary" } },
      default_agent: agent,
      formatter: formatters,
      permission: { edit: "allow" },
    },
    { notices: "formatter" },
  );
  const client = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });

  async function edit(mode: "edit" | "noop") {
    const filename = mode + ".omsfmt";
    const path = join(directory, filename);
    const marker = path + ".runs";
    await Bun.write(path, "before\n");
    await Bun.write(marker, "");
    await Bun.write(permissions, "");
    const session = await client.session.create({
      location: { directory },
      agent,
      model: testModel,
    });
    const input = { sessionID: session.id };
    const options = { signal: AbortSignal.timeout(20_000) };
    await client.session.prompt(
      { ...input, text: "formatter fixture " + JSON.stringify({ mode, path }) },
      options,
    );
    await client.experimental.session.wait(input, options);
    const records = await client.session.context(input, options);
    const tools = records.flatMap((record) =>
      record.type === "assistant" ? record.content.filter((part) => part.type === "tool") : [],
    );
    assert.equal(tools.length, 1, JSON.stringify(records));
    const tool = tools[0];
    assert.equal(tool?.name, "edit", JSON.stringify(records));
    const { state } = tool;
    assert.equal(state.status, mode === "noop" ? "error" : "completed", JSON.stringify(state));
    const checks = (await Bun.file(permissions).text()).trim().split("\n").filter(Boolean);
    assert.deepEqual(
      checks.map((line) => permissionReceipt.parse(JSON.parse(line))),
      mode === "edit" ? [{ resources: [filename], effect: "allow" }] : [],
    );
    return {
      tool: tool.name,
      status: state.status,
      file: await Bun.file(path).text(),
      runs: await Bun.file(marker).text(),
    };
  }

  if (hashlineEdit) return { optedIn: await edit("edit"), runtime: host.runtime };
  return { native: await edit("edit"), noop: await edit("noop"), runtime: host.runtime };
}

const native = await run(false);
const hashline = await run(true);
console.log(JSON.stringify({ ...native, ...hashline }));
