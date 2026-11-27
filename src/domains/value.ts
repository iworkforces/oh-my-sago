import type { Info } from "@opencode/plugin/promise/tool";
import { Schema } from "effect";
import { ErrorName, LegacyTool, NativeTool } from "../enums.js";
import { z } from "zod";

export class CompatibilityError extends Error {
  readonly feature: string;
  constructor(feature: string) {
    super(`Legacy configuration is not supported by OpenCode v2: ${feature}`);
    this.name = ErrorName.Compatibility;
    this.feature = feature;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const json: z.ZodJSONSchema = z.json();
export type Json = z.infer<typeof json>;
export const jsonRecord: z.ZodRecord<z.ZodString, z.ZodJSONSchema> = z.record(z.string(), json);
export type JsonRecord = z.infer<typeof jsonRecord>;

export function metadata(value: object | undefined): JsonRecord {
  return jsonRecord.parse(JSON.parse(JSON.stringify(value ?? {})));
}

/**
 * Converts like `metadata`, but a top-level value JSON cannot hold, such as a cycle or a BigInt,
 * costs only its own key: the other keys and the title survive, and a warning names the drop.
 */
export function degradedMetadata(value: object | undefined, source: string): JsonRecord {
  try {
    return metadata(value);
  } catch (error) {
    const kept: JsonRecord = {};
    const dropped: string[] = [];
    const entries: Record<string, unknown> = { ...value };
    for (const [key, entry] of Object.entries(entries)) {
      try {
        Object.assign(kept, metadata({ [key]: entry }));
      } catch {
        dropped.push(key);
      }
    }
    console.warn("omsago: Dropping metadata JSON cannot hold", {
      source,
      keys: dropped,
      reason: errorMessage(error),
    });
    return kept;
  }
}

/** Whether a tool takes plain JSON Schema as input, as every MCP server's tool does. */
export function plainInput(value: Info["input"]): boolean {
  return (
    !Schema.isSchema(value) &&
    !((typeof value === "object" || typeof value === "function") && "~standard" in value)
  );
}

export function inputSchema(value: Info["input"]): JsonRecord {
  if (value instanceof z.ZodType) return jsonRecord.parse(z.toJSONSchema(value));
  if (Schema.isSchema(value)) {
    const document = Schema.toJsonSchemaDocument(value);
    return jsonRecord.parse({ ...document.schema, $defs: document.definitions });
  }
  return jsonRecord.parse(value);
}

// Only the names that differ: native read, write, and edit already use the legacy names.
const nativeNames: Readonly<Record<string, string>> = {
  [NativeTool.Patch]: LegacyTool.ApplyPatch,
  [NativeTool.Shell]: LegacyTool.Bash,
};

const legacyNames: ReadonlyMap<string, string> = new Map(
  Object.entries(nativeNames).map(([native, legacy]) => [legacy, native]),
);

export function legacyName(name: string): string {
  return nativeNames[name] ?? name;
}

export function nativeName(name: string): string {
  return legacyNames.get(name) ?? name;
}

const fileTools: ReadonlySet<string> = new Set([
  NativeTool.Read,
  NativeTool.Write,
  NativeTool.Edit,
]);

export function legacyArguments(name: string, input: unknown): unknown {
  if (!fileTools.has(name)) return input;
  const args = z.record(z.string(), z.unknown()).parse(input);
  const { path, ...rest } = args;
  return { ...rest, ...(path === undefined ? {} : { filePath: path }) };
}

/**
 * OmO writes the path of a patch header it checks right after the colon, while OpenCode's patch
 * parser requires a space there. Only header lines of a patch start with `***`.
 */
const unspacedPatchHeader = /^(\*\*\* (?:Add File|Delete File|Update File|Move to):)(?=\S)/gm;

export function nativeArguments(name: string, input: unknown): unknown {
  if (name === NativeTool.Patch) {
    const args = z.record(z.string(), z.unknown()).safeParse(input);
    const patchText = args.success ? args.data["patchText"] : undefined;
    if (!args.success || typeof patchText !== "string") return input;
    const spaced = patchText.replace(unspacedPatchHeader, "$1 ");
    return spaced === patchText ? input : { ...args.data, patchText: spaced };
  }
  if (!fileTools.has(name)) return input;
  const args = z.record(z.string(), z.unknown()).parse(input);
  const { filePath, ...rest } = args;
  return { ...rest, ...(filePath === undefined ? {} : { path: filePath }) };
}
