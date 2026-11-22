import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disabledOmoHooks, stoppedSince } from "../src/client/omo-files.js";

function writeConfig(directory: string, name: string, config: string): void {
  mkdirSync(join(directory, ".omo"), { recursive: true });
  writeFileSync(join(directory, ".omo", name), config);
}

test("OmO's disabled hooks add up across its config files' opencode blocks and the profile's", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omsago-omo-config-")));
  const home = join(root, "home");
  const outer = join(root, "projects", "outer");
  const inner = join(outer, "inner");
  writeConfig(
    home,
    "omo.jsonc",
    '\uFEFF{\n  // the user\'s\n  "[opencode]": { "disabled_hooks": ["user-hook", 1,] },\n  "disabled_hooks": ["root-hook"],\n}',
  );
  writeConfig(
    outer,
    "omo.json",
    JSON.stringify({
      "[opencode]": { disabled_hooks: ["opencode-hook"] },
      "[codex]": { disabled_hooks: ["codex-hook"] },
      profiles: {
        work: {
          disabled_hooks: ["profile-root-hook"],
          "[opencode]": { disabled_hooks: ["profile-opencode-hook"] },
        },
        other: { "[opencode]": { disabled_hooks: ["other-hook"] } },
      },
    }),
  );
  writeConfig(
    join(root, "projects"),
    "omo.json",
    JSON.stringify({ "[opencode]": { disabled_hooks: ["above-hook"] } }),
  );
  const linked = join(root, "linked");
  writeConfig(
    linked,
    "omo.json",
    JSON.stringify({ "[opencode]": { disabled_hooks: ["linked-hook"] } }),
  );
  mkdirSync(inner, { recursive: true });
  symlinkSync(join(linked, ".omo"), join(inner, ".omo"));

  expect([...disabledOmoHooks(inner, { HOME: home, OMO_PROFILE: "work" })].sort()).toEqual([
    "above-hook",
    "opencode-hook",
    "profile-opencode-hook",
    "user-hook",
  ]);
  const otherProfile = { HOME: home, OPENCODE_CONFIG_DIR: join(root, "profiles", "other") };
  expect([...disabledOmoHooks(inner, otherProfile)].sort()).toEqual([
    "above-hook",
    "opencode-hook",
    "other-hook",
    "user-hook",
  ]);
  // OmO reads the home directory's file as the user's, and looks for no project's above it.
  expect([...disabledOmoHooks(inner, { HOME: outer })]).toEqual(["opencode-hook"]);
});

test("OmO's continuation marker tells whether its guard stopped a session since a time", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "omsago-omo-marker-")));
  const markers = join(directory, ".omo", "run-continuation");
  mkdirSync(markers, { recursive: true });
  const at = Date.now();
  const marker = (state: string) =>
    JSON.stringify({ sources: { stop: { state, updatedAt: new Date(at).toISOString() } } });
  writeFileSync(join(markers, "ses_stopped.json"), marker("stopped"));
  writeFileSync(join(markers, "ses_cleared.json"), marker("idle"));

  expect(stoppedSince(directory, "ses_stopped", at)).toBe(true);
  expect(stoppedSince(directory, "ses_stopped", at + 1)).toBe(false);
  expect(stoppedSince(directory, "ses_cleared", at)).toBe(false);
  expect(stoppedSince(directory, "ses_unmarked", at)).toBe(false);
});
