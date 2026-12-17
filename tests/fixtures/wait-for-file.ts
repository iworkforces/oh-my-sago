import { existsSync, type Stats, unwatchFile, watchFile } from "node:fs";
import { raceAbort } from "../../src/client/signal.js";

/** Wait for a fixture marker even when the host cannot deliver directory notifications. */
export async function waitForFile(path: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const found = Promise.withResolvers<void>();
  const changed = (current: Stats) => {
    if (current.isFile()) found.resolve();
  };
  watchFile(path, { interval: 25 }, changed);
  try {
    if (!existsSync(path)) await raceAbort(signal, found.promise);
  } finally {
    unwatchFile(path, changed);
  }
}
