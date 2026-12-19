import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { type CompatibilityNotice, toastRpc } from "../../src/toast.js";
import type { CliHost } from "./cli-host.js";

/** Ends each argument of a recorded call, and the call itself, so an argument may hold a newline. */
const argumentEnd = "\x1f";
const callEnd = "\x1e";
/** OmO's availability check, the one call it may make while it holds its panes back. */
const probe = "-V";
const opencodeBlock = "[opencode]";

// A tmux that records each call and answers what OmO needs to go on: a version, one pane in one
// window, and an id for any pane, window or session it opens.
const script = String.raw`#!/bin/sh
unit=$(printf '\037')
end=$(printf '\036')
call=
for argument in "$@"; do call="$call$argument$unit"; done
printf '%s%s' "$call" "$end" >> "$OMSAGO_TMUX_LOG"
case "$1" in
  -V) echo "tmux 3.4" ;;
  list-panes) printf '%%0\t200\t50\t0\t0\t1\t200\t50\t1\t1\tmain\n' ;;
  split-window | new-window | new-session) echo "%1" ;;
esac
`;

export interface FakeTmux {
  /** The subcommand of each call tmux received so far, in order. */
  commands(): Promise<readonly string[]>;
}

/**
 * Puts a tmux of this scenario's own first on PATH, and makes the process look to run inside one,
 * which the CLI it starts passes on to OmO. Nothing real is involved, so a test sees what OmO would
 * do with a developer's panes while their tmux server stays untouched.
 */
export async function installFakeTmux(): Promise<FakeTmux> {
  const directory = await mkdtemp(join(tmpdir(), "omsago-tmux-"));
  const log = join(directory, "calls");
  await writeFile(log, "");
  await writeFile(join(directory, "tmux"), script, { mode: 0o755 });
  Object.assign(process.env, {
    PATH: `${directory}:${z.string().min(1).parse(process.env["PATH"])}`,
    TMUX: `${join(directory, "server")},1,0`,
    TMUX_PANE: "%0",
    OMSAGO_TMUX_LOG: log,
  });
  return {
    commands: async () =>
      (await readFile(log, "utf8"))
        .split(callEnd)
        .filter((call) => call !== "")
        .map((call) => call.split(argumentEnd)[0] ?? ""),
  };
}

/**
 * OmO's availability check shows its tmux integration ran against this tmux, so a pane that never
 * came was held back and not left unasked for. Nothing else may have reached tmux.
 */
export async function expectNoPanes(tmux: FakeTmux): Promise<void> {
  const commands = await tmux.commands();
  assert.ok(
    commands.includes(probe),
    `OmO never checked for tmux, so a missing pane proves nothing: ${JSON.stringify(commands)}`,
  );
  assert.deepEqual(
    commands.filter((command) => command !== probe),
    [],
    "OmO sent tmux a command beyond its availability check",
  );
}

async function tmuxNotices(
  host: Pick<CliHost, "url" | "locationFetch">,
): Promise<CompatibilityNotice[]> {
  const { notices } = await OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch })
    .rpc(toastRpc)
    .notices({}, { signal: AbortSignal.timeout(10_000) });
  return notices.filter((notice) => notice.noticeID === "omo.tmux-panes");
}

/** With OmO's panes off, however much the process looks to run in tmux, tmux hears nothing. */
export async function verifyTmuxQuiet(host: CliHost, tmux: FakeTmux): Promise<void> {
  assert.deepEqual(await tmux.commands(), [], "OmO called tmux with its panes off");
  assert.deepEqual(await tmuxNotices(host), [], "omsago raised a tmux notice, panes off");
}

/** OmO's config turned its panes on: one notice says so, with no address or credential in it. */
export async function verifyTmuxNotice(host: CliHost): Promise<void> {
  const notices = await tmuxNotices(host);
  assert.equal(notices.length, 1, JSON.stringify(notices));
  const [notice] = notices;
  assert.ok(notice);
  // Older TUIs reject the entire status response if a notice has an unknown kind.
  assert.equal(notice.kind, "drift");
  assert.match(notice.message, /tmux.*opencode attach/i);
  assert.doesNotMatch(notice.message, /https?:|127\.0\.0\.1|localhost|password/i);
}

/** A reload that finds the panes off again takes the notice back. */
export async function verifyTmuxNoticeWithdrawn(host: CliHost): Promise<void> {
  assert.deepEqual(await tmuxNotices(host), [], "the tmux notice outlived its cause");
}

/** Turns OmO's tmux panes on or off in the workspace's OmO config, and reloads so OmO reads it. */
export async function reloadWithPanes(
  host: CliHost,
  directory: string,
  plugins: readonly string[],
  enabled: boolean,
): Promise<void> {
  const file = join(directory, ".omo", "omo.json");
  const record = z.record(z.string(), z.unknown());
  const config = record.parse(JSON.parse(await readFile(file, "utf8")));
  const block = record.parse(config[opencodeBlock]);
  await writeFile(
    file,
    JSON.stringify({ ...config, [opencodeBlock]: { ...block, tmux: { enabled } } }),
  );
  await host.request("/api/location/reload", {});
  await host.waitForPlugins(plugins);
}
