import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type ParseError, parse } from "jsonc-parser";
import { z } from "zod";

const configObject = z.record(z.string(), z.unknown());
const hookList = z.array(z.unknown());
/** OmO's record of a session's continuation, where its stop guard notes each stop. */
const continuationMarker = z.object({
  sources: z.object({ stop: z.object({ state: z.string(), updatedAt: z.string() }).optional() }),
});
/** OmO takes its config profile from an OpenCode config directory under `profiles/<name>`. */
const profileDirectory = /(?:^|[\\/])profiles[\\/]([^\\/]+)[\\/]*$/;
/** OmO looks for a project's config file in at most this many directories, from the project's up. */
const projectDepth = 256;

function configRecord(value: unknown): Record<string, unknown> | undefined {
  const parsed = configObject.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    // OmO skips a project's config path it cannot inspect, as it does a symlink.
    return true;
  }
}

/** A directory's OmO config file; OmO skips a project's that is, or sits in, a symlink. */
function configFile(directory: string, project: boolean): string | undefined {
  const omo = join(directory, ".omo");
  if (project && isSymlink(omo)) return undefined;
  return ["omo.jsonc", "omo.json"]
    .map((name) => join(omo, name))
    .find((path) => existsSync(path) && !(project && isSymlink(path)));
}

/** OmO's config files: the user's, and each project's from the directory up to the home directory. */
function configFiles(directory: string, env: NodeJS.ProcessEnv): string[] {
  const realpath = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const home = resolve(env["HOME"] ?? env["USERPROFILE"] ?? process.cwd());
  const homes = [home, resolve(userInfo().homedir)];
  const realHomes = new Set(homes.map(realpath));
  const files = [configFile(home, false)];
  let current = resolve(directory);
  for (let depth = 0; depth < projectDepth; depth += 1) {
    if (homes.includes(current) || realHomes.has(realpath(current))) break;
    files.push(configFile(current, true));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return files.filter((file) => file !== undefined);
}

function readConfig(path: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    console.warn("omsago: Could not read OmO's config", { path, error });
    return undefined;
  }
  const errors: ParseError[] = [];
  const config: unknown = parse(text.startsWith("\uFEFF") ? text.slice(1) : text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  // OmO reports a config file with any parse error, and goes on without it.
  return errors.length === 0 ? configRecord(config) : undefined;
}

/**
 * The hooks OmO's config disables for a directory, found as OmO 5.1.81 finds them as it sets up:
 * in each of its config files, in the file's `[opencode]` block and the active profile's. OmO drops
 * the list anywhere else in a file, and an entry that is not a name, and adds up every list left.
 */
export function disabledOmoHooks(directory: string, env: NodeJS.ProcessEnv): Set<string> {
  const profile = [
    env["OMO_PROFILE"],
    env["OCX_PROFILE"],
    profileDirectory.exec(env["OPENCODE_CONFIG_DIR"] ?? "")?.[1],
  ].find((name) => name !== undefined && name !== "");
  const disabled = new Set<string>();
  for (const path of configFiles(directory, env)) {
    const config = readConfig(path);
    if (config === undefined) continue;
    const selected =
      profile === undefined ? undefined : configRecord(configRecord(config["profiles"])?.[profile]);
    for (const view of [
      configRecord(config["[opencode]"]),
      configRecord(selected?.["[opencode]"]),
    ]) {
      const listed = hookList.safeParse(view?.["disabled_hooks"]);
      if (listed.success)
        for (const hook of listed.data) if (typeof hook === "string") disabled.add(hook);
    }
  }
  return disabled;
}

/**
 * Whether OmO's stop guard stopped a session's continuation since then. The guard notes the stop in
 * the session's continuation marker before it cancels the session's background tasks; a disabled
 * guard notes and cancels nothing.
 */
export function stoppedSince(directory: string, sessionID: string, since: number): boolean {
  const path = join(directory, ".omo", "run-continuation", `${sessionID}.json`);
  if (!existsSync(path)) return false;
  let marker: unknown;
  try {
    marker = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.warn("omsago: Could not read OmO's continuation marker", { path, error });
    return false;
  }
  const parsed = continuationMarker.safeParse(marker);
  const stop = parsed.success ? parsed.data.sources.stop : undefined;
  return stop?.state === "stopped" && Date.parse(stop.updatedAt) >= since;
}
