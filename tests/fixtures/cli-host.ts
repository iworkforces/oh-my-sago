import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type Json, json } from "../../src/domains/value.js";
import { compatNoticesReporter } from "./compat-notices.js";

const pluginInventory = z.object({
  data: z.array(
    z.object({
      source: z.discriminatedUnion("type", [
        z.object({ type: z.literal("local"), path: z.string() }),
        z.object({ type: z.enum(["builtin", "package", "sdk"]) }),
      ]),
      state: z.discriminatedUnion("status", [
        z.object({ status: z.literal("active") }),
        z.object({ status: z.literal("failed"), error: z.string() }),
      ]),
    }),
  ),
});

export function cliInstall(): Pick<CliHost, "executable" | "runtime"> {
  const prefix =
    process.env["OMSAGO_HOST_PREFIX"] ?? fileURLToPath(new URL("../../", import.meta.url));
  assert.ok(isAbsolute(prefix), "OMSAGO_HOST_PREFIX must be an absolute install prefix");
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const manifest = join(
    prefix,
    "node_modules",
    "@opencode",
    `cli-${platform}-${process.arch}`,
    "package.json",
  );
  const { version } = z
    .object({ version: z.string() })
    .parse(JSON.parse(readFileSync(manifest, "utf8")));
  const executable = join(
    dirname(manifest),
    "bin",
    process.platform === "win32" ? "opencode.exe" : "opencode",
  );
  return { executable, runtime: `opencode v${version}` };
}

export function cliVersion(): string {
  return cliInstall().runtime;
}

export interface CliLocation {
  readonly locationFetch: typeof globalThis.fetch;
  request(path: string, body?: Json): Promise<Json | undefined>;
  waitForPlugins(plugins: readonly string[]): Promise<void>;
}

export interface CliHost extends CliLocation, AsyncDisposable {
  readonly executable: string;
  readonly password: string;
  readonly runtime: string;
  readonly url: string;
  /** Targets another location on this host without owning its subprocess. */
  at(directory: string): CliLocation;
}

export interface CliHostOptions {
  /** Reports the host's retained notices on stderr under this scenario name before it stops. */
  readonly notices?: string;
}

export async function cliHost(
  directory: string,
  plugins: readonly string[] = [fileURLToPath(new URL("./domain-plugin/", import.meta.url))],
  settings: Readonly<Record<string, Json>> = {},
  options: CliHostOptions = {},
): Promise<CliHost> {
  const installed = cliInstall();
  const version = Bun.spawn([installed.executable, "--version"], {
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const runtime = (await new Response(version.stdout).text()).trim();
  assert.equal(await version.exited, 0);
  assert.equal(runtime, installed.runtime);
  console.error(JSON.stringify({ executable: installed.executable, runtime }));
  const config = join(directory, "opencode.json");
  await Bun.write(
    config,
    JSON.stringify({
      ...settings,
      plugins,
      model: "omsago-test/scripted",
    }),
  );
  const password = crypto.randomUUID();
  const child = Bun.spawn(
    [
      installed.executable,
      "--print-logs",
      "--log-level",
      "warn",
      "serve",
      "--stdio",
      "--hostname",
      "127.0.0.1",
      "--port",
      "0",
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        // OmO reads the version of its host from this binary before it looks for an `opencode` on
        // PATH, so neither that nor an inherited value can name another release. Only the child
        // gets it.
        OPENCODE_BIN_PATH: installed.executable,
        OPENCODE_CONFIG: config,
        OPENCODE_CONFIG_DIR: dirname(config),
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_FILEWATCHER: "1",
        OPENCODE_DISABLE_FFF: "1",
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90_000,
    },
  );
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const reportNotices =
    options.notices === undefined ? undefined : compatNoticesReporter(options.notices);
  let endpoint: Pick<CliHost, "url" | "locationFetch"> | undefined;
  const stop = async () => {
    await reportNotices?.(endpoint);
    await child.stdin.end();
    if (child.exitCode === null) child.kill();
    const exitCode = await child.exited;
    await reader.cancel();
    console.error(
      JSON.stringify({
        cli: runtime,
        pid: child.pid,
        exitCode,
        teardown: "process exited; stdio closed",
      }),
    );
    const logs = await stderr;
    if (logs) console.error(logs);
  };
  try {
    let output = "";
    let address: string | undefined;
    while (address === undefined) {
      const chunk = await reader.read();
      assert.equal(
        chunk.done,
        false,
        `CLI exited before listening: ${output}\n${await (chunk.done ? stderr : Promise.resolve(""))}`,
      );
      output += decoder.decode(chunk.value, { stream: true });
      for (const line of output.split("\n").slice(0, -1)) {
        if (line.startsWith("{")) address = z.object({ url: z.url() }).parse(JSON.parse(line)).url;
      }
    }
    const base = address;
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const at = (locationDirectory: string): CliLocation => {
      const scoped = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const request = input instanceof Request ? input : new Request(input.toString(), init);
        const url = new URL(request.url);
        url.searchParams.set("location[directory]", locationDirectory);
        const located = new Request(url.toString(), request);
        located.headers.set("authorization", authorization);
        return fetch(located);
      };
      const locationFetch = Object.assign(scoped, { preconnect: fetch.preconnect });
      const request = async (
        path: string,
        body?: Json,
        signal = AbortSignal.timeout(60_000),
      ): Promise<Json | undefined> => {
        const url = new URL(path, base);
        const response = await scoped(url, {
          method: body === undefined ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal,
        });
        const text = await response.text();
        assert.ok(response.ok, `${response.status} ${url.pathname}: ${text}`);
        return text === "" ? undefined : json.parse(JSON.parse(text));
      };
      const waitForPlugins = async (paths: readonly string[]): Promise<void> => {
        const expected = new Set(paths.map((path) => resolve(locationDirectory, path)));
        if (expected.size === 0) return;
        let missing = [...expected];
        const signal = AbortSignal.timeout(5_000);
        try {
          for (;;) {
            assert.equal(child.exitCode, null, "CLI exited while waiting for fixture plugins");
            const { data } = pluginInventory.parse(await request("/api/plugin", undefined, signal));
            const active = new Set<string>();
            for (const { source, state } of data) {
              if (!("path" in source)) continue;
              const path = resolve(locationDirectory, source.path);
              if (!expected.has(path)) continue;
              switch (state.status) {
                case "active":
                  active.add(path);
                  break;
                case "failed":
                  return assert.fail(`Fixture plugin failed: ${path}: ${state.error}`);
                default:
                  return state satisfies never;
              }
            }
            missing = [...expected].filter((path) => !active.has(path));
            if (missing.length === 0) return;
            await delay(25, undefined, { signal });
          }
        } catch (error) {
          if (!signal.aborted) throw error;
          throw new Error(`Timed out waiting for active fixture plugins: ${missing.join(", ")}`, {
            cause: error,
          });
        }
      };
      return { locationFetch, request, waitForPlugins };
    };
    const location = at(directory);
    endpoint = { url: base, locationFetch: location.locationFetch };
    await location.waitForPlugins(plugins);
    return {
      executable: installed.executable,
      password,
      runtime,
      url: base,
      ...location,
      at,
      async [Symbol.asyncDispose]() {
        await stop();
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
