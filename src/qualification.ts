import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { warnOnce } from "./drift.js";

const omoPackage = "oh-my-openagent";
// One flag for the process, shared by every plugin instance across reloads and locations.
const warnedKey = Symbol.for("omsago.qualification.warned.v1");

const qualifiedManifest = z.object({
  qualified: z.object({
    "@opencode/cli": z.array(z.string()),
    [omoPackage]: z.array(z.string()),
  }),
});
const packageIdentity = z.object({ name: z.string(), version: z.string() });

export type QualifiedVersions = {
  readonly hosts: ReadonlySet<string>;
  readonly omo: ReadonlySet<string>;
};

let qualified: QualifiedVersions | undefined;

function readQualified(): QualifiedVersions {
  // An unreadable or malformed list qualifies nothing, which the startup warning reports.
  const none = { hosts: new Set<string>(), omo: new Set<string>() };
  try {
    // The manifest sits one level above src and dist, which the package always ships.
    const text = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = qualifiedManifest.safeParse(JSON.parse(text));
    if (!parsed.success) return none;
    const list = parsed.data.qualified;
    return { hosts: new Set(list["@opencode/cli"]), omo: new Set(list[omoPackage]) };
  } catch {
    return none;
  }
}

/** The exact OpenCode and OmO versions in the manifest's `qualified` list; empty when unreadable. */
export function qualifiedVersions(): QualifiedVersions {
  qualified ??= readQualified();
  return qualified;
}

/** OmO exports no `./package.json`, so walk up from its entry to the manifest that names it. */
function installedOmoVersion(): string | undefined {
  try {
    let directory = dirname(fileURLToPath(import.meta.resolve(omoPackage)));
    for (;;) {
      const file = join(directory, "package.json");
      if (existsSync(file)) {
        const identity = packageIdentity.safeParse(JSON.parse(readFileSync(file, "utf8")));
        if (identity.success && identity.data.name === omoPackage) return identity.data.version;
      }
      const parent = dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
  } catch {
    return undefined;
  }
}

/** Warns once per process when the host or the installed OmO is not in the qualified list. */
export function warnUnqualified(host: string): void {
  if (Reflect.get(globalThis, warnedKey) === true) return;
  const { hosts, omo } = qualifiedVersions();
  const installed = installedOmoVersion();
  const hostQualified = hosts.has(host);
  const problems: string[] = [];
  if (!hostQualified) problems.push(`OpenCode ${host} is not qualified`);
  if (installed === undefined) problems.push("OmO is unqualified because its version is unknown");
  else if (!omo.has(installed)) problems.push(`OmO ${installed} is not qualified`);
  if (problems.length === 0) return;
  Reflect.set(globalThis, warnedKey, true);
  const images = hostQualified
    ? ""
    : "Prompt images keep their original bytes on this unqualified OpenCode host. ";
  warnOnce(
    "qualification",
    `omsago: ${problems.join(" and ")}. ${images}The qualified versions are in omsago's package.json.`,
    { host, omo: installed, qualified: { hosts: [...hosts], omo: [...omo] } },
  );
}
