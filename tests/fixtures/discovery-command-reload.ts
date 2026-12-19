import assert from "node:assert/strict";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliHost, type CliHost } from "./cli-host.js";
import { markdown, nativeOwnersFile, readCommand, writeOmoConfig } from "./discovery-commands.js";

const plugin = fileURLToPath(new URL("./discovery-plugin/", import.meta.url));
const owner = { description: "NATIVE owner", texts: ["NATIVE_OWNER go"] };

async function reload(host: CliHost): Promise<void> {
  await host.request("/api/location/reload", {});
  await host.waitForPlugins([plugin]);
}

async function expectControl(host: CliHost, directory: string): Promise<void> {
  const { texts } = await readCommand(host, directory, { name: "bridged-only", text: "go" });
  assert.ok(texts[0]?.includes("BRIDGED_ONLY go") === true, JSON.stringify(texts));
}

async function expectOwner(host: CliHost, directory: string): Promise<void> {
  assert.deepEqual(
    await readCommand(host, directory, { name: "shared", text: "go" }),
    owner,
    "the bridged command replaced the one another plugin registered",
  );
  await expectControl(host, directory);
}

async function expectBridge(host: CliHost, directory: string): Promise<void> {
  const shared = await readCommand(host, directory, { name: "shared", text: "go" });
  assert.ok(
    shared.texts.some((text) => text.includes("BRIDGE_BODY go")),
    JSON.stringify(shared),
  );
  assert.notEqual(shared.description, owner.description);
  await expectControl(host, directory);
}

/**
 * Another plugin registers `shared` and the project defines it for OmO too. The registered command
 * keeps the name while it exists, and the bridged one gets it once a reload has dropped it.
 */
export async function checkCommandOwnership(root: string): Promise<void> {
  const directory = join(root, "command-owners");
  const owners = join(directory, nativeOwnersFile);
  await writeOmoConfig(directory);
  await markdown(join(directory, ".claude", "commands", "shared.md"), "BRIDGE_BODY $ARGUMENTS");
  await markdown(
    join(directory, ".claude", "commands", "bridged-only.md"),
    "BRIDGED_ONLY $ARGUMENTS",
  );
  await Bun.write(owners, JSON.stringify(["shared"]));
  await using host = await cliHost(directory, [plugin]);
  await expectOwner(host, directory);
  await unlink(owners);
  await reload(host);
  await expectBridge(host, directory);
  await Bun.write(owners, JSON.stringify(["shared"]));
  await reload(host);
  await expectOwner(host, directory);
}
