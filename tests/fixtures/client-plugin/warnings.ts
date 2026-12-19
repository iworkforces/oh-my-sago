import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { ignoredMetadata } from "../../../src/drift.js";
import { ToastVariant } from "../../../src/enums.js";
import {
  LegacyHook,
  driftedHookSet,
  omoReturnedHooks,
  routedLegacyHooks,
} from "../../../src/hooks.js";
import { qualification } from "../../../src/qualification.js";
import {
  type CompatibilityNotice,
  type NoticeEmitter,
  type NoticeKind,
  claimNotice,
  claimedNotices,
  compatibilityInspection,
  compatibilityStatus,
  inspectionProtocol,
  noticeKinds,
  noticeTitles,
  publishNotices,
  retainNotice,
  statusProtocol,
  toastEvent,
  toastRpc,
  withdrawNotice,
  withdrawnEvent,
} from "../../../src/toast.js";

const contractWarning = /^omsago: OmO's .+ does not match what this build expects$/;
const reported = z.object({ contract: z.string() });

/** The contract drift warnings the bridge logged since the fixture began recording, in order. */
export const contractWarnings: unknown[][] = [];

/**
 * Records the bridge's contract drift warnings from setup on, since the bridge says each once per
 * process, and still logs every other warning. Returns what restores the console.
 */
export function recordContractWarnings(): () => void {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === "string" && contractWarning.test(args[0])) contractWarnings.push(args);
    else warn(...args);
  };
  return () => {
    console.warn = warn;
  };
}

/**
 * A late subscriber's list holds one notice per contract that drifted, whichever sessions and
 * requests drifted it, and folds repeated session warnings.
 */
export async function verifyRetainedWarnings(context: Plugin.Context): Promise<"passed"> {
  const key = "fixture.bad-metadata";
  ignoredMetadata("fixture-session-one", key);
  ignoredMetadata("fixture-session-two", key);
  const { notices } = await context.rpc(toastRpc).notices({});
  assert.ok(contractWarnings.length > 0);
  for (const [message] of contractWarnings) {
    const found = notices.filter((notice) => notice.message === message);
    assert.equal(found.length, 1, String(message));
    assert.equal(found[0]?.variant, ToastVariant.Warning);
  }
  assert.deepEqual(
    notices.flatMap(({ noticeID }) => (noticeID.startsWith("contract\n") ? [noticeID] : [])),
    contractWarnings.map(([, details]) => `contract\n${reported.parse(details).contract}`),
  );
  assert.equal(notices.filter(({ noticeID }) => noticeID === `metadata\n${key}`).length, 1);
  return "passed";
}

type NoticeEvent = Parameters<NoticeEmitter["emit"]>;
type NoticeMatch = (event: NoticeEvent) => boolean;

const raised =
  (noticeID: string): NoticeMatch =>
  ([name, data]) =>
    name === toastEvent && data.noticeID === noticeID;

const withdrawn =
  (noticeID: string): NoticeMatch =>
  ([name, data]) =>
    name === withdrawnEvent && data.noticeID === noticeID;

/**
 * Records, in order, what the store hands an emitter from the moment it is published, which is
 * what the toast RPC registration's own emitter receives. `until` ends on the exact event or
 * fails after a bound that no passing run reaches.
 */
function recordNoticeEvents() {
  const events: NoticeEvent[] = [];
  const waiters = new Set<() => void>();
  const emitter: NoticeEmitter = {
    async emit(...event) {
      events.push(event);
      for (const wake of waiters) wake();
    },
  };
  return {
    emitter,
    mark: (): number => events.length,
    since: (mark: number): NoticeEvent[] => events.slice(mark),
    async until(match: NoticeMatch, label: string, mark: number): Promise<void> {
      if (events.slice(mark).some(match)) return;
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(() => {
        waiters.delete(wake);
        reject(new Error(`Timed out waiting for ${label}`));
      }, 10_000);
      const wake = () => {
        if (!events.slice(mark).some(match)) return;
        clearTimeout(timer);
        waiters.delete(wake);
        resolve();
      };
      waiters.add(wake);
      await promise;
    },
  };
}

function fixtureNotice(noticeID: string, kind: NoticeKind): CompatibilityNotice {
  return {
    noticeID,
    message: `fixture notice ${noticeID}`,
    variant: ToastVariant.Warning,
    kind,
    title: noticeTitles[kind],
  };
}

const listed = async (context: Plugin.Context, noticeID: string) =>
  (await context.rpc(toastRpc).notices({})).notices.filter(
    (notice) => notice.noticeID === noticeID,
  );

/**
 * The kind each raising site gives the notices whose IDs start with its prefix, and whether an
 * earlier probe of this scenario raises one: `driftedContract`, `ignoredMetadata`, the bridge's
 * handoff warnings and `skippedVariant`.
 */
