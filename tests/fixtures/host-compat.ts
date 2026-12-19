import assert from "node:assert/strict";
import { join } from "node:path";
import manifest from "../../package.json" with { type: "json" };
import { cliInstall } from "./cli-host.js";
import {
  compatIdentity,
  compatUnlisted,
  installedOmoVersion,
  requireExplainedNotices,
} from "./compat-notices.js";
import { runScenario } from "./run-scenario.js";

// Scenarios that load omsago's server entry report their retained notices. Each lists the notices
// its own design provokes. The mentions scenario sends malformed message bodies on purpose and
// asserts their 400s, which omsago reports as drift of a legacy request. The packaged scenario
// lists only `0.0.0-fixture` as qualified OmO.
const designed = new Map<string, readonly string[]>([
  ["./domain-mentions-scenario.ts", ["contract\nlegacy request"]],
  ["./packaged-plugin-scenario.ts", ["qualification"]],
]);

const installed = await compatIdentity(async () => {
  const prefix = process.env["OMSAGO_HOST_PREFIX"];
  assert.ok(
    prefix !== undefined && prefix !== "",
    "Set OMSAGO_HOST_PREFIX to the separate host install",
  );
  const candidate = cliInstall();
  assert.equal(
    candidate.runtime,
    `opencode v${process.argv[2]}`,
    "candidate install differs from requested version",
  );

  // OmO stays at the manifest's exact pin. The qualified list cannot say which of its versions the
  // sources resolve, so the resolved version is compared with the pin itself.
  const pinned = manifest.dependencies["oh-my-opencode"];
  const resolved = installedOmoVersion();
  assert.equal(resolved, pinned, `sources resolve OmO ${resolved}, not the pinned ${pinned}`);

  // A missing prefix below a valid install must fail in the isolated child, not find its ancestor.
  const missing = join(prefix, "missing-host");
  process.env["OMSAGO_HOST_PREFIX"] = missing;
  try {
    const child = await runScenario("./host-cancellation-scenario.ts");
    assert.notEqual(child.exitCode, 0, "missing child host silently fell back to another install");
    assert.ok(child.stderr.includes("ENOENT"), child.stderr);
    assert.ok(
      child.stderr.includes(join(missing, "node_modules", "@opencode", "cli-")),
      child.stderr,
    );
    console.error("Missing-prefix child rejected:", missing);
  } finally {
    process.env["OMSAGO_HOST_PREFIX"] = prefix;
  }
  return candidate;
});

const unlisted = compatUnlisted(installed.runtime);
for (const script of [
  "./domain-mentions-scenario.ts",
  "./packaged-plugin-scenario.ts",
  "./host-cancellation-scenario.ts",
  "./client-scenario.ts",
]) {
  const child = await runScenario(script);
  const expected = designed.get(script);
  if (expected !== undefined)
    requireExplainedNotices(script, child, { unlisted, designed: expected });
  assert.equal(child.exitCode, 0, child.stderr);
  const receipt = JSON.stringify(installed);
  assert.ok(
    child.stderr.split("\n").includes(receipt),
    `${script}: missing child receipt ${receipt}`,
  );
  console.error(script, receipt);
  console.log(child.stdout.trim());
}
