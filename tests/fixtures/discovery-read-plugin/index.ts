import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { basename, join } from "node:path";
import { Plugin, Rpc, Skill } from "@opencode/plugin";
import { z } from "zod";
import { registerUserDiscovery } from "../../../src/user-discovery.js";

function skillBodyReads(calls: readonly (readonly unknown[])[]): string[] {
  return calls.flatMap(([path]) =>
    typeof path === "string" && basename(path) === "SKILL.md" ? [path] : [],
  );
}

export const skillReadProbe = Rpc.define({
  id: "discovery.skill-read-probe",
  methods: {
    replay: { input: z.object({}), output: z.array(z.string()) },
  },
  events: {},
});

export default Plugin.define({
  id: "discovery-skill-read-probe",
  async setup(context) {
    await using scope = new AsyncDisposableStack();
    const fixture = join(context.location.directory, "native-skill-paths.json");
    const files = z
      .array(z.object({ id: z.string(), name: z.string(), path: z.string() }))
      .parse(await Bun.file(fixture).json());
    const native = await Promise.all(
      files.map(async ({ id, name, path }) => {
        const text = await fsPromises.readFile(path, "utf8");
        return Skill.Info.make({
          id: Skill.ID.make(id),
          name: Skill.Name.make(name),
          path: Skill.Info.fields.path.make(path),
          content: text.split("---").at(-1)?.trim() ?? "",
        });
      }),
    );
    const first = native.find(({ id }) => id === "native-0");
    const aliasId = Skill.ID.make("alias-0");
    let removeNative = false;
    scope.defer(
      (
        await context.skill.transform((editor) => {
          for (const skill of native) {
            if (!removeNative || skill.id !== "native-0") editor.add(skill);
          }
          if (first !== undefined)
            editor.add({
              ...first,
              id: aliasId,
              name: removeNative ? Skill.Name.make("provider-0") : first.name,
            });
        })
      ).dispose,
    );
    const asyncReads = spyOn(fsPromises, "readFile");
    const syncReads = spyOn(fs, "readFileSync");
    try {
      const discovery = await registerUserDiscovery(context);
      scope.defer(discovery.dispose);
      await Bun.write(
        join(context.location.directory, "skill-read-receipt.json"),
        JSON.stringify({
          reads: skillBodyReads([...asyncReads.mock.calls, ...syncReads.mock.calls]),
        }),
      );
    } finally {
      asyncReads.mockRestore();
      syncReads.mockRestore();
    }
    scope.defer(
      (
        await context.rpc.register(skillReadProbe, {
          async replay() {
            removeNative = true;
            const reads = spyOn(fs, "readFileSync");
            try {
              await context.skill.reload();
              return skillBodyReads(reads.mock.calls);
            } finally {
              reads.mockRestore();
            }
          },
        })
      ).dispose,
    );
    const owned = scope.move();
    return () => owned.disposeAsync();
  },
});
