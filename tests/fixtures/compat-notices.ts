import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { qualifiedVersions } from "../../src/qualification.js";
import { toastRpc } from "../../src/toast.js";
import type { CliHost } from "./cli-host.js";
import type { ScenarioResult } from "./run-scenario.js";

/** Starts each snapshot line on a scenario's stderr. Every other receipt line starts with `{`. */
export const compatNoticesPrefix = "omsago-compat-notices ";

const origin = { scenario: z.string(), host: z.number().int().nonnegative() };
/** The retained notices one CLI host served through the toast RPC, or why they could not be read. */
export const compatNoticesSnapshot = z.union([
  z.object({ ...origin, notices: toastRpc.methods.notices.output.shape.notices }),
  z.object({ ...origin, error: z.string() }),
]);
export type CompatNoticesSnapshot = z.infer<typeof compatNoticesSnapshot>;

let started = 0;

async function snapshot(
  scenario: string,
  host: number,
  endpoint: Pick<CliHost, "url" | "locationFetch"> | undefined,
): Promise<CompatNoticesSnapshot> {
  if (endpoint === undefined) return { scenario, host, error: "not listening" };
  try {
    const { notices } = await OpenCode.make({
      baseUrl: endpoint.url,
      fetch: endpoint.locationFetch,
    })
      .rpc(toastRpc)
      .notices({}, { signal: AbortSignal.timeout(10_000) });
    return { scenario, host, notices };
  } catch (error) {
    const { data } = z.object({ type: z.string() }).safeParse(error);
    return {
      scenario,
      host,
      error: data?.type ?? (error instanceof Error ? error.name : "unknown"),
    };
  }
}

/**
 * Numbers a CLI host from 0 in start order and returns its report: one stderr line that holds the
 * notices exactly as the toast RPC returns them, or an error marker, never an empty list.
 */
export function compatNoticesReporter(
  scenario: string,
): (endpoint: Pick<CliHost, "url" | "locationFetch"> | undefined) => Promise<void> {
  const host = started++;
  return async (endpoint) => {
    console.error(
      `${compatNoticesPrefix}${JSON.stringify(await snapshot(scenario, host, endpoint))}`,
    );
  };
}

/** The snapshots a scenario child reported on its stderr, in the order its hosts stopped. */
export function compatNoticesSnapshots(stderr: string): CompatNoticesSnapshot[] {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith(compatNoticesPrefix))
    .map((line) => compatNoticesSnapshot.parse(JSON.parse(line.slice(compatNoticesPrefix.length))));
}

/** The private runner-to-script contract: the shell scripts translate these into verdict stages. */
export const compatExit = { identity: 20, notices: 21 } as const;

/**
 * Runs the assertions that establish which packages are installed and resolved. A failure prints
 * the original error and exits with the identity code instead of the uncaught-error code.
 */
export async function compatIdentity<T>(check: () => T | Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    console.error(error);
    return process.exit(compatExit.identity);
  }
}

const omoPackage = "oh-my-opencode";
const runtimePrefix = "opencode v";
const packageIdentity = z.object({ name: z.string(), version: z.string() });

/** The OmO version the checkout's sources resolve, found as src/qualification.ts finds it. */
export function installedOmoVersion(): string | undefined {
  const source = fileURLToPath(new URL("../../src/", import.meta.url));
  let directory = dirname(Bun.resolveSync(omoPackage, source));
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
}

/**
 * Whether the manifest beside the checkout this run executes from leaves the installed CLI, given
 * as `cliInstall().runtime`, or the installed OmO unlisted. Then omsago raises `qualification`.
 */
export function compatUnlisted(runtime: string): boolean {
  assert.ok(runtime.startsWith(runtimePrefix), `unexpected CLI runtime: ${runtime}`);
  const { hosts, omo } = qualifiedVersions();
  const installed = installedOmoVersion();
  return (
    !hosts.has(runtime.slice(runtimePrefix.length)) ||
    installed === undefined ||
    !omo.has(installed)
  );
}