const siteKinds: readonly (readonly [prefix: string, kind: NoticeKind, raised: boolean])[] = [
  ["contract\n", "drift", true],
  ["metadata\n", "metadata", true],
  ["handoff\n", "handoff", true],
  ["variant\n", "variant", false],
];

/**
 * Every retained notice carries one of the kinds and that kind's fixed title: the ones the bridge
 * raised through `driftedContract`, `ignoredMetadata` and its handoff warnings, and one retained
 * directly for each kind.
 */
async function verifyNoticeKinds(context: Plugin.Context): Promise<"passed"> {
  const claim = "fixture-notice-kinds";
  const direct = noticeKinds.map((kind) => fixtureNotice(`fixture.kind.${kind}`, kind));
  for (const notice of direct) assert.equal(retainNotice(notice, claim), true, notice.noticeID);
  const { notices } = await context.rpc(toastRpc).notices({});
  for (const notice of notices) {
    assert.ok(noticeKinds.includes(notice.kind), notice.noticeID);
    assert.equal(notice.title, noticeTitles[notice.kind], notice.noticeID);
  }
  for (const notice of direct)
    assert.deepEqual(
      notices.filter(({ noticeID }) => noticeID === notice.noticeID),
      [notice],
    );
  for (const [prefix, kind, expected] of siteKinds) {
    const site = notices.filter(({ noticeID }) => noticeID.startsWith(prefix));
    assert.ok(!expected || site.length > 0, `an earlier probe raised a ${kind} notice`);
    for (const notice of site) assert.equal(notice.kind, kind, notice.noticeID);
  }
  for (const notice of direct)
    assert.equal(withdrawNotice(notice.noticeID, claim), true, notice.noticeID);
  assert.deepEqual(claimedNotices(claim), []);
  return "passed";
}

/**
 * A notice with two locations' claims stays until the second releases, then goes with one
 * `withdrawn` event and can be raised again. A notice no location claimed is never withdrawn.
 */
async function verifyNoticeWithdrawal(context: Plugin.Context): Promise<"passed"> {
  const noticeID = "fixture.withdrawal";
  const first = "fixture-location-one";
  const second = "fixture-location-two";
  const notice = fixtureNotice(noticeID, "variant");
  const events = recordNoticeEvents();
  const unpublish = publishNotices(events.emitter);
  try {
    const raisedAt = events.mark();
    assert.equal(retainNotice(notice, first), true);
    await events.until(raised(noticeID), "the retained notice's toast", raisedAt);
    assert.deepEqual(await listed(context, noticeID), [notice]);
    // Another location meeting the same cause claims the notice and raises nothing new.
    assert.equal(retainNotice(notice, second), false);
    assert.deepEqual(await listed(context, noticeID), [notice]);
    assert.deepEqual(claimedNotices(first), [noticeID]);
    assert.deepEqual(claimedNotices(second), [noticeID]);

    const releasedAt = events.mark();
    assert.equal(
      withdrawNotice(noticeID, first),
      false,
      "one location's release keeps a notice another still claims",
    );
    assert.deepEqual(await listed(context, noticeID), [notice]);
    assert.deepEqual(claimedNotices(first), []);
    assert.deepEqual(claimedNotices(second), [noticeID]);
    assert.equal(withdrawNotice(noticeID, second), true, "the last claim's release withdraws");
    await events.until(withdrawn(noticeID), "the withdrawal", releasedAt);
    assert.deepEqual(await listed(context, noticeID), []);
    assert.deepEqual(claimedNotices(second), []);
    // The first release is ordered before the second, so a `withdrawn` it emitted is recorded
    // by now. Only the second release's is.
    assert.deepEqual(
      events.since(releasedAt).filter(([, data]) => data.noticeID === noticeID),
      [[withdrawnEvent, { noticeID }]],
    );

    // Once withdrawn, the cause raises the notice again, on the new claim alone.
    const againAt = events.mark();
    assert.equal(retainNotice(notice, first), true, "a withdrawn notice is raised again");
    await events.until(raised(noticeID), "the raised-again toast", againAt);
    assert.deepEqual(await listed(context, noticeID), [notice]);
    assert.deepEqual(claimedNotices(second), []);
    // A repeat from the location that still holds its claim keeps the one notice.
    assert.equal(retainNotice(notice, first), false, "a repeat from its claimant adds no notice");
    assert.deepEqual(await listed(context, noticeID), [notice]);

    // A notice retained without a claim, as `driftedContract` does, has no claim to release.
    const { notices } = await context.rpc(toastRpc).notices({});
    const unclaimed = notices.find(({ kind }) => kind === "drift");
    assert.ok(unclaimed !== undefined, "an earlier probe left a drift notice");
    assert.equal(claimNotice(unclaimed.noticeID, first), false);
    assert.equal(withdrawNotice(unclaimed.noticeID, first), false);
    assert.deepEqual(await listed(context, unclaimed.noticeID), [unclaimed]);

    assert.equal(withdrawNotice(noticeID, first), true);
    await events.until(withdrawn(noticeID), "the second withdrawal", againAt);
    assert.deepEqual(await listed(context, noticeID), []);
    assert.deepEqual(claimedNotices(first), []);
    // The repeat retain raised no second toast, and only this withdrawal emitted `withdrawn`.
    const since = events.since(againAt);
    assert.equal(since.filter(raised(noticeID)).length, 1);
    assert.equal(since.filter(withdrawn(noticeID)).length, 1);
  } finally {
    unpublish();
  }
  return "passed";
}

