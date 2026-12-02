import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cliInstall } from "./cli-host.js";
import { compatIdentity, compatUnlisted, requireExplainedNotices } from "./compat-notices.js";
import { planningReceipt, queueReceipt } from "./omsago-receipts.js";
import { runScenario } from "./run-scenario.js";

const { host, omo, installed, source, entry } = await compatIdentity(() => {
  const [cliVersion, omoVersion] = z
    .tuple([z.string().min(1), z.string().min(1)])
    .parse(process.argv.slice(2));
  const prefix = z.string().min(1).parse(process.env["OMSAGO_HOST_PREFIX"]);
  assert.equal(realpathSync(prefix), prefix, "candidate prefix must be canonical");

  const modules = join(prefix, "node_modules");
  const manifest = z.object({ name: z.string(), version: z.string() });
  for (const [name, version] of [
    ["@opencode/cli", cliVersion],
    ["oh-my-openagent", omoVersion],
  ] as const) {
    const path = join(modules, name, "package.json");
    assert.equal(realpathSync(path), path, `${name} package escaped candidate prefix`);
    assert.deepEqual(manifest.parse(JSON.parse(readFileSync(path, "utf8"))), { name, version });
  }

  const cli = cliInstall();
  assert.equal(
    cli.runtime,
    `opencode v${cliVersion}`,
    "platform CLI version differs from requested",
  );
  assert.equal(realpathSync(cli.executable), cli.executable, "platform CLI escaped prefix");
  const sources = fileURLToPath(new URL("../../src/", import.meta.url));
  const resolved = realpathSync(Bun.resolveSync("oh-my-openagent", sources));
  assert.ok(
    resolved.startsWith(`${join(modules, "oh-my-openagent")}${sep}`),
    `source resolved another OmO: ${resolved}`,
  );
  return { host: cliVersion, omo: omoVersion, installed: cli, source: sources, entry: resolved };
});

const unlisted = compatUnlisted(installed.runtime);
const cliReceipt = JSON.stringify(installed);
const provenance = `joint package provenance ${JSON.stringify({ executable: installed.executable, source, entry })}`;
for (const [script, receipt] of [
  ["./omsago-queue-scenario.ts", queueReceipt],
  ["./omsago-planning-scenario.ts", planningReceipt],
] as const) {
  const child = await runScenario(script);
  requireExplainedNotices(script, child, { unlisted });
  assert.equal(child.exitCode, 0, `${script}\n${child.stderr}`);
  const lines = child.stderr.split("\n");
  assert.ok(
    lines.includes(cliReceipt),
    `${script}: missing CLI receipt ${cliReceipt}\n${child.stderr}`,
  );
  const loaded = new Set(lines.filter((line) => line.startsWith("joint package provenance ")));
  assert.deepEqual(
    loaded,
    new Set([provenance]),
    `${script}: wrong CLI plugin provenance\n${child.stderr}`,
  );
  const checks = receipt.parse(JSON.parse(child.stdout));
  console.log(JSON.stringify({ script, host, omo, ...installed, source, entry, checks }));
}
