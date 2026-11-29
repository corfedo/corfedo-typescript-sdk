/** Waits for a promise, or rejects with the caller's abort reason first; the promise keeps running. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** Starts at most one attempt at a time; the slot is cleared when the attempt settles. */
export class SharedAttempt {
  #pending: Promise<void> | undefined;

  run(start: () => Promise<void>, signal: AbortSignal): Promise<void> {
    if (this.#pending === undefined) {
      const attempt = start().finally(() => {
        this.#pending = undefined;
      });
      // Callers that stopped waiting must not leave the rejection unhandled.
      attempt.catch(() => {});
      this.#pending = attempt;
    }
    return untilAborted(this.#pending, signal);
  }
}
