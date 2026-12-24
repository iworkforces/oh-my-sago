/**
 * Runs `read` for one caller at a time per key. Callers that come while it runs share the next run,
 * which starts after they asked and so misses nothing written before. A result is never kept.
 */
export function sharedReads<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const running = new Map<string, Promise<T>>();
  const waiting = new Map<string, Promise<T>>();
  const start = (key: string): Promise<T> => {
    waiting.delete(key);
    const started = read(key).finally(() => running.delete(key));
    running.set(key, started);
    return started;
  };
  return (key) => {
    const next = waiting.get(key);
    if (next !== undefined) return next;
    const current = running.get(key);
    if (current === undefined) return start(key);
    const follow = () => start(key);
    const shared = current.then(follow, follow);
    waiting.set(key, shared);
    return shared;
  };
}
