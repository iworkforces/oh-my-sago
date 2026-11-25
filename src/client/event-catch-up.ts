import type { SessionInfo, SessionMessageInfo } from "@opencode/client";

type Records = readonly SessionMessageInfo[] | undefined;
type Read = { readonly session: SessionInfo } & (
  | { readonly records: Records }
  | { readonly error: unknown }
);

/** Retain at most one window of snapshots, even if the first read or legacy hook stalls. */
export async function* catchUpReads(
  sessions: Iterable<SessionInfo>,
  read: (session: SessionInfo) => Promise<Records>,
  signal: AbortSignal,
): AsyncGenerator<Read> {
  const pending: Promise<Read>[] = [];
  for (const session of sessions) {
    signal.throwIfAborted();
    // Observe rejection immediately, not when ordered delivery finally reaches this ID.
    pending.push(
      read(session).then(
        (records) => ({ session, records }),
        (error: unknown) => ({ session, error }),
      ),
    );
    if (pending.length === 4) {
      yield* pending;
      pending.length = 0;
    }
  }
  yield* pending;
}
