import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import manifest from "../../package.json" with { type: "json" };
import { noHooksNotice } from "../../src/toast.js";
import { cliInstall } from "./cli-host.js";
import { compatIdentity, compatUnlisted, requireExplainedNotices } from "./compat-notices.js";
import { duplicateHostName, mainReceipt } from "./omsago-receipts.js";
import { runScenario } from "./run-scenario.js";

const installed = await compatIdentity(() => {
  const requested = z.string().min(1).parse(process.argv[2]);
  const candidate = realpathSync(z.string().min(1).parse(process.argv[3]));
  const { name, version } = z
    .object({ name: z.literal("oh-my-opencode"), version: z.string() })
    .parse(JSON.parse(readFileSync(join(candidate, "package.json"), "utf8")));
  assert.equal(version, requested, "installed OmO differs from requested version");

  // The real CLI plugin wrapper imports src/index.ts from this same isolated checkout.
  const source = fileURLToPath(new URL("../../src/", import.meta.url));
  const entry = realpathSync(Bun.resolveSync(name, source));
  assert.ok(entry.startsWith(`${candidate}${sep}`), `server source resolved another OmO: ${entry}`);
  console.log(JSON.stringify({ name, requested, version, entry, source }));

  const cli = cliInstall();
  assert.equal(cli.runtime, `opencode v${manifest.devDependencies["@opencode/cli"]}`);
  return cli;
});

const script = "./omsago-scenario.ts";
const child = await runScenario(script);
// Only the host that starts with two legacy OmO entries retains OmO's startup error, on purpose.
requireExplainedNotices(script, child, {
  unlisted: compatUnlisted(installed.runtime),
  designedOn: { [duplicateHostName]: [noHooksNotice] },
});
assert.equal(child.exitCode, 0, child.stderr);
const receipt = JSON.stringify(installed);
assert.ok(child.stderr.split("\n").includes(receipt), `missing child host receipt: ${receipt}`);
// Only the delegation pair gates a candidate OmO; other receipt fields stay unchecked here.
mainReceipt.pick({ delegation: true, background: true }).strip().parse(JSON.parse(child.stdout));
console.log(receipt);
console.log(child.stdout.trim());
