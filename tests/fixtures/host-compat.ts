import assert from "node:assert/strict";
import { join } from "node:path";
import { cliInstall } from "./cli-host.js";
import { runScenario } from "./run-scenario.js";

const prefix = process.env["OMSAGO_HOST_PREFIX"];
assert.ok(
  prefix !== undefined && prefix !== "",
  "Set OMSAGO_HOST_PREFIX to the separate host install",
);
const installed = cliInstall();
assert.equal(
  installed.runtime,
  `opencode v${process.argv[2]}`,
  "candidate install differs from requested version",
);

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

for (const script of [
  "./domain-mentions-scenario.ts",
  "./packaged-plugin-scenario.ts",
  "./host-cancellation-scenario.ts",
]) {
  const child = await runScenario(script);
  assert.equal(child.exitCode, 0, child.stderr);
  const receipt = JSON.stringify(installed);
  assert.ok(
    child.stderr.split("\n").includes(receipt),
    `${script}: missing child receipt ${receipt}`,
  );
  console.error(script, receipt);
  console.log(child.stdout.trim());
}
