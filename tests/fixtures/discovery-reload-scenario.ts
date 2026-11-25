import assert from "node:assert/strict";
import { mkdir, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { cliHost } from "./cli-host.js";
import { skillReadProbe } from "./discovery-read-plugin/index.js";

const directory = z.string().min(1).parse(process.argv[2]);
const plugin = fileURLToPath(new URL("./discovery-read-plugin/", import.meta.url));
const bridgeRoot = join(await realpath(homedir()), ".opencode", "skills");
const nativeRoot = join(bridgeRoot, "nested");
const names = Array.from({ length: 8 }, (_, index) => `native-${index}`);
const nativePaths = names.map((name) => join(nativeRoot, name, "SKILL.md"));
const bridgePath = join(bridgeRoot, "bridge-only", "SKILL.md");
const aliasPath = join(bridgeRoot, "local-skill", "SKILL.md");

async function writeSkill(path: string, name: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, `---\nname: ${name}\nautoinvoke: false\n---\n${content}\n`);
}

for (const [index, name] of names.entries()) {
  await writeSkill(
    join(nativeRoot, name, "SKILL.md"),
    name === "native-3" ? "custom-display-name" : name,
    String(index).padEnd(8192),
  );
}
await writeSkill(aliasPath, "original-display-name", "original instructions");
await writeSkill(bridgePath, "bridge-only", "initial");
const overridePath = join(bridgeRoot, "native-1", "SKILL.md");
await writeSkill(overridePath, "same-id-alternate", "same id, different path");
const sameNamePath = join(bridgeRoot, "later-native-2", "SKILL.md");
await writeSkill(sameNamePath, "native-2", "same name, different path");
const homeOverride = join(bridgeRoot, "shared", "home-override", "SKILL.md");
await writeSkill(
  join(await realpath(homedir()), ".agents", "skills", "shared", "home-override", "SKILL.md"),
  "agents-home",
  "earlier home root",
);
await writeSkill(homeOverride, "opencode-home", "later home root");
const bundledIdOverride = join(bridgeRoot, "generate-image", "SKILL.md");
const bundledNameOverride = join(bridgeRoot, "video-override", "SKILL.md");
await writeSkill(bundledIdOverride, "home-image", "overrides bundled ID");
await writeSkill(bundledNameOverride, "generate-video", "overrides bundled name");

const nativeFixture = join(directory, "native-skill-paths.json");
await Bun.write(
  nativeFixture,
  JSON.stringify([
    ...names.map((id, index) => ({
      id,
      name: id === "native-3" ? "custom-display-name" : id,
      path: nativePaths[index],
    })),
    { id: "provider-shortcut", name: "local-skill", path: aliasPath },
  ]),
);
await using host = await cliHost(directory, [plugin]);
const skills = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      path: z.string(),
      content: z.string(),
      autoinvoke: z.boolean().optional(),
    }),
  ),
});
const receiptSchema = z.object({ reads: z.array(z.string()) });
const receiptPath = join(directory, "skill-read-receipt.json");
const initial = receiptSchema.parse(await Bun.file(receiptPath).json());
const before = skills.parse(await host.request("/api/skill")).data;
assert.deepEqual(
  before
    .filter(({ id }) => names.includes(id))
    .map(({ path }) => path)
    .sort(),
  nativePaths.toSorted(),
);
const extraReads = initial.reads.filter((path) => nativePaths.includes(path));
console.error(
  JSON.stringify({ exactNativePaths: nativePaths.length, bridgeBodyReads: extraReads.length }),
);
assert.ok(initial.reads.includes(bridgePath));
assert.ok(initial.reads.includes(overridePath));
assert.ok(initial.reads.includes(sameNamePath));
assert.deepEqual(
  before
    .filter(({ path }) => path === aliasPath)
    .map(({ id, name, content }) => ({ id, name, content })),
  [
    { id: "provider-shortcut", name: "local-skill", content: "original instructions" },
    { id: "local-skill", name: "original-display-name", content: "original instructions" },
  ],
);
assert.deepEqual(
  before.filter(({ name }) => name === "custom-display-name").map(({ id }) => id),
  ["native-3"],
);
assert.deepEqual(
  before
    .filter(({ name }) => name === "native-0")
    .map(({ id }) => id)
    .sort(),
  ["alias-0", "native-0"],
);
assert.equal(before.find(({ id }) => id === "bridge-only")?.path, bridgePath);
assert.equal(before.find(({ id }) => id === "native-1")?.name, "native-1");
assert.ok(before.every(({ id }) => id !== "later-native-2"));
assert.equal(before.find(({ id }) => id === "shared/home-override")?.path, homeOverride);
assert.equal(before.find(({ id }) => id === "generate-image")?.path, bundledIdOverride);
assert.deepEqual(
  before.filter(({ name }) => name === "generate-video").map(({ path }) => path),
  [bundledNameOverride],
);

const client = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
const replayedReads = await client
  .rpc(skillReadProbe)
  .replay({}, { signal: AbortSignal.timeout(10_000) });
const replay = skills.parse(await host.request("/api/skill")).data;
assert.deepEqual(
  replay.filter(({ name }) => name === "native-0").map(({ id }) => id),
  ["nested/native-0"],
);
const fallback = replay.find(({ id }) => id === "nested/native-0");
assert.equal(fallback?.autoinvoke, false);
assert.equal(fallback?.content, "0");
assert.equal(replay.find(({ id }) => id === "alias-0")?.name, "provider-0");
assert.equal(replay.find(({ id }) => id === "bridge-only")?.path, bridgePath);

await writeSkill(bridgePath, "bridge-reloaded", "updated");
await unlink(join(nativeRoot, "native-7", "SKILL.md"));
await Bun.write(nativeFixture, "[]");
await host.request("/api/location/reload", {});
await host.waitForPlugins([plugin]);
const after = skills.parse(await host.request("/api/skill")).data;
assert.equal(after.find(({ id }) => id === "bridge-only")?.name, "bridge-reloaded");
assert.equal(after.find(({ id }) => id === "native-1")?.path, overridePath);
assert.equal(after.find(({ id }) => id === "nested/native-1")?.name, "native-1");
assert.equal(after.find(({ id }) => id === "later-native-2")?.path, sameNamePath);
assert.ok(after.every(({ name }) => name !== "native-7"));
assert.ok(receiptSchema.parse(await Bun.file(receiptPath).json()).reads.includes(bridgePath));

assert.deepEqual(extraReads, []);
assert.deepEqual(replayedReads, [join(nativeRoot, "native-0", "SKILL.md")]);
console.log(
  JSON.stringify({
    exactNativePaths: nativePaths.length,
    bridgeBodyReads: extraReads.length,
    distinctSameFileAliases: "passed",
    skillReplay: "passed",
    locationReload: "passed",
  }),
);
