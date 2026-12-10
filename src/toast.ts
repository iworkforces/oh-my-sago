import { Rpc } from "@opencode/plugin";
import { z } from "zod";
import { type ToastVariant, toastVariants } from "./enums.js";
import { pluginID } from "./plugin-id.js";
import type { Qualification } from "./qualification.js";

type ToastShape = {
  title: z.ZodOptional<z.ZodString>;
  message: z.ZodString;
  variant: z.ZodEnum<{ [Variant in ToastVariant]: Variant }>;
  duration: z.ZodOptional<z.ZodNumber>;
};
/** The legacy `/tui/show-toast` body. */
export const toast: z.ZodObject<ToastShape> = z.object({
  title: z.string().optional(),
  message: z.string(),
  variant: z.enum(toastVariants),
  duration: z.number().optional(),
});

type SessionToastShape = ToastShape & {
  sessionID: z.ZodOptional<z.ZodString>;
  noticeID: z.ZodOptional<z.ZodString>;
};
/** A live toast for the TUI, optionally scoped to a session or identifying a retained notice. */
export const sessionToast: z.ZodObject<SessionToastShape> = toast.extend({
  sessionID: z.string().optional(),
  noticeID: z.string().optional(),
});
export type Toast = z.infer<typeof sessionToast>;

/** What raised a retained notice. */
export const noticeKinds = [
  "qualification",
  "drift",
  "metadata",
  "variant",
  "handoff",
  "unrouted-hooks",
  "hashline-edit",
  "no-hooks",
] as const;
export type NoticeKind = (typeof noticeKinds)[number];

/** Each kind's fixed title, so a notice's title never carries a path, a prompt or other user text. */
export const noticeTitles: Readonly<Record<NoticeKind, string>> = {
  qualification: "Unqualified versions",
  drift: "OmO contract drift",
  metadata: "Unexpected session metadata",
  variant: "Unknown session content",
  handoff: "Bridge handoff dropped",
  "unrouted-hooks": "Unrouted OmO hooks",
  "hashline-edit": "Hashline edit unsupported",
  "no-hooks": "OmO did not start",
};

/** The error notice when OmO returns no hooks. */
export const noHooksNotice = "omo.no-hooks";

type NoticeKindSchema = z.ZodEnum<{ [Kind in NoticeKind]: Kind }>;
const noticeKind: NoticeKindSchema = z.enum(noticeKinds);

type NoticeShape = Omit<ToastShape, "title"> & {
  title: z.ZodString;
  noticeID: z.ZodString;
  kind: NoticeKindSchema;
};
const compatibilityNotice: z.ZodObject<NoticeShape> = toast.extend({
  title: z.string(),
  noticeID: z.string(),
  kind: noticeKind,
});
export type CompatibilityNotice = z.infer<typeof compatibilityNotice>;

// Builds before kinds retained untitled notices in the same store, under IDs that start with the
// name of what raised them.
const legacyNotice = toast.extend({ noticeID: z.string() });
const legacyKinds: ReadonlyMap<string, NoticeKind> = new Map([
  ["qualification", "qualification"],
  ["contract", "drift"],
  ["metadata", "metadata"],
  ["variant", "variant"],
  ["handoff", "handoff"],
  ["unrouted-hooks", "unrouted-hooks"],
  ["hashline-edit", "hashline-edit"],
  [noHooksNotice, "no-hooks"],
]);

function readNotice(value: unknown): CompatibilityNotice | undefined {
  const current = compatibilityNotice.safeParse(value);
  if (current.success) return current.data;
  const legacy = legacyNotice.safeParse(value);
  if (!legacy.success) return undefined;
  const kind = legacyKinds.get(legacy.data.noticeID.split("\n", 1)[0] ?? "");
  // This build can't title a kind only a newer build knows, so it leaves that notice out.
  return kind === undefined ? undefined : { ...legacy.data, kind, title: noticeTitles[kind] };
}

type Strict<Shape extends z.core.$ZodShape> = z.ZodObject<Shape, z.core.$strict>;
type VersionShape<Version extends z.ZodType> = { version: Version; qualified: z.ZodBoolean };
type StatusNoticeShape = {
  noticeID: z.ZodString;
  kind: NoticeKindSchema;
  title: z.ZodString;
  variant: ToastShape["variant"];
  message: z.ZodString;
};
type StatusShape = {
  protocol: z.ZodNumber;
  version: z.ZodString;
  host: Strict<VersionShape<z.ZodString>>;
  omo: Strict<VersionShape<z.ZodNullable<z.ZodString>>>;
  qualified: Strict<{ hosts: z.ZodArray<z.ZodString>; omo: z.ZodArray<z.ZodString> }>;
  unrouted: z.ZodArray<z.ZodString>;
  notices: z.ZodArray<Strict<StatusNoticeShape>>;
};
/**
 * The `status` answer: omsago's version, the host and OmO versions against the qualified lists,
 * the hooks this build does not route and the active notices. It holds no paths or user text.
 */
