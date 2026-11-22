import { Rpc } from "@opencode/plugin";
import { z } from "zod";

export const subagentStatuses: readonly ["running", "retrying", "waiting"] = [
  "running",
  "retrying",
  "waiting",
];
export type SubagentStatus = (typeof subagentStatuses)[number];

type ModelShape = {
  providerID: z.ZodString;
  id: z.ZodString;
  variant: z.ZodOptional<z.ZodString>;
};

type SubagentShape = {
  id: z.ZodString;
  title: z.ZodString;
  status: z.ZodEnum<{ [Status in SubagentStatus]: Status }>;
  model: z.ZodOptional<z.ZodReadonly<z.ZodObject<ModelShape>>>;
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
});
export type Subagent = z.infer<typeof subagent>;

type ListShape = {
  readonly input: z.ZodObject<{ sessionID: z.ZodString }>;
  readonly output: z.ZodArray<z.ZodObject<SubagentShape>>;
};

/** Lists a session's active descendants, oldest first; empty when none is active. */
export const subagentsRpc: {
  readonly id: "omsago.subagents";
  readonly methods: { readonly list: ListShape };
  readonly events: Readonly<Record<string, never>>;
} = Rpc.define({
  id: "omsago.subagents",
  methods: {
    list: { input: z.object({ sessionID: z.string() }), output: z.array(subagent) },
  },
  events: {},
});
