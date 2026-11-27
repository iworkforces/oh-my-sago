import { ErrorName } from "../enums.js";

/** What Effect squashes an interrupt-only cause to. OpenCode 2.4.2 rejects an aborted call with it. */
const interruptMessage = "All fibers interrupted without error";

/**
 * Whether `error` is how work tied to `signal` reports that the signal aborted it: the abort
 * reason, an `AbortError`, or the host's interrupt, recognized by its exact message and name.
 * Any other rejection after an abort is a genuine failure.
 */
export function abortedBy(signal: AbortSignal, error: unknown): boolean {
  return (
    signal.aborted &&
    (error === signal.reason ||
      (error instanceof Error &&
        (error.name === ErrorName.Abort ||
          (error.message === interruptMessage &&
            (error.name === ErrorName.Generic || error.name === ErrorName.Interrupt)))))
  );
}

type Outcome<T> = { readonly value: T } | { readonly error: unknown };

/**
 * Settles like `work` unless `signal` aborts first, then rejects with the abort reason. This stops
 * waiting without interrupting native work. OpenCode 2.4.1's promise hook adapter ignores the
 * native `signal` option and 2.4.2 honors it, so this still bounds the wait on a host that ignores
 * it. Genuine failures from abandoned work are logged, not left unhandled.
 */
export async function raceAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  const outcome = work.then(
    (value): Outcome<T> => ({ value }),
    (error: unknown): Outcome<T> => ({ error }),
  );
  const detach = new AbortController();
  const aborted = new Promise<undefined>((resolve) => {
    const settle = (): void => {
      resolve(undefined);
    };
    if (signal.aborted) settle();
    else signal.addEventListener("abort", settle, { once: true, signal: detach.signal });
  });
  const first = await Promise.race([outcome, aborted]);
  detach.abort();
  if (first === undefined) {
    void outcome.then((late) => {
      if ("error" in late && !abortedBy(signal, late.error))
        console.error("Client bridge work failed after it was abandoned", late.error);
    });
    throw signal.reason;
  }
  if ("error" in first) throw first.error;
  return first.value;
}
