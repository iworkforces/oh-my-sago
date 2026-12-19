import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { copiedRecord } from "../../src/client/todo-source.js";
import { RecordType } from "../../src/enums.js";
import { todoStages } from "./client-plugin/model.js";
import { type CliHost, cliHost } from "./cli-host.js";

const directory = z.string().min(1).parse(process.argv[2]);
const plugins = [fileURLToPath(new URL("./client-plugin/", import.meta.url))];
const settings = { experimental: { todo: true } };
const fixture = z.object({
  data: z.object({ metadata: z.object({ "omsago.fixture": z.record(z.string(), z.string()) }) }),
});

async function command(host: CliHost, name: string, text: string) {
  const session = z
    .object({ data: z.object({ id: z.string() }) })
    .parse(await host.request("/api/session", { location: { directory } })).data;
  await host.request(`/api/session/${session.id}/command`, { name, text });
  return fixture.parse(await host.request(`/api/session/${session.id}`)).data.metadata[
    "omsago.fixture"
  ];
}

const written = await (async () => {
  await using host = await cliHost(directory, plugins, settings);
  return await command(host, "fixture-client-todos", "");
})();
const todoSession = z.string().parse(written["todoSession"]);
const restored = await (async () => {
  await using host = await cliHost(directory, plugins, settings);
  const read = (text: string) => command(host, "fixture-client-todo-read", text);
  const result = await read(`${todoSession} active`);
  const native = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
  const options = { signal: AbortSignal.timeout(60_000) };
  // This bridge only handles reads; it did not start an event or compaction observer.
  await native.session.prompt(
    { sessionID: todoSession, text: todoStages.bothFinished.prompt, resume: true },
    options,
  );
  await native.experimental.session.wait({ sessionID: todoSession }, options);

  // Observe only the fork. Stop before compaction, which must still run without a checkpoint.
  await command(host, "fixture-client-fork", "");
  const fork = await native.session.fork({ sessionID: todoSession }, options);
  await command(host, "fixture-client-fork", fork.id);
  // Until it is prompted, every record a fork holds was copied, and the bridge must tell it so.
  const copies = await native.session.context({ sessionID: fork.id }, options);
  assert.ok(copies.length > 0 && copies.every((record) => copiedRecord(fork, record.id)));
  await read(`${fork.id} empty`);
  await native.session.prompt(
    { sessionID: fork.id, text: todoStages.bothFinished.prompt, resume: true },
    options,
  );
  await native.experimental.session.wait({ sessionID: fork.id }, options);
  await read(fork.id);
  const own = (await native.session.context({ sessionID: fork.id }, options)).findLast(
    (record) => record.type === RecordType.User,
  );
  assert.ok(own);
  const revert = { sessionID: fork.id, messageID: own.id, files: false };
  await native.session.revert.stage(revert, options);
  await read(`${fork.id} empty`);
  await native.session.revert.clear({ sessionID: fork.id }, options);
  await read(fork.id);
  await native.session.revert.stage(revert, options);
  await native.session.revert.commit({ sessionID: fork.id }, options);
  await read(`${fork.id} empty`);

  await native.session.compact({ sessionID: todoSession }, options);
  await native.experimental.session.wait({ sessionID: todoSession }, options);
  await read(`${todoSession} unknown`);
  return result;
})();
{
  await using host = await cliHost(directory, plugins, { experimental: { todo: false } });
  await command(host, "fixture-client-todo-read", `${todoSession} empty`);
}
const precompute = [fileURLToPath(new URL("./todo-precompute-plugin/", import.meta.url))];
const precomputedID = await (async () => {
  await using host = await cliHost(directory, precompute, settings);
  const recorded = await command(host, "fixture-precomputed-todo", "");
  return z.string().parse(recorded["todoSession"]);
})();
{
  await using host = await cliHost(directory, precompute, settings);
  const id = z
    .object({ data: z.object({ id: z.string() }) })
    .parse(await host.request("/api/session", { location: { directory } })).data.id;
  await host.request(`/api/session/${id}/command`, {
    name: "fixture-precomputed-todo",
    text: precomputedID,
  });
  await command(host, "fixture-precomputed-todo", "with later write");
}
console.log(
  JSON.stringify({
    todos: written["todos"],
    todoFailure: written["todoFailure"],
    restart: restored["restart"],
  }),
);
