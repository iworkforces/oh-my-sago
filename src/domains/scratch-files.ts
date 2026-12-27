import { readFile, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Where `path` leads through symlinks. What does not exist yet is taken as given. */
async function destination(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    // Links that lead back to themselves: an edit fails there and changes nothing.
    if (error instanceof Error && "code" in error && error.code === "ELOOP") return path;
    const parent = await destination(dirname(path));
    // An edit through a link whose file is missing creates that file.
    const link = await readlink(path).catch(() => undefined);
    return link === undefined ? join(parent, basename(path)) : destination(resolve(parent, link));
  }
}

/** The git directory in use at `directory`, when that is the root of a clone or a worktree. */
async function gitDirectory(directory: string): Promise<string | undefined> {
  const git = await realpath(join(directory, ".git")).catch(() => undefined);
  if (git === undefined) return undefined;
  // A worktree has a file there, which names its own directory inside the repository.
  const text = await readFile(git, "utf8").catch(() => "");
  const [, linked] = /^gitdir: (.+)$/m.exec(text) ?? [];
  return linked === undefined ? git : destination(resolve(directory, linked));
}

/**
 * Why an edit of `file` would change more than one file of those `holds` names, if it would: a
 * symlink leads out of there, it is a directory, or it is in a git worktree whose repository is kept
 * elsewhere.
 */
export async function reachesOutside(
  file: string,
  holds: (path: string) => boolean,
): Promise<string | undefined> {
  const target = await destination(file);
  if (!holds(target)) return `it leads to \`${target}\``;
  // OpenCode checks the removal of a worktree as an edit of its directory. That deletes whatever is
  // in there, which may be another project's worktree.
  const found = await stat(target).catch(() => undefined);
  if (found?.isDirectory() === true) return "it is a directory";
  for (let directory = dirname(target); holds(directory); directory = dirname(directory)) {
    const repository = await gitDirectory(directory);
    if (repository !== undefined)
      return holds(repository) ? undefined : `it is in a git worktree kept by \`${repository}\``;
  }
  return undefined;
}
