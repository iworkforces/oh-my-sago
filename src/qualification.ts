import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { warnOnce } from "./drift.js";

const omoPackage = "oh-my-openagent";
// One flag for the process, shared by every plugin instance across reloads and locations.
const warnedKey = Symbol.for("omsago.qualification.warned.v1");
// omsago's own version when its manifest can't be read.
const unknownVersion = "unknown";

const qualifiedManifest = z.object({
  qualified: z.object({
    "@opencode/cli": z.array(z.string()),
    [omoPackage]: z.array(z.string()),
  }),
});
const manifestVersion = z.object({ version: z.string() });
const packageIdentity = z.object({ name: z.string(), version: z.string() });

export type QualifiedVersions = {
  readonly hosts: ReadonlySet<string>;
  readonly omo: ReadonlySet<string>;
};

type Manifest = { readonly version: string; readonly qualified: QualifiedVersions };

let manifest: Manifest | undefined;

function readManifest(): Manifest {
  // An unreadable or malformed list qualifies nothing, which the startup warning reports.
  const none = { hosts: new Set<string>(), omo: new Set<string>() };
  try {
    // The manifest sits one level above src and dist, which the package always ships.
    const text = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const json: unknown = JSON.parse(text);
    const identity = manifestVersion.safeParse(json);
    const version = identity.success ? identity.data.version : unknownVersion;
    const parsed = qualifiedManifest.safeParse(json);
    if (!parsed.success) return { version, qualified: none };
    const list = parsed.data.qualified;
    return {
      version,
      qualified: { hosts: new Set(list["@opencode/cli"]), omo: new Set(list[omoPackage]) },
    };
  } catch {
    return { version: unknownVersion, qualified: none };
  }
}

function ownManifest(): Manifest {
  manifest ??= readManifest();
  return manifest;
}

/** The exact OpenCode and OmO versions in the manifest's `qualified` list; empty when unreadable. */
export function qualifiedVersions(): QualifiedVersions {
  return ownManifest().qualified;
}

/** omsago's own version, from the same manifest as the lists. */
export function omsagoVersion(): string {
  return ownManifest().version;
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

/** How one host and the installed OmO compare with the qualified lists, and omsago's version. */
export type Qualification = {
  /** omsago's own version, read from the same manifest as the lists. */
  readonly version: string;
  readonly host: { readonly version: string; readonly qualified: boolean };
  /** OmO's version is null when it can't be found, which leaves OmO unqualified. */
  readonly omo: { readonly version: string | null; readonly qualified: boolean };
  readonly qualified: { readonly hosts: readonly string[]; readonly omo: readonly string[] };
};

const qualifications = new Map<string, Qualification>();

/** The one qualification result for a host version, shared by the startup warning and `status`. */
export function qualification(host: string): Qualification {
  let result = qualifications.get(host);
  if (result === undefined) {
    const { version, qualified } = ownManifest();
    const installed = installedOmoVersion();
    result = {
      version,
      host: { version: host, qualified: qualified.hosts.has(host) },
      omo: {
        version: installed ?? null,
        qualified: installed !== undefined && qualified.omo.has(installed),
      },
      qualified: { hosts: [...qualified.hosts], omo: [...qualified.omo] },
    };
    qualifications.set(host, result);
  }
  return result;
}

/** Warns once per process when the host or the installed OmO is not in the qualified list. */
export function warnUnqualified(host: string): void {
  if (Reflect.get(globalThis, warnedKey) === true) return;
  const { host: running, omo, qualified } = qualification(host);
  const problems: string[] = [];
  if (!running.qualified) problems.push(`OpenCode ${host} is not qualified`);
  if (omo.version === null) problems.push("OmO is unqualified because its version is unknown");
  else if (!omo.qualified) problems.push(`OmO ${omo.version} is not qualified`);
  if (problems.length === 0) return;
  Reflect.set(globalThis, warnedKey, true);
  const images = running.qualified
    ? ""
    : "Prompt images keep their original bytes on this unqualified OpenCode host. ";
  warnOnce(
    "qualification",
    "qualification",
    `omsago: ${problems.join(" and ")}. ${images}The qualified versions are in omsago's package.json.`,
    {
      host,
      omo: omo.version ?? undefined,
      qualified: { hosts: [...qualified.hosts], omo: [...qualified.omo] },
    },
  );
}