export const compatibilityStatus: Strict<StatusShape> = z.strictObject({
  protocol: z.number().int(),
  version: z.string(),
  host: z.strictObject({ version: z.string(), qualified: z.boolean() }),
  omo: z.strictObject({ version: z.string().nullable(), qualified: z.boolean() }),
  qualified: z.strictObject({ hosts: z.array(z.string()), omo: z.array(z.string()) }),
  unrouted: z.array(z.string()),
  notices: z.array(
    z.strictObject({
      noticeID: z.string(),
      kind: noticeKind,
      title: z.string(),
      variant: z.enum(toastVariants),
      message: z.string(),
    }),
  ),
});
export type CompatibilityStatus = z.infer<typeof compatibilityStatus>;
/** Changes with the shape or meaning of `status`, so a TUI can tell an answer it can't read. */
export const statusProtocol = 1;

/** How far a registration's setup has come: still running, done, or done with no OmO hooks. */
export const setupPhases = ["starting", "started", "no-hooks"] as const;
export type SetupPhase = (typeof setupPhases)[number];

type SetupPhaseSchema = z.ZodEnum<{ [Phase in SetupPhase]: Phase }>;
type InspectionShape = StatusShape & { phase: SetupPhaseSchema };
/**
 * The `inspect` answer: everything `status` reports, and how far the answering registration's own
 * setup has come. It holds no paths, claim keys or user text.
 */
export const compatibilityInspection: Strict<InspectionShape> = z.strictObject({
  ...compatibilityStatus.shape,
  phase: z.enum(setupPhases),
});
export type CompatibilityInspection = z.infer<typeof compatibilityInspection>;
/** Changes with the shape or meaning of `inspect`, so a TUI can tell an answer it can't read. */
export const inspectionProtocol = 1;

type NoticesOutput = z.ZodObject<{ notices: z.ZodArray<typeof compatibilityNotice> }>;
type EmptyInput = z.ZodObject<Record<string, never>>;
const noticesOutput: NoticesOutput = z.object({ notices: z.array(compatibilityNotice) });
export const toastEvent = "toast";
/** Says a retained notice is gone because no location meets its cause any more. */
export const withdrawnEvent = "withdrawn";
type WithdrawalSchema = z.ZodObject<{ noticeID: z.ZodString }>;
const withdrawal: WithdrawalSchema = z.object({ noticeID: z.string() });

export const toastRpc: {
  readonly id: typeof pluginID;
  readonly methods: {
    readonly notices: { readonly input: EmptyInput; readonly output: NoticesOutput };
    readonly status: { readonly input: EmptyInput; readonly output: typeof compatibilityStatus };
    readonly inspect: {
      readonly input: EmptyInput;
      readonly output: typeof compatibilityInspection;
    };
  };
  readonly events: Readonly<
    Record<typeof toastEvent, { readonly schema: typeof sessionToast }> &
      Record<typeof withdrawnEvent, { readonly schema: WithdrawalSchema }>
  >;
} = Rpc.define({
  id: pluginID,
  methods: {
    notices: { input: z.object({}), output: noticesOutput },
    status: { input: z.object({}), output: compatibilityStatus },
    inspect: { input: z.object({}), output: compatibilityInspection },
  },
  events: { [toastEvent]: { schema: sessionToast }, [withdrawnEvent]: { schema: withdrawal } },
});

/** Emits live toasts. Older builds call it through the shared notice store, too. */
export type ToastEmitter = {
  readonly emit: (
    ...args: Extract<Rpc.EventInput<typeof toastRpc>, [typeof toastEvent, unknown]>
  ) => Promise<void>;
};

/** Emits every event of this build's toast RPC, as its registration does. */
export type NoticeEmitter = {
  readonly emit: (...args: Rpc.EventInput<typeof toastRpc>) => Promise<void>;
};

const noticesKey = Symbol.for("omsago.compatibility.notices.v1");
type NoticeStore = {
  // Older and newer builds share this store across reloads, so a notice may lack this build's fields.
  readonly notices: Map<string, unknown>;
  readonly emitters: Set<ToastEmitter>;
};

function noticeStore(): NoticeStore {
  const shared: typeof globalThis & { [noticesKey]?: NoticeStore } = globalThis;
  return (shared[noticesKey] ??= { notices: new Map(), emitters: new Set() });
}

// Kept apart from the v1 store, whose layout older builds still read and write after a reload.
const raisersKey = Symbol.for("omsago.compatibility.raisers.v1");
type Raisers = {
  /** The claim keys on each notice retained with a claim. A notice retained without one stays. */
  readonly claims: Map<string, Set<string>>;
  /** The emitters whose RPC definition has the `withdrawn` event. */
  readonly emitters: Set<NoticeEmitter>;
};

