import { Rpc } from "@opencode/plugin";
import { z } from "zod";
import { type ToastVariant, toastVariants } from "./enums.js";
import { pluginID } from "./plugin-id.js";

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

const compatibilityNotice: z.ZodObject<ToastShape & { noticeID: z.ZodString }> = toast.extend({
  noticeID: z.string(),
});
export type CompatibilityNotice = z.infer<typeof compatibilityNotice>;

type NoticesOutput = z.ZodObject<{ notices: z.ZodArray<typeof compatibilityNotice> }>;
type NoticesInput = z.ZodObject<Record<string, never>>;
const noticesOutput: NoticesOutput = z.object({ notices: z.array(compatibilityNotice) });
export const toastEvent = "toast";

export const toastRpc: {
  readonly id: typeof pluginID;
  readonly methods: {
    readonly notices: { readonly input: NoticesInput; readonly output: NoticesOutput };
  };
  readonly events: Readonly<Record<typeof toastEvent, { readonly schema: typeof sessionToast }>>;
} = Rpc.define({
  id: pluginID,
  methods: { notices: { input: z.object({}), output: noticesOutput } },
  events: { [toastEvent]: { schema: sessionToast } },
});

export type ToastEmitter = {
  readonly emit: (...args: Rpc.EventInput<typeof toastRpc>) => Promise<void>;
};

const noticesKey = Symbol.for("omsago.compatibility.notices.v1");
type NoticeStore = {
  readonly notices: Map<string, CompatibilityNotice>;
  readonly emitters: Set<ToastEmitter>;
};

function noticeStore(): NoticeStore {
  const shared: typeof globalThis & { [noticesKey]?: NoticeStore } = globalThis;
  return (shared[noticesKey] ??= { notices: new Map(), emitters: new Set() });
}

/** Keep the first copy even when no TUI is listening, or an emitter is being reloaded. */
export function retainNotice(notice: CompatibilityNotice): boolean {
  const { notices, emitters } = noticeStore();
  if (notices.has(notice.noticeID)) return false;
  notices.set(notice.noticeID, notice);
  for (const emitter of emitters)
    void Promise.resolve()
      .then(() => emitter.emit(toastEvent, notice))
      // A failed live delivery doesn't change the retained result.
      .catch(() => undefined);
  return true;
}

export async function retainedNotices(): Promise<z.infer<NoticesOutput>> {
  return { notices: [...noticeStore().notices.values()] };
}

/** Publishes live notices through an active toast RPC until that registration is disposed. */
export function publishNotices(emitter: ToastEmitter): () => void {
  const { emitters } = noticeStore();
  emitters.add(emitter);
  return () => {
    emitters.delete(emitter);
  };
}
