import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type OmoLocation, runOmo } from "./omo-location.js";

// Runs the Claude Code hooks of a user's settings through the installed OmO, with real shells and a
// login profile that counts how often a login shell starts.

// Only a login shell reads this.
const profile = `
echo "$PWD" >> "$HOME/logins"
export PATH="$HOME/bin:$PATH"
`;

await runOmo(async ({ open, home }) => {
  const inHome = (...path: readonly string[]): string => join(home, ...path);
  const lines = async (name: string): Promise<string[]> =>
    existsSync(inHome(name))
      ? (await readFile(inHome(name), "utf8")).split("\n").filter(Boolean)
      : [];
  const program = async (path: string, script: string): Promise<void> => {
    await writeFile(inHome(path), `#!/bin/sh\n${script}\n`);
    await chmod(inHome(path), 0o755);
  };
  const on = (matcher: string, command: string) => ({
    matcher,
    hooks: [{ type: "command", command }],
  });

  await Promise.all(["bin", ".claude"].map((name) => mkdir(inHome(name), { recursive: true })));
  await Promise.all([".zprofile", ".bash_profile"].map((name) => writeFile(inHome(name), profile)));
  await Promise.all([
    program("bin/count-hook", `cat > /dev/null; echo "$1" >> "$HOME/runs"`),
    writeFile(
      inHome(".claude/settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [on("Counted", "count-hook before")],
          PostToolUse: [on("Counted", "count-hook after")],
        },
      }),
    ),
  ]);

  /** How many login shells `work` starts. */
  const logins = async (work: () => Promise<unknown>): Promise<number> => {
    const started = (await lines("logins")).length;
    await work();
    return (await lines("logins")).length - started;
  };
  const call = async (location: OmoLocation): Promise<void> => {
    assert.equal(await location.before("counted"), null);
    await location.after("counted");
  };
  const atOnce = (location: OmoLocation) =>
    Promise.all(Array.from({ length: 4 }, () => call(location)));

  const main = await open("main");
  const quoted = await open("it's here");
  const sequential = await logins(async () => {
    for (let turn = 0; turn < 4; turn += 1) await call(main);
  });
  const parallel = await logins(() => atOnce(main));
  const elsewhere = await logins(() => atOnce(quoted));
  const runs = (await lines("runs")).length;

  return {
    logins: { sequential, parallel, elsewhere },
    runs,
  };
});
