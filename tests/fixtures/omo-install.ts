import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { omoRuntime } from "../../src/omo-runtime.js";

export { omoRuntime };

export function omoSkillsRoot(): string {
  const directory = dirname(omoRuntime());
  for (const base of [directory, dirname(directory), dirname(dirname(directory))]) {
    for (const path of [join(base, "skills"), join(base, "packages", "shared-skills", "skills")]) {
      if (existsSync(join(path, "git", "SKILL.md"))) return path;
    }
  }
  throw new Error(`Could not find bundled OmO skills from ${directory}`);
}
