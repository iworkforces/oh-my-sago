import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** Resolve the runtime from the selected public package, including npm's wrapper layout. */
export function omoRuntime(): string {
  const entry = realpathSync(Bun.resolveSync("oh-my-openagent", import.meta.dir));
  return /^export\s+\*\s+from\s+["']oh-my-opencode["']/m.test(readFileSync(entry, "utf8"))
    ? realpathSync(Bun.resolveSync("oh-my-opencode", dirname(entry)))
    : entry;
}

export function omoSkillsRoot(): string {
  const directory = dirname(omoRuntime());
  for (const base of [directory, dirname(directory), dirname(dirname(directory))]) {
    for (const path of [join(base, "skills"), join(base, "packages", "shared-skills", "skills")]) {
      if (existsSync(join(path, "git", "SKILL.md"))) return path;
    }
  }
  throw new Error(`Could not find bundled OmO skills from ${directory}`);
}
