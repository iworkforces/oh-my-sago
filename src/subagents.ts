import { Rpc } from "@opencode/plugin";
import { z } from "zod";
import { BackgroundWorkKind, SubagentStatus } from "./enums.js";

export type { BackgroundWorkKind, SubagentStatus } from "./enums.js";

const subagentsRpcID = "omsago.subagents";

export const subagentStatuses: readonly [
  typeof SubagentStatus.Running,
  typeof SubagentStatus.Retrying,
  typeof SubagentStatus.Waiting,
] = [SubagentStatus.Running, SubagentStatus.Retrying, SubagentStatus.Waiting];

type ModelShape = {
  providerID: z.ZodString;
  id: z.ZodString;
  variant: z.ZodOptional<z.ZodString>;
};
type RetryShape = { attempt: z.ZodNumber; next: z.ZodNumber };

type SubagentShape = {
  id: z.ZodString;
  title: z.ZodString;
  status: z.ZodEnum<{ [Status in SubagentStatus]: Status }>;
  model: z.ZodOptional<z.ZodReadonly<z.ZodObject<ModelShape>>>;
  retry: z.ZodOptional<z.ZodReadonly<z.ZodObject<RetryShape>>>;
  work: z.ZodOptional<z.ZodReadonly<z.ZodArray<z.ZodEnum<typeof BackgroundWorkKind>>>>;
};
/** A subagent session that is running, retrying a provider call or waiting. */
export const subagent: z.ZodObject<SubagentShape> = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(subagentStatuses),
  model: z
    .object({
      providerID: z.string(),
      id: z.string(),
      variant: z.string().optional(),
    })
    .readonly()
    .optional(),
  retry: z.object({ attempt: z.number(), next: z.number() }).readonly().optional(),
  // Only the kinds of a waiting subagent's own work, never their commands, IDs or paths.
  work: z.array(z.enum(BackgroundWorkKind)).readonly().optional(),
});
export type Subagent = z.infer<typeof subagent>;

type ListShape = {
  readonly input: z.ZodObject<{ sessionID: z.ZodString }>;
  readonly output: z.ZodArray<z.ZodObject<SubagentShape>>;
};
type WatchShape = {
  readonly input: z.ZodObject<{ sessionID: z.ZodString; cursor: z.ZodOptional<z.ZodString> }>;
  readonly output: z.ZodObject<{
    cursor: z.ZodString;
    rows: z.ZodArray<z.ZodObject<SubagentShape>>;
  }>;
};
export type SubagentWatchInput = z.infer<WatchShape["input"]>;
export type SubagentWatchSnapshot = z.infer<WatchShape["output"]>;

/**
 * How long the server holds a `watch` for a change before it answers the unchanged cursor and
 * rows. A client that waits longer hears that answer before it gives up on the request.
 */
export const subagentWatchMs: number = 30_000;

/** Lists or watches a session's active descendants, oldest first; empty when none is active. */
export const subagentsRpc: {
  readonly id: typeof subagentsRpcID;
  readonly methods: { readonly list: ListShape; readonly watch: WatchShape };
  readonly events: Readonly<Record<string, never>>;
} = Rpc.define({
  id: subagentsRpcID,
  methods: {
    list: { input: z.object({ sessionID: z.string() }), output: z.array(subagent) },
    watch: {
      input: z.object({ sessionID: z.string(), cursor: z.string().optional() }),
      output: z.object({ cursor: z.string(), rows: z.array(subagent) }),
    },
  },
  events: {},
});