/**
 * `status` answers with the strict schema, this fixture's qualification and no unrouted hooks, the
 * same notices as the notices method and no path of the workspace or the home directory. `inspect`
 * answers the same body under its own protocol and the phase `started`, with no such path either.
 */
async function verifyCompatibilityStatus(context: Plugin.Context): Promise<"passed"> {
  const rpc = context.rpc(toastRpc);
  const noticeID = "fixture.status";
  const claim = "fixture-status";
  const notice = fixtureNotice(noticeID, "handoff");
  assert.equal(retainNotice(notice, claim), true);
  const status = compatibilityStatus.parse(await rpc.status({}));
  const inspection = compatibilityInspection.parse(await rpc.inspect({}));
  const { notices } = await rpc.notices({});
  const { protocol, version, host, omo, qualified, unrouted } = status;
  assert.deepEqual(
    { protocol, version, host, omo, qualified, unrouted },
    { protocol: statusProtocol, ...qualification(context.app.version), unrouted: [] },
  );
  assert.deepEqual(
    status.notices,
    notices.map(({ noticeID: id, kind, title, variant, message }) => ({
      noticeID: id,
      kind,
      title,
      variant,
      message,
    })),
  );
  assert.deepEqual(
    status.notices.filter((entry) => entry.noticeID === noticeID),
    [notice],
  );
  assert.deepEqual(inspection, { ...status, protocol: inspectionProtocol, phase: "started" });
  const answers = { status: JSON.stringify(status), inspection: JSON.stringify(inspection) };
  const paths = [context.location.directory, homedir()];
  for (const path of [...paths, ...(await Promise.all(paths.map((entry) => realpath(entry))))])
    for (const [name, serialized] of Object.entries(answers))
      assert.ok(!serialized.includes(path), `the ${name} holds no path`);
  assert.equal(withdrawNotice(noticeID, claim), true);
  return "passed";
}

/**
 * Probes the retained-notice store over the toast RPC and leaves it as it found it, so the check
 * of the retained warnings that follows still holds.
 */
export async function verifyNoticeStore(context: Plugin.Context): Promise<{
  readonly noticeKinds: "passed";
  readonly noticeWithdrawal: "passed";
  readonly compatibilityStatus: "passed";
}> {
  const { notices: before } = await context.rpc(toastRpc).notices({});
  const result = {
    noticeKinds: await verifyNoticeKinds(context),
    noticeWithdrawal: await verifyNoticeWithdrawal(context),
    compatibilityStatus: await verifyCompatibilityStatus(context),
  } as const;
  assert.deepEqual((await context.rpc(toastRpc).notices({})).notices, before);
  return result;
}

/**
 * Missing a routed hook from OmO 5.1.152's factory baseline reports drift once. `shell.env` and
 * `permission.ask` are routable but not expected; unsupported hooks are outside the baseline.
 * An empty result gets setup's no-hooks error, not drift.
 * Run this early, as the host loads this plugin a second time later in the scenario and
 * that copy's recorder takes the warnings; the notice it leaves is one the retained check expects.
 */
export async function verifyHookSet(context: Plugin.Context): Promise<void> {
  const noticeID = "contract\nhook set";
  const returned = [...omoReturnedHooks];
  assert.ok(returned.every((hook) => routedLegacyHooks.has(hook)));
  assert.ok(
    !omoReturnedHooks.has(LegacyHook.ShellEnv) && !omoReturnedHooks.has(LegacyHook.PermissionAsk),
  );
  const known = contractWarnings.length;
  driftedHookSet(returned);
  driftedHookSet([...returned, LegacyHook.ShellEnv, "experimental.compaction.autocontinue"]);
  driftedHookSet([]);
  assert.equal(contractWarnings.length, known, "an optional hook, or none at all, is not drift");
  assert.deepEqual(await listed(context, noticeID), []);

  const dropped = returned.filter((hook) => hook !== LegacyHook.ChatHeaders);
  driftedHookSet(dropped);
  driftedHookSet(dropped);
  driftedHookSet(returned.filter((hook) => hook !== "event"));
  assert.deepEqual(contractWarnings.slice(known), [
    [
      "omsago: OmO's hook set does not match what this build expects",
      { contract: "hook set", hooks: [LegacyHook.ChatHeaders] },
    ],
  ]);
  assert.equal((await listed(context, noticeID)).length, 1);
}