function raisers(): Raisers {
  const shared: typeof globalThis & { [raisersKey]?: Raisers } = globalThis;
  return (shared[raisersKey] ??= { claims: new Map(), emitters: new Set() });
}

function broadcast<Emitter>(
  emitters: ReadonlySet<Emitter>,
  send: (emitter: Emitter) => Promise<void>,
): void {
  for (const emitter of emitters)
    void Promise.resolve()
      .then(() => send(emitter))
      // A failed live delivery doesn't change the retained result.
      .catch(() => undefined);
}

/**
 * Keeps the first copy even when no TUI is listening, or an emitter is being reloaded. A claim
 * records that location's claim on the notice, also when it already exists, so the notice can be
 * withdrawn once no location claims it.
 */
export function retainNotice(notice: CompatibilityNotice, claim?: string): boolean {
  const { notices, emitters } = noticeStore();
  if (notices.has(notice.noticeID)) {
    if (claim !== undefined) claimNotice(notice.noticeID, claim);
    return false;
  }
  notices.set(notice.noticeID, notice);
  const { claims } = raisers();
  if (claim === undefined) claims.delete(notice.noticeID);
  else claims.set(notice.noticeID, new Set([claim]));
  broadcast(emitters, (emitter) => emitter.emit(toastEvent, notice));
  return true;
}

/** Records a location's claim on a notice retained with claims. False when there is none. */
export function claimNotice(noticeID: string, claim: string): boolean {
  const claimants = raisers().claims.get(noticeID);
  if (claimants === undefined) return false;
  claimants.add(claim);
  return true;
}

/**
 * Releases a location's claim on a notice. When no claim remains, removes the notice and emits
 * `withdrawn`. True only when the notice was removed.
 */
export function withdrawNotice(noticeID: string, claim: string): boolean {
  const { claims, emitters } = raisers();
  const claimants = claims.get(noticeID);
  if (claimants === undefined || !claimants.delete(claim) || claimants.size > 0) return false;
  claims.delete(noticeID);
  noticeStore().notices.delete(noticeID);
  broadcast(emitters, (emitter) => emitter.emit(withdrawnEvent, { noticeID }));
  return true;
}

/** The IDs of the notices a location claims. */
export function claimedNotices(claim: string): readonly string[] {
  return [...raisers().claims].flatMap(([noticeID, claimants]) =>
    claimants.has(claim) ? [noticeID] : [],
  );
}

function activeNotices(): CompatibilityNotice[] {
  return [...noticeStore().notices.values()].flatMap((value) => {
    const notice = readNotice(value);
    return notice === undefined ? [] : [notice];
  });
}

export async function retainedNotices(): Promise<z.infer<NoticesOutput>> {
  return { notices: activeNotices() };
}

/** Publishes live notices and withdrawals through an active toast RPC until it is disposed. */
export function publishNotices(emitter: NoticeEmitter): () => void {
  const { emitters } = noticeStore();
  const withdrawals = raisers().emitters;
  emitters.add(emitter);
  withdrawals.add(emitter);
  return () => {
    emitters.delete(emitter);
    withdrawals.delete(emitter);
  };
}

/**
 * What a registration reports of its host, of its location's last successful setup and of how far
 * its own setup has come.
 */
export type StatusSource = Qualification & {
  readonly unrouted: readonly string[];
  readonly phase: SetupPhase;
};

export type ToastHandlers = {
  readonly notices: () => Promise<z.input<NoticesOutput>>;
  readonly status: () => Promise<z.input<typeof compatibilityStatus>>;
  readonly inspect: () => Promise<z.input<typeof compatibilityInspection>>;
};

/** What `status` and `inspect` share: everything but each answer's own protocol. */
function report({
  version,
  host,
  omo,
  qualified,
  unrouted,
}: StatusSource): Omit<z.input<typeof compatibilityStatus>, "protocol"> {
  return {
    version,
    host: { version: host.version, qualified: host.qualified },
    omo: { version: omo.version, qualified: omo.qualified },
    qualified: { hosts: [...qualified.hosts], omo: [...qualified.omo] },
    unrouted: [...unrouted].sort(),
    notices: activeNotices().map(({ noticeID, kind, title, variant, message }) => ({
      noticeID,
      kind,
      title,
      variant,
      message,
    })),
  };
}

/** The toast RPC handlers, shared by every registration of the RPC. */
export function toastHandlers(source: () => StatusSource): ToastHandlers {
  return {
    notices: retainedNotices,
    async status() {
      return { protocol: statusProtocol, ...report(source()) };
    },
    async inspect() {
      const current = source();
      return { protocol: inspectionProtocol, ...report(current), phase: current.phase };
    },
  };
}
