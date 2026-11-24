import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "@opencode-ai/sdk";
import { Skill, type Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { z } from "zod";
import { errorMessage } from "./domains/value.js";

const frontmatter = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
  subtask: z.boolean().optional(),
  autoinvoke: z.boolean().optional(),
});

function skipUnreadable(path: string, error: unknown): void {
  console.warn("omsago: Skipping unreadable path", {
    path,
    reason: errorMessage(error),
  });
}

async function canonicalOf(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")
    )
      return undefined;
    skipUnreadable(path, error);
    return undefined;
  }
}

function ancestry(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...ancestry(parent)];
}

// A link must never lead discovery into HOME, `/` or an ancestor of the root, however either side
// is spelled. The root itself is left out: it is the one directory walked, and `visited` already
// stops links back to it.
async function protectedDirectories(root: string): Promise<Set<string>> {
  const parents = [homedir(), dirname(root)];
  const canonicalRoot = await canonicalOf(root);
  if (canonicalRoot !== undefined) parents.push(dirname(canonicalRoot));
  const protectedPaths = new Set<string>();
  for (const path of parents.flatMap((parent) => ancestry(parent))) {
    protectedPaths.add(path);
    const canonical = await canonicalOf(path);
    if (canonical === undefined) continue;
    for (const resolved of ancestry(canonical)) protectedPaths.add(resolved);
  }
  return protectedPaths;
}

async function* markdownFiles(root: string, accepts = (name: string) => name.endsWith(".md")) {
  const blocked = await protectedDirectories(root);
  const pending = [root];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const path = pending.pop();
    if (path === undefined) break;
    const canonical = await canonicalOf(path);
    if (canonical === undefined) continue;
    if (blocked.has(canonical)) {
      console.warn("omsago: Skipping protected directory", { path, canonical });
      continue;
    }
    if (visited.has(canonical)) continue;
    let entry: Stats;
    try {
      entry = await stat(canonical);
    } catch (error) {
      skipUnreadable(path, error);
      continue;
    }
    if (entry.isDirectory()) {
      visited.add(canonical);
      let children: Dirent[];
      try {
        children = await readdir(path, { withFileTypes: true });
      } catch (error) {
        skipUnreadable(path, error);
        continue;
      }
      const names = children
        .filter(
          (child) =>
            !child.name.startsWith(".") &&
            child.name !== "node_modules" &&
            (!child.isFile() || accepts(child.name)),
        )
        .map(({ name }) => name);
      for (const name of names.sort().reverse()) pending.push(join(path, name));
    } else if (entry.isFile() && accepts(basename(path))) {
      // An ineligible alias must not claim a file before a matching name reaches it.
      visited.add(canonical);
      yield { path, canonical };
    }
  }
}

async function markdown(file: { readonly path: string; readonly canonical: string }) {
  let text: string;
  try {
    text = await readFile(file.canonical, "utf8");
  } catch (error) {
    skipUnreadable(file.path, error);
    return undefined;
  }
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  try {
    const yaml = header?.[1];
    return {
      metadata: frontmatter.parse(yaml === undefined ? {} : (Bun.YAML.parse(yaml) ?? {})),
      content: text.slice(header?.[0].length ?? 0).trim(),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    console.warn("omsago: Skipping Markdown with invalid frontmatter", { path: file.path });
    return undefined;
  }
}

async function* skillsFrom(root: string): AsyncGenerator<Skill.Info> {
  for await (const file of markdownFiles(root, (name) => name === "SKILL.md")) {
    const entry = await markdown(file);
    if (entry === undefined) continue;
    const { metadata, content } = entry;
    const directory = dirname(file.path);
    yield Skill.Info.make({
      id: Skill.ID.make(relative(root, directory).split(sep).join("/")),
      name: Skill.Name.make(metadata.name ?? basename(directory)),
      path: Skill.Info.fields.path.make(file.canonical),
      content,
      ...(metadata.description === undefined ? {} : { description: metadata.description }),
      ...(metadata.autoinvoke === undefined ? {} : { autoinvoke: metadata.autoinvoke }),
    });
  }
}

type CommandDefinition = NonNullable<Config["command"]>[string];

export interface UserDiscovery {
  readonly commands: Record<string, CommandDefinition>;
  readonly dispose: Registration["dispose"];
}

export async function registerUserDiscovery(context: Plugin.Context): Promise<UserDiscovery> {
  const commands = new Map<string, CommandDefinition>();
  const skills = new Map<Skill.Info["id"], Skill.Info>();
  for (const directory of [".agents", ".opencode"]) {
    const root = join(homedir(), directory);
    const commandRoot = join(root, "commands");
    for await (const file of markdownFiles(commandRoot)) {
      const entry = await markdown(file);
      if (entry === undefined) continue;
      const { metadata, content } = entry;
      commands.set(relative(commandRoot, file.path).slice(0, -3).split(sep).join("/"), {
        template: content,
        ...(metadata.description === undefined ? {} : { description: metadata.description }),
        ...(metadata.agent === undefined ? {} : { agent: metadata.agent }),
        ...(metadata.model === undefined ? {} : { model: metadata.model }),
        ...(metadata.subtask === undefined ? {} : { subtask: metadata.subtask }),
      });
    }
    for await (const skill of skillsFrom(join(root, "skills"))) {
      skills.set(skill.id, skill);
    }
  }
  const homeSkillNames = new Set(Array.from(skills.values(), (skill) => skill.name));
  const bundledSkillRoot = fileURLToPath(new URL("../skills/", import.meta.url));
  for await (const skill of skillsFrom(bundledSkillRoot)) {
    if (skills.has(skill.id) || homeSkillNames.has(skill.name)) continue;
    skills.set(skill.id, skill);
  }
  const existing = new Set((await context.command.list()).data.map((command) => command.name));
  const registration = await context.skill.transform((editor) => {
    const names = new Set(editor.list().map((entry) => entry.name));
    for (const skill of skills.values()) {
      if (editor.get(skill.id) !== undefined || names.has(skill.name)) continue;
      editor.add(skill);
      names.add(skill.name);
    }
  });
  return {
    commands: Object.fromEntries([...commands].filter(([name]) => !existing.has(name))),
    dispose: registration.dispose,
  };
}
