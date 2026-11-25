import { readFileSync, realpathSync, statSync, type Dirent, type Stats } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "@opencode-ai/sdk";
import type { SkillInfo } from "@opencode/client";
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

type MarkdownFile = { readonly path: string; readonly canonical: string };

const markdownHeader = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

async function markdown(file: MarkdownFile, readHeader = false) {
  let text: string;
  let header: string | undefined;
  try {
    if (readHeader) {
      await using handle = await open(file.canonical, "r");
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096));
      const prefix = markdownHeader.exec(buffer.toString("utf8", 0, bytesRead))?.[0];
      // Without a complete delimiter, a bounded prefix cannot distinguish a header from body.
      if (prefix?.endsWith("\n") === true) header = prefix;
    }
    text = header ?? (await readFile(file.canonical, "utf8"));
  } catch (error) {
    skipUnreadable(file.path, error);
    return undefined;
  }
  const entry = parseMarkdown(file.path, text);
  return entry === undefined ? undefined : { ...entry, headerOnly: header !== undefined };
}

function parseMarkdown(path: string, text: string) {
  const header = markdownHeader.exec(text);
  try {
    const yaml = header?.[1];
    return {
      metadata: frontmatter.parse(yaml === undefined ? {} : (Bun.YAML.parse(yaml) ?? {})),
      content: text.slice(header?.[0].length ?? 0).trim(),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    console.warn("omsago: Skipping Markdown with invalid frontmatter", { path });
    return undefined;
  }
}

type SkillFile = MarkdownFile & { readonly id: Skill.Info["id"] };
type SkillIdentity = Pick<Skill.Info, "id" | "name">;

async function* skillFiles(root: string): AsyncGenerator<SkillFile> {
  for await (const file of markdownFiles(root, (name) => name === "SKILL.md")) {
    yield { ...file, id: Skill.ID.make(relative(root, dirname(file.path)).split(sep).join("/")) };
  }
}

function skillIdentity(file: SkillFile, name: string | undefined): SkillIdentity {
  return { id: file.id, name: Skill.Name.make(name ?? basename(dirname(file.path))) };
}

function skillFrom(file: SkillFile, entry: ReturnType<typeof parseMarkdown>) {
  if (entry === undefined) return undefined;
  const { metadata, content } = entry;
  return Skill.Info.make({
    ...skillIdentity(file, metadata.name),
    path: Skill.Info.fields.path.make(file.canonical),
    content,
    ...(metadata.description === undefined ? {} : { description: metadata.description }),
    ...(metadata.autoinvoke === undefined ? {} : { autoinvoke: metadata.autoinvoke }),
  });
}

type CommandDefinition = NonNullable<Config["command"]>[string];

export interface UserDiscovery {
  readonly skills: readonly SkillInfo[];
  readonly commands: Record<string, CommandDefinition>;
  readonly dispose: Registration["dispose"];
}

export async function registerUserDiscovery(context: Plugin.Context): Promise<UserDiscovery> {
  const commands = new Map<string, CommandDefinition>();
  const homeFiles: SkillFile[] = [];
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
    for await (const file of skillFiles(join(root, "skills"))) {
      homeFiles.push(file);
    }
  }
  const bundledSkillRoot = fileURLToPath(new URL("../skills/", import.meta.url));
  const bundledFiles = await Array.fromAsync(skillFiles(bundledSkillRoot));
  const inventory = (
    await context.skill.list({ location: { directory: context.location.directory } })
  ).data;
  const knownPaths = new Set<string>(inventory.map(({ path }) => path));
  const loaded = new Map<SkillFile, Skill.Info | SkillIdentity | undefined>();
  for (const file of [...homeFiles, ...bundledFiles]) {
    const entry = await markdown(file, knownPaths.has(file.canonical));
    loaded.set(
      file,
      entry?.headerOnly === true
        ? skillIdentity(file, entry.metadata.name)
        : skillFrom(file, entry),
    );
  }
  const existing = new Set((await context.command.list()).data.map((command) => command.name));
  const registration = await context.skill.transform((editor) => {
    const names = new Set(editor.list().map(({ name }) => name));
    const load = (file: SkillFile) => {
      const skill = loaded.get(file);
      if (skill === undefined || "content" in skill) return skill;
      // Keep the identity for home/bundled precedence. Only a collision in this fresh editor
      // can suppress the body; a provider may rename or remove its entry on skill-only reload.
      if (editor.get(skill.id) !== undefined || names.has(skill.name)) return skill;
      let text: string;
      try {
        if (realpathSync(file.path) !== file.canonical || !statSync(file.canonical).isFile())
          return undefined;
        text = readFileSync(file.canonical, "utf8");
      } catch (error) {
        skipUnreadable(file.path, error);
        return undefined;
      }
      const resolved = skillFrom(file, parseMarkdown(file.path, text));
      loaded.set(file, resolved);
      return resolved;
    };
    const skills = new Map<Skill.Info["id"], Skill.Info | SkillIdentity>();
    for (const file of homeFiles) {
      const skill = load(file);
      if (skill !== undefined) skills.set(skill.id, skill);
    }
    const homeSkillNames = new Set(Array.from(skills.values(), (skill) => skill.name));
    for (const file of bundledFiles) {
      const skill = load(file);
      if (skill === undefined || skills.has(skill.id) || homeSkillNames.has(skill.name)) continue;
      skills.set(skill.id, skill);
    }
    for (const skill of skills.values()) {
      if (editor.get(skill.id) !== undefined || names.has(skill.name) || !("content" in skill))
        continue;
      editor.add(skill);
      names.add(skill.name);
    }
  });
  return {
    commands: Object.fromEntries([...commands].filter(([name]) => !existing.has(name))),
    skills: inventory,
    dispose: registration.dispose,
  };
}
