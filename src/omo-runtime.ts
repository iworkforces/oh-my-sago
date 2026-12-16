import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

/** What a wrapper package of OmO's runtime says near its top: it only re-exports the runtime. */
const wrapperExport = /^export\s+\*\s+from\s+["']oh-my-opencode["']/m;

function head(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(4096);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
  } finally {
    closeSync(fd);
  }
}

/** Resolve the runtime from the selected public package, including npm's wrapper layout. */
export function omoRuntime(): string {
  const entry = realpathSync(Bun.resolveSync("oh-my-opencode", import.meta.dir));
  return wrapperExport.test(head(entry))
    ? realpathSync(Bun.resolveSync("oh-my-opencode", dirname(entry)))
    : entry;
}
