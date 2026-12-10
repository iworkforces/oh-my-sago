import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { PartKind, ToolStateStatus } from "../../src/enums.js";
import type { CliHost, CliLocation } from "./cli-host.js";

const session = z.object({ data: z.object({ id: z.string() }) });
const loaded = z.array(z.object({ directory: z.string() }));
const records = z.object({
  data: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            type: z.string(),
            name: z.string().optional(),
            state: z.object({ status: z.string(), content: z.json().optional() }).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

// A new session in the location asks OmO to list sessions. The listing is as the tool printed it.
async function listing(
  location: CliLocation,
  directory: string,
  agent: string,
): Promise<{ readonly id: string; readonly text: string }> {
  const { id } = session.parse(
    await location.request("/api/session", {
      location: { directory },
      agent,
      model: { providerID: "omsago-test", id: "scripted" },
    }),
  ).data;
  await location.request(`/api/session/${id}/prompt`, { text: "List the sessions." });
  await location.request(`/api/session/${id}/command`, { name: "fixture-wait", text: "" });
  const listed = records
    .parse(await location.request(`/api/session/${id}/context`))
    .data.flatMap((record) => record.content ?? [])
    .find((part) => part.type === PartKind.Tool && part.name === "session_list");
  assert.equal(listed?.state?.status, ToolStateStatus.Completed, JSON.stringify(listed));
  return { id, text: JSON.stringify(listed.state.content) };
}

/**
 * OmO keeps the client of the location whose session tools it set up last, so with a second
 * location the first one's `session_list` has to list through that client. Each location must still
 * list its own sessions, and not the other's, and the first must still do so once the host has
 * unloaded the second, as it does for a location that has been idle for long. `main` is a session
 * of the first location.
 */
export async function verifyLocations(
  host: CliHost,
  directory: string,
  sources: readonly string[],
  agent: string,
  main: string,
): Promise<Readonly<Record<"locations", "passed">>> {
  const second = join(directory, "second");
  await mkdir(join(second, ".omo"), { recursive: true });
  await Bun.write(
    join(second, ".omo", "omo.json"),
    await Bun.file(join(directory, ".omo", "omo.json")).text(),
  );
  const other = host.at(second);
  await other.waitForPlugins(sources);
  const there = await listing(other, second, agent);
  const here = await listing(host, directory, agent);
  assert.ok(there.text.includes(there.id), there.text);
  assert.ok(!there.text.includes(main), there.text);
  assert.ok(here.text.includes(here.id), here.text);
  assert.ok(here.text.includes(main), here.text);
  assert.ok(!here.text.includes(there.id), here.text);
  const unloaded = await other.locationFetch(new URL("/api/debug/location", host.url), {
    method: "DELETE",
  });
  assert.ok(unloaded.ok, `${unloaded.status} ${await unloaded.text()}`);
  const open = loaded.parse(await host.request("/api/debug/location"));
  assert.ok(!open.some((entry) => entry.directory === second), JSON.stringify(open));
  const after = await listing(host, directory, agent);
  assert.ok(after.text.includes(after.id), after.text);
  assert.ok(after.text.includes(here.id), after.text);
  assert.ok(after.text.includes(main), after.text);
  assert.ok(!after.text.includes(there.id), after.text);
  return { locations: "passed" } as const;
}