/** What a scenario's own design and the run's status make expected on its retained notices. */
export interface CompatNoticesPolicy {
  /** The run is unlisted, see compatUnlisted. It explains the `qualification` notice. */
  readonly unlisted: boolean;
  /** Notice IDs the scenario provokes by design. */
  readonly designed?: readonly string[];
  /** Notice IDs the scenario provokes on one host only, keyed by the name that host reports under. */
  readonly designedOn?: Readonly<Record<string, readonly string[]>>;
}

export interface CompatNoticesVerdict {
  /** Retained notices that neither the scenario's design nor the run's status explains. */
  readonly unexplained: readonly string[];
  /** Hosts whose notices could not be read, which a scenario that failed early leaves behind. */
  readonly unread: readonly string[];
  readonly summary: string;
}

/** cliHost writes this line when it starts a CLI host, before that host can fail to listen. */
const hostStarted = '{"executable":';

/**
 * Checks the snapshots a scenario child wrote on its stderr. Without a started CLI host there is
 * nothing to read, and the scenario's own assertions report the startup failure. Otherwise every
 * started host needs exactly one readable snapshot whose notices are all explained.
 */
export function compatNoticesVerdict(
  stderr: string,
  policy: CompatNoticesPolicy,
): CompatNoticesVerdict {
  const hostCount = stderr.split("\n").filter((line) => line.startsWith(hostStarted)).length;
  if (hostCount === 0) return { unexplained: [], unread: [], summary: "no CLI host started" };
  let snapshots: CompatNoticesSnapshot[];
  try {
    snapshots = compatNoticesSnapshots(stderr);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      unexplained: [],
      unread: [`unreadable snapshot line: ${reason}`],
      summary: `${hostCount} CLI host(s) started`,
    };
  }
  const explained = new Set([
    ...(policy.unlisted ? ["qualification"] : []),
    ...(policy.designed ?? []),
  ]);
  const unexplained: string[] = [];
  const unread: string[] = [];
  const covered = snapshots.map(({ host }) => host).sort((a, b) => a - b);
  if (covered.length !== hostCount || covered.some((host, index) => host !== index))
    unread.push(`${hostCount} CLI host(s) started, snapshots cover hosts [${covered.join(", ")}]`);
  const hosts: string[] = [];
  for (const report of snapshots) {
    if ("error" in report) {
      unread.push(`host ${report.host}: notices unreadable (${report.error})`);
      hosts.push(`host ${report.host}: error`);
      continue;
    }
    const ids = report.notices.map(({ noticeID }) => JSON.stringify(noticeID));
    hosts.push(`host ${report.host}: [${ids.join(", ")}]`);
    const allowed = new Set([...explained, ...(policy.designedOn?.[report.scenario] ?? [])]);
    for (const { noticeID } of report.notices)
      if (!allowed.has(noticeID))
        unexplained.push(`host ${report.host}: unexplained notice ${JSON.stringify(noticeID)}`);
  }
  return { unexplained, unread, summary: `${hostCount} CLI host(s) started; ${hosts.join("; ")}` };
}

/**
 * Fails the run with the notices exit code when a scenario retained an unexplained notice, or when
 * a scenario that succeeded left a host's notices unread. The gate precedes the exit code
 * assertion, so a failed child's stderr is shown here as that assertion would.
 */
export function requireExplainedNotices(
  script: string,
  child: Pick<ScenarioResult, "exitCode" | "stderr">,
  policy: CompatNoticesPolicy,
): void {
  const { unexplained, unread, summary } = compatNoticesVerdict(child.stderr, policy);
  // A scenario that failed may have stopped before its hosts could report. Its own exit code
  // assertion names that failure, so only a scenario that succeeded fails here for a missing report.
  const problems = child.exitCode === 0 ? [...unexplained, ...unread] : unexplained;
  if (problems.length === 0) return;
  console.error(
    `${script}: retained notices that neither the scenario nor the run's unlisted status explains\n` +
      `${problems.map((problem) => `  ${problem}`).join("\n")}\n  ${summary}`,
  );
  if (child.exitCode !== 0)
    console.error(`${script}: child exited ${child.exitCode}\n${child.stderr}`);
  process.exit(compatExit.notices);
}
