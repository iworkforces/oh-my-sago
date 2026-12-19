import assert from "node:assert/strict";
import { copyFile, mkdir, realpath, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { ToastVariant } from "../../src/enums.js";
import type { qualifiedVersions } from "../../src/qualification.js";
import { subagentsRpc } from "../../src/subagents.js";
import {
  type CompatibilityStatus,
  compatibilityInspection,
  compatibilityStatus,
  inspectionProtocol,
  noticeTitles,
  statusProtocol,
  toastRpc,
} from "../../src/toast.js";
import { cliHost } from "./cli-host.js";
import { testModel } from "./scripted-provider.js";

function run(command: readonly string[], cwd: string): void {
  const result = Bun.spawnSync([...command], {
    cwd,
    timeout: 30_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(
    result.exitCode,
    0,
    `${command.join(" ")}\n${result.stdout.toString()}\n${result.stderr.toString()}`,
  );
}

const repository = fileURLToPath(new URL("../../", import.meta.url));
const workspace = z.string().min(1).parse(process.argv[2]);
const root = dirname(workspace);
const modules = join(root, "install", "node_modules");
const consumerPlugin = process.argv[3];
const plugin = consumerPlugin ?? join(modules, "omsago");
// The network canary passes its real npm install; ordinary tests stage the tarball offline.
if (consumerPlugin === undefined) {
  const stage = join(root, "pack");
  await mkdir(stage);
  for (const path of ["package.json", "README.md", "LICENSE"]) {
    await copyFile(join(repository, path), join(stage, path));
  }
  run([process.execPath, "run", "build", "--outDir", join(stage, "dist")], repository);
  const archive = join(stage, "omsago.tgz");
  run([process.execPath, "pm", "pack", "--ignore-scripts", "--filename", "omsago.tgz"], stage);

  // Install the unmodified tarball and satisfy its dependencies from the frozen test install.
  await mkdir(plugin, { recursive: true });
  run(["tar", "-xf", archive, "--strip-components", "1", "-C", plugin], root);
  const manifest = z
    .object({
      dependencies: z.record(z.string(), z.string()),
      peerDependencies: z.record(z.string(), z.string()),
    })
    .parse(await Bun.file(join(plugin, "package.json")).json());
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    const link = join(modules, name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(join(repository, "node_modules", name), link, "junction");
  }
}

// The installed module finds the list in its own package, not in this repository.
const installed = await realpath(plugin);
const installedManifest = Bun.file(join(installed, "package.json"));
const packedManifest = z
  .looseObject({
    version: z.string(),
    dependencies: z.looseObject({ "oh-my-opencode": z.string() }),
    qualified: z.object({
      "@opencode/cli": z.array(z.string()).min(1),
      "oh-my-opencode": z.array(z.string()).min(1),
    }),
  })
  .parse(await installedManifest.json());
const packed = z
  .object({
    qualifiedVersions: z.custom<typeof qualifiedVersions>((value) => typeof value === "function"),
  })
  .parse(await import(pathToFileURL(join(installed, "dist", "qualification.js")).href));
const qualified = packed.qualifiedVersions();
assert.deepEqual([...qualified.hosts], packedManifest.qualified["@opencode/cli"]);
assert.deepEqual([...qualified.omo], packedManifest.qualified["oh-my-opencode"]);
// What the packed plugin runs with. An ordinary run lists only a fixture OmO, so the isolated copy
// retains a qualification warning; a consumer run keeps the packed lists.
const ranWith = {
  hosts: packedManifest.qualified["@opencode/cli"],
  omo:
    consumerPlugin === undefined ? ["0.0.0-fixture"] : packedManifest.qualified["oh-my-opencode"],
};
if (consumerPlugin === undefined) {
  await Bun.write(
    installedManifest,
    JSON.stringify({
      ...packedManifest,
      qualified: { ...packedManifest.qualified, "oh-my-opencode": ranWith.omo },
    }),
  );
}

await mkdir(join(workspace, ".omo"));
await Bun.write(
  join(workspace, ".omo", "omo.json"),
  JSON.stringify({
    "[opencode]": {
      telemetry: false,
      disabled_mcps: ["websearch", "context7", "grep_app"],
    },
  }),
);
const provider = fileURLToPath(new URL("./packed-sidebar-plugin/", import.meta.url));
const plugins = [plugin, provider];
await using host = await cliHost(workspace, plugins, {}, { notices: "packaged-plugin" });
const client = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
const snapshot = await client
  .rpc(subagentsRpc)
  .watch({ sessionID: "ses_packaged_smoke" }, { signal: AbortSignal.timeout(10_000) });
assert.deepEqual(snapshot.rows, []);
const unsupported = "experimental.compaction.autocontinue";
const unqualified = "is not qualified";
const startupNotices = async () => {
  const { notices } = await client
    .rpc(toastRpc)
    .notices({}, { signal: AbortSignal.timeout(10_000) });
  assert.ok(
    !notices.some(({ message }) => message.includes(unsupported)),
    "a legacy hook with no v2 equivalent is not reported as unrouted",
  );
  return notices.filter(({ noticeID }) => noticeID === "qualification");
};
// The standalone consumer probe may point to an older published omsago.
const notices = consumerPlugin === undefined ? await startupNotices() : undefined;
if (notices !== undefined) {
  assert.equal(notices.length, 1, "the qualification notice is kept after setup");
  assert.ok(notices.every(({ variant }) => variant === ToastVariant.Warning));
}

const runtimePrefix = "opencode v";
assert.ok(host.runtime.startsWith(runtimePrefix), host.runtime);
const hostVersion = host.runtime.slice(runtimePrefix.length);
const assertNoLocalPaths = async (name: string, answer: unknown) => {
  const serialized = JSON.stringify(answer);
  const paths = [workspace, homedir()];
  for (const path of [...paths, ...(await Promise.all(paths.map((entry) => realpath(entry))))])
    assert.ok(!serialized.includes(path), `the ${name} holds ${path}`);
};
const startupStatus = async () => {
  const status = compatibilityStatus.parse(
    await client.rpc(toastRpc).status({}, { signal: AbortSignal.timeout(10_000) }),
  );
  assert.equal(status.protocol, statusProtocol);
  assert.equal(status.version, packedManifest.version);
  assert.deepEqual(status.qualified, ranWith);
  assert.deepEqual(status.host, {
    version: hostVersion,
    qualified: ranWith.hosts.includes(hostVersion),
  });
  const { version: omoVersion, qualified: omoQualified } = status.omo;
  assert.ok(omoVersion !== null, "the packed plugin finds the OmO it runs");
  // The list it ran with can name several versions, so the pin its own package declares says
  // which one it runs.
  const pinned = packedManifest.dependencies["oh-my-opencode"];
  assert.equal(
    omoVersion,
    pinned,
    `the packed plugin runs OmO ${omoVersion}, not the pinned ${pinned}`,
  );
  assert.equal(
    omoQualified,
    ranWith.omo.includes(omoVersion),
    "OmO is qualified when the list it ran with holds its version",
  );
  assert.ok(
    consumerPlugin !== undefined || !omoQualified,
    "the fixture list leaves the installed OmO unqualified",
  );
  assert.deepEqual(status.unrouted, [...status.unrouted].sort());
  assert.ok(!status.unrouted.includes(unsupported), "a hook with no v2 equivalent is not unrouted");
  const unlisted = !status.host.qualified || !omoQualified;
  assert.deepEqual(
    status.notices
      .filter(({ noticeID }) => noticeID === "qualification")
      .map(({ kind, title, variant }) => ({ kind, title, variant })),
    unlisted
      ? [
          {
            kind: "qualification",
            title: noticeTitles.qualification,
            variant: ToastVariant.Warning,
          },
        ]
      : [],
  );
  await assertNoLocalPaths("status", status);
  return status;
};
// `inspect` answers what `status` does, under its own protocol and the phase of a finished setup.
const startupInspection = async (status: CompatibilityStatus) => {
  const inspection = compatibilityInspection.parse(
    await client.rpc(toastRpc).inspect({}, { signal: AbortSignal.timeout(10_000) }),
  );
  assert.deepEqual(inspection, { ...status, protocol: inspectionProtocol, phase: "started" });
  await assertNoLocalPaths("inspection", inspection);
  return inspection;
};
const status = await startupStatus();
const inspection = await startupInspection(status);

// A watch the server holds when its plugin reloads ends at once: the host answers it with the
// snapshot or reports the RPC unavailable, and never an internal failure.
const held = client
  .rpc(subagentsRpc)
  .watch(
    { sessionID: "ses_packaged_smoke", cursor: snapshot.cursor },
    { signal: AbortSignal.timeout(20_000) },
  )
  .then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
// Another round trip, so the server has the held request by the time its plugin reloads.
await client
  .rpc(subagentsRpc)
  .watch({ sessionID: "ses_packaged_barrier" }, { signal: AbortSignal.timeout(10_000) });
await host.request("/api/location/reload", {});
await host.waitForPlugins(plugins);
if (notices !== undefined) assert.deepEqual(await startupNotices(), notices);
assert.deepEqual(await startupStatus(), status);
assert.deepEqual(await startupInspection(status), inspection);
const ended = await held;
if ("value" in ended) assert.deepEqual(ended.value, snapshot);
else assert.equal(z.object({ type: z.string() }).parse(ended.error).type, "rpc.unavailable");

const session = { location: { directory: workspace }, model: testModel };
const parent = await client.session.create({ ...session, title: "Packed parent" });
const childTitle = "Packed active child";
const child = await client.session.create({ ...session, title: childTitle, parentID: parent.id });
const ready = { signal: AbortSignal.timeout(10_000) };
await client.session.prompt({ sessionID: child.id, text: "Stay active for the sidebar" }, ready);
const subagents = client.rpc(subagentsRpc);
let active = await subagents.watch({ sessionID: parent.id }, ready);
while (!active.rows.some(({ id }) => id === child.id)) {
  active = await subagents.watch({ sessionID: parent.id, cursor: active.cursor }, ready);
}

const setup = Promise.withResolvers<string>();
const shown = Promise.withResolvers<void>();
const sidebar = Promise.withResolvers<void>();
const routed = Promise.withResolvers<void>();
const pendingNotices = new Set([unqualified]);
const pendingSidebar = new Set(["Subagents", childTitle]);
const decoder = new TextDecoder();
let pending = "";
let output = "";
const diagnostics: string[] = [];
await using terminal = new Bun.Terminal({
  cols: 160,
  rows: 34,
  data(_terminal, bytes) {
    const text = decoder.decode(bytes, { stream: true });
    output = (output + text).slice(-8192);
    const plain = Bun.stripANSI(output);
    if (plain.includes("Packed parent")) routed.resolve();
    for (const label of pendingSidebar) if (plain.includes(label)) pendingSidebar.delete(label);
    if (pendingSidebar.size === 0) sidebar.resolve();
    for (const message of pendingNotices)
      if (plain.includes(message)) pendingNotices.delete(message);
    if (pendingNotices.size === 0) shown.resolve();
    const lines = (pending + text).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line.includes("level=ERROR")) diagnostics.push(line);
      if (
        line.includes('message="plugin operation completed"') &&
        line.includes(" stage=setup ") &&
        line.includes(" plugin=omsago ") &&
        line.includes(" role=cli")
      ) {
        setup.resolve(line.trim());
      }
    }
  },
});
const tui = Bun.spawn(
  [
    host.executable,
    "--server",
    host.url,
    "--session",
    parent.id,
    "--print-logs",
    "--log-level",
    "debug",
  ],
  {
    cwd: workspace,
    env: {
      ...process.env,
      OPENCODE_SERVER_PASSWORD: host.password,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({
        animations: false,
        session: { sidebar: "hide" },
      }),
      TERM: "xterm-256color",
    },
    terminal,
    timeout: 20_000,
  },
);
try {
  const mounted = async () => {
    const result = await setup.promise;
    await routed.promise;
    // The CLI's default leader is Ctrl+X. Open the sidebar after the parent tab mounts.
    terminal.write("\x18b");
    if (notices !== undefined) await shown.promise;
    await sidebar.promise;
    return result;
  };
  const result = await Promise.race([mounted(), tui.exited]);
  assert.ok(
    typeof result === "string",
    `The TUI exited (${result}) with missing sidebar text (${[...pendingSidebar].join(", ")}) and notices (${[...pendingNotices].join(", ")}):\n${diagnostics.join("\n")}\n${Bun.stripANSI(output).slice(-2500)}`,
  );
  console.log(JSON.stringify({ serverWatch: snapshot, tuiSetup: result }));
} finally {
  if (tui.exitCode === null) tui.kill();
  await tui.exited;
}
