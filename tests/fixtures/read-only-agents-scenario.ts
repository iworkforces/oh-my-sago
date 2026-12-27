import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import {
  NativeAction,
  NativeTool,
  OmoAgentName,
  PartKind,
  PermissionEffect,
} from "../../src/enums.js";
import type { NativePermission } from "../../src/domains/permissions.js";
import { cliHost } from "./cli-host.js";
import { agents, writeOmoConfig } from "./mcp-fixture.js";
import { testModel } from "./scripted-provider.js";

const directory = z.string().min(1).parse(process.argv[2]);
const { Sisyphus, Explore, Oracle, Metis, Momus } = OmoAgentName;
const { Allow, Ask, Deny } = PermissionEffect;
const [metis, renamed] = ["Metis - Plan Consultant", "Plan Checker"];
await writeOmoConfig(directory, {
  [Sisyphus]: {},
  [Explore]: {},
  [Oracle]: { permission: { edit: Deny } },
  [Metis]: {},
  [Momus]: { displayName: renamed },
});
const git = (...args: string[]) => {
  const identity = ["-c", "user.name=fixture", "-c", "user.email=fixture@omsago.invalid"];
  const { exitCode, stderr } = Bun.spawnSync(["git", ...identity, "-C", directory, ...args]);
  assert.equal(exitCode, 0, stderr.toString());
};
git("init");
git("commit", "--allow-empty", "--message", "fixture");
// macOS reaches its temp directory through a symlink, and OpenCode tells agents the real path.
const linked = join(dirname(directory), "linked-tmp");
await symlink(z.string().min(1).parse(process.env["TMPDIR"]), linked);
process.env["TMPDIR"] = linked;
const plugins = ["./read-only-agents-plugin/", "./omsago-plugin/"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
// OpenCode places a user's rules after omsago's. Where one allows everything, only the denial OmO's
// `task` puts on the session is left. OmO registers Metis and Momus under the names given here and
// hides them under their role names, so the rules of the two differ.
const allowed = { permissions: [{ action: "*", resource: "*", effect: Allow }] };
await using host = await cliHost(
  directory,
  plugins,
  {
    experimental: { full_codemode: true },
    agents: {
      [Explore]: allowed,
      [metis]: allowed,
      [renamed]: allowed,
      [Momus]: { permissions: [{ action: NativeAction.Edit, resource: "*", effect: Deny }] },
    },
  },
  { notices: "read-only-agents" },
);
const native = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });
const { tmp } = (await native.server.info()).paths;

type Files = Readonly<Record<string, string>>;
const files = (name: string): Files => ({
  scratch: join(tmp, name, "probe.txt"),
  project: join(directory, "src", `${name}.txt`),
  elsewhere: join(dirname(tmp), name, "probe.txt"),
});
const open = async (agent: string, permissions?: NativePermission[]) =>
  (await native.session.create({ location: { directory }, agent, model: testModel, permissions }))
    .id;
const turn = async (sessionID: string, text: string) => {
  const options = { signal: AbortSignal.timeout(40_000) };
  await native.session.prompt({ sessionID, text }, options);
  await native.experimental.session.wait({ sessionID }, options);
};
const parts = async (sessionID: string) =>
  (await native.session.context({ sessionID }, { signal: AbortSignal.timeout(20_000) })).flatMap(
    (record) => (record.type === "assistant" ? record.content : []),
  );
/** What the session's script reported for each file, once the disk agrees with it. */
const outcomes = async (sessionID: string, targets: Files) => {
  const content = await parts(sessionID);
  const detail = JSON.stringify(content);
  const script = content.findLast(
    (part) => part.type === PartKind.Tool && part.name === NativeTool.Execute,
  );
  assert.ok(script?.type === PartKind.Tool && script.state.status === "completed", detail);
  const [output] = script.state.content;
  assert.ok(output?.type === "text", detail);
  const written = z.record(z.string(), z.string()).parse(JSON.parse(output.text));
  for (const [kind, path] of Object.entries(targets)) {
    const there = path.endsWith("/") ? written[kind] !== "removed" : written[kind] === "written";
    assert.equal(existsSync(path), there, detail);
  }
  // The scripted model ends its turn with the description it got for `execute`.
  const description = content.findLast((part) => part.type === PartKind.Text);
  assert.ok(description?.type === PartKind.Text, detail);
  return { ...written, guided: description.text.includes(tmp) };
};
const sisyphus = (await agents(host)).find(({ id }) => id.toLowerCase().startsWith(Sisyphus));
assert.ok(sisyphus);
const opened = async (agent: string, targets: Files) => {
  const id = await open(agent);
  await turn(id, `fixture-write ${JSON.stringify(targets)}`);
  return outcomes(id, targets);
};
/** Has a parent start an agent with OmO's `task`, or continue the child it names. */
const delegate = async (parent: string, target: string, targets: Files) => {
  await turn(parent, `fixture-delegate ${target} ${JSON.stringify(targets)}`);
  const children = z
    .object({ data: z.array(z.object({ id: z.string(), parentID: z.string().optional() })) })
    .parse(await host.request("/api/session"))
    .data.filter(({ parentID }) => parentID === parent);
  assert.equal(children.length, 1, JSON.stringify({ children, parent: await parts(parent) }));
  const child = z.string().parse(children[0]?.id);
  const { permissions } = await native.session.get({ sessionID: child });
  return { child, permissions, outcome: await outcomes(child, targets) };
};
const delegated = async (agent: string, targets: Files, permissions?: NativePermission[]) =>
  (await delegate(await open(sisyphus.id, permissions), agent, targets)).outcome;

const made = await mkdtemp(join(linked, "tmp."));
git("clone", directory, join(tmp, "clone"));
git("worktree", "add", join(tmp, "worktree"));
git("worktree", "add", join(made, "obsolete"));
await symlink(directory, join(tmp, "link"));
// macOS spells the directories of `mktemp` as the first two here, through the link.
const places: Files = {
  spelled: join(linked, "opencode", "spelled.txt"),
  made: join(made, "probe.txt"),
  resolved: join(await realpath(await mkdtemp(join(linked, "tmp."))), "probe.txt"),
  clone: join(tmp, "clone", "probe.txt"),
  worktree: join(tmp, "worktree", "probe.txt"),
  link: join(tmp, "link", "probe.txt"),
  obsolete: join(made, "obsolete/"),
};

const parent = await open(sisyphus.id);
const started = await delegate(parent, Explore, files("delegated"));
const results = {
  runtime: host.runtime,
  delegated: started.outcome,
  displayName: await delegated(metis, files("display-name")),
  renamed: await delegated(renamed, files("renamed")),
  opened: await opened(Metis, files("opened")),
  userAllowed: await opened(Explore, files("user-allowed")),
  userDenied: await opened(Momus, files("user-denied")),
  configDenied: await delegated(Oracle, files("config-denied")),
  parentAsked: await delegated(Explore, files("parent-asked"), [
    { action: NativeAction.Edit, resource: "*", effect: Ask },
  ]),
  places: await delegated(Explore, places),
  unrestricted: await opened(sisyphus.id, places),
};
// Last, since OmO refuses to continue a child for two seconds after its prompt.
const continued = await delegate(parent, started.child, files("continued"));
assert.deepEqual(continued.permissions, started.permissions, "a continued child keeps its rules");
console.log(JSON.stringify({ ...results, continued: continued.outcome }));
