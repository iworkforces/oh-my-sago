import assert from "node:assert/strict";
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
const { data: session } = z
  .object({ data: z.object({ metadata: z.record(z.string(), z.json()) }) })
  .parse(await host.request(`/api/session/${data.id}`));
const outcome = z
  .object({
    caller: z.object({
      before: z.literal("rejected-without-native-call"),
      during: z.literal("rejected-while-native-held"),
    }),
    bridge: z.object({
      afterPrerequisite: z.literal("no-permission-write-or-prompt"),
      afterPermissionWrite: z.literal("permission-persisted-without-prompt"),
    }),
    native: z.object({
      before: z.enum(["completed-despite-pre-abort", "rejected-with-abort"]),
      during: z.enum(["completed-after-release", "interrupted-before-release"]),
      callback: z.literal("released-and-drained"),
    }),
  })
  .parse(session.metadata["omsago.fixture.cancellation"]);
const pinned = host.runtime === "opencode v2.4.1";
const qualification = pinned ? "pinned-signal-ignored" : "native-interruption-required";
assert.deepEqual(
  { before: outcome.native.before, during: outcome.native.during },
  pinned
    ? { before: "completed-despite-pre-abort", during: "completed-after-release" }
    : { before: "rejected-with-abort", during: "interrupted-before-release" },
  JSON.stringify({ runtime: host.runtime, qualification, ...outcome }),
);
console.log(JSON.stringify({ runtime: host.runtime, qualification, ...outcome }));
