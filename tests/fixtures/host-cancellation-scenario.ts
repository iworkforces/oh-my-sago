import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cliHost } from "./cli-host.js";

const directory = z.string().min(1).parse(process.argv[2]);
const plugin = fileURLToPath(new URL("./host-cancellation-plugin/", import.meta.url));
await using host = await cliHost(directory, [plugin]);
const { data } = z
  .object({ data: z.object({ id: z.string() }) })
  .parse(await host.request("/api/session", { location: { directory } }));
await host.request(`/api/session/${data.id}/command`, {
  name: "fixture-host-cancellation",
  text: "",
});
console.log(
  JSON.stringify({ runtime: host.runtime, beforeAbort: "passed", duringAbort: "passed" }),
);
