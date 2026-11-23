import assert from "node:assert/strict";
import { copyFile, mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { subagentsRpc } from "../../src/subagents.js";
import { cliHost } from "./cli-host.js";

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
const stage = join(root, "pack");
await mkdir(join(stage, "scripts"), { recursive: true });
for (const path of ["package.json", "README.md", "LICENSE", "scripts/postinstall.mjs"]) {
  await copyFile(join(repository, path), join(stage, path));
}
run([process.execPath, "run", "build", "--outDir", join(stage, "dist")], repository);
const archive = join(stage, "omsago.tgz");
run([process.execPath, "pm", "pack", "--ignore-scripts", "--filename", "omsago.tgz"], stage);

// Install the unmodified tarball and satisfy its dependencies from the frozen test install.
const modules = join(root, "install", "node_modules");
const plugin = join(modules, "omsago");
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
await using host = await cliHost(workspace, [plugin]);
await host.request("/api/model");
const client = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
const snapshot = await client
  .rpc(subagentsRpc)
  .watch({ sessionID: "ses_packaged_smoke" }, { signal: AbortSignal.timeout(10_000) });
assert.deepEqual(snapshot.rows, []);

const setup = Promise.withResolvers<string>();
const decoder = new TextDecoder();
let pending = "";
let output = "";
await using terminal = new Bun.Terminal({
  cols: 120,
  rows: 34,
  data(_terminal, bytes) {
    const text = decoder.decode(bytes, { stream: true });
    output = (output + text).slice(-8192);
    const lines = (pending + text).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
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
  [host.executable, "--server", host.url, "--print-logs", "--log-level", "debug"],
  {
    cwd: workspace,
    env: {
      ...process.env,
      OPENCODE_SERVER_PASSWORD: host.password,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      TERM: "xterm-256color",
    },
    terminal,
    timeout: 20_000,
  },
);
try {
  const result = await Promise.race([setup.promise, tui.exited]);
  assert.ok(
    typeof result === "string",
    `The TUI exited (${result}) without completing omsago setup:\n${Bun.stripANSI(output)}`,
  );
  console.log(JSON.stringify({ serverWatch: snapshot, tuiSetup: result }));
} finally {
  if (tui.exitCode === null) tui.kill();
  await tui.exited;
}
