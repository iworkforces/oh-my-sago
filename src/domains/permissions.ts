import type { Agent } from "@opencode/plugin";
import { z } from "zod";
import { LegacyAction, NativeAction, PermissionEffect, permissionEffects } from "../enums.js";

export type NativePermission = Agent.Info["permissions"][number];

type EffectSchema = z.ZodEnum<{ [Effect in PermissionEffect]: Effect }>;
const effect = z.enum(permissionEffects);
const rules: z.ZodUnion<
  [
    z.ZodPipe<EffectSchema, z.ZodTransform<{ "*": PermissionEffect }, PermissionEffect>>,
    z.ZodRecord<z.ZodString, z.ZodUnion<[EffectSchema, z.ZodRecord<z.ZodString, EffectSchema>]>>,
  ]
> = z.union([
  effect.transform((value) => ({ "*": value })),
  z.record(z.string(), z.union([effect, z.record(z.string(), effect)])),
]);

export function nativeAction(action: string): string {
  switch (action) {
    case LegacyAction.Write:
    case LegacyAction.Patch:
    case LegacyAction.ApplyPatch:
      return NativeAction.Edit;
    case LegacyAction.Task:
      return NativeAction.Subagent;
    case LegacyAction.Bash:
      return NativeAction.Shell;
    case LegacyAction.ExperimentalImageGenerate:
      return NativeAction.GenerateImage;
    case LegacyAction.ExperimentalVideoGenerate:
      return NativeAction.GenerateVideo;
    default:
      return action;
  }
}

export function legacyAction(action: string): string {
  switch (action) {
    case NativeAction.Subagent:
      return LegacyAction.Task;
    case NativeAction.Shell:
      return LegacyAction.Bash;
    case NativeAction.GenerateImage:
      return LegacyAction.ExperimentalImageGenerate;
    case NativeAction.GenerateVideo:
      return LegacyAction.ExperimentalVideoGenerate;
    default:
      return action;
  }
}

/**
 * Whether OpenCode applies a rule's `pattern` to `text`: `*` stands for any text and `?` for one
 * character, a final ` *` may be missing, and a backslash counts as a slash.
 */
export function matches(text: string, pattern: string): boolean {
  const source = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
    .replace(/ \.\*$/, "( .*)?");
  return new RegExp(`^${source}$`, "s").test(text.replaceAll("\\", "/"));
}

export function sameRule(left: NativePermission | undefined, right: NativePermission): boolean {
  return (
    left?.action === right.action &&
    left.resource === right.resource &&
    left.effect === right.effect
  );
}

/**
 * Places OmO's global rules among an agent's own `native` rules, where the last match wins. A
 * global rule that does not deny goes before the agent's first rule for its action, so the
 * agent's own rule for that action wins, and follows `native` when the agent names none. A
 * global denial follows them all, so it still narrows access. The `tail` keeps the global order.
 */
export function placeGlobal(
  native: readonly NativePermission[],
  global: readonly NativePermission[],
): { readonly head: NativePermission[]; readonly tail: NativePermission[] } {
  const named = new Set(native.map(({ action }) => action));
  const widening = (rule: NativePermission) =>
    rule.effect !== PermissionEffect.Deny && named.has(rule.action);
  const head = native.flatMap((rule, index) =>
    native.findIndex(({ action }) => action === rule.action) === index
      ? [...global.filter((entry) => widening(entry) && entry.action === rule.action), rule]
      : [rule],
  );
  return { head, tail: global.filter((entry) => !widening(entry)) };
}

export function nativePermissions(value: z.input<typeof rules> | undefined): NativePermission[] {
  return Object.entries(rules.parse(value ?? {})).flatMap(([key, rule]) => {
    const action = nativeAction(key);
    return typeof rule === "string"
      ? [{ action, resource: "*", effect: rule }]
      : Object.entries(rule).map(([resource, decision]) => ({
          action,
          resource,
          effect: decision,
        }));
  });
}
