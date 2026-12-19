import assert from "node:assert/strict";
import { chmod, mkdir, rm } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cliHost } from "./cli-host.js";

const directory = z.string().min(1).parse(process.argv[2]);
const root = dirname(directory);
const plugin = fileURLToPath(new URL("./omo-lookup-plugin/", import.meta.url));
const receipt = join(directory, "omo-lookup.json");
const resolved = z.object({
  version: z.string().nullable(),
  binPath: z.string().nullable(),
  which: z.string().nullable(),
});

// Another OpenCode install that reports `version` both ways OmO can read one: from the package
// beside its binary and from `opencode --version`.
async function install(name: string, version: string): Promise<string> {
  const prefix = join(root, name);
  const executable = join(prefix, "bin", "opencode");
  await mkdir(dirname(executable), { recursive: true });
  await Bun.write(
    join(prefix, "package.json"),
    JSON.stringify({ name: `${name}-opencode`, version }),
  );
  await Bun.write(executable, `#!/bin/sh\necho "opencode v${version}"\n`);
  await chmod(executable, 0o755);
  return executable;
}

// Another release first on PATH, as one installed on this machine would be. The first host also
// inherits an OPENCODE_BIN_PATH that names a third.
const onPath = await install("on-path", "1.0.0");
const inherited = await install("inherited", "1.1.0");
const shadowed = `${dirname(onPath)}${delimiter}${z.string().min(1).parse(process.env["PATH"])}`;
const runtimes: string[] = [];
for (const named of [inherited, undefined]) {
  process.env["PATH"] = shadowed;
  if (named === undefined) delete process.env["OPENCODE_BIN_PATH"];
  else process.env["OPENCODE_BIN_PATH"] = named;
  await rm(receipt, { force: true });
  await using host = await cliHost(directory, [plugin]);
  const lookup = resolved.parse(await Bun.file(receipt).json());
  assert.equal(`opencode v${lookup.version}`, host.runtime, JSON.stringify({ named, lookup }));
  assert.equal(lookup.binPath, host.executable);
  assert.equal(lookup.which, onPath);
  // Only the child's environment names the CLI under test; the parent keeps its own.
  assert.equal(process.env["PATH"], shadowed);
  assert.equal(process.env["OPENCODE_BIN_PATH"], named);
  runtimes.push(host.runtime);
}
console.log(JSON.stringify({ runtimes }));
