// Recovery inside one AI call: which failures are retried, backoff and the recovery budget.
import { type CorfedoError, CorfedoFailure } from "../errors.js";

/** Recovery and stream timing; tests shorten it. */
export interface AiTiming {
  /** Milliseconds without data, heartbeats included, after which a stream reconnects: twice the contract's 15-second heartbeat maximum. */
  readonly idleTimeout: number;
  /** Milliseconds recovery inside one call keeps retrying after its first consecutive failure. */
  readonly recoveryBudget: number;
  /** The delay in milliseconds before the given consecutive retry. */
  readonly retryDelay: (failures: number) => number;
}

export const defaultTiming: AiTiming = {
  idleTimeout: 30_000,
  recoveryBudget: 30_000,
  retryDelay: (failures) => Math.min(8000, 250 << Math.min(failures, 5)),
};

/** Failures recovery inside one AI call retries. */
export function retryable(failure: CorfedoError): boolean {
  return (
    failure.failure === CorfedoFailure.TransportFailure ||
    failure.failure === CorfedoFailure.ServiceUnavailable ||
    failure.failure === CorfedoFailure.DeadlineExceeded ||
    failure.failure === CorfedoFailure.RateLimited
  );
}

/**
 * Waits before the next attempt of a recovery whose first failure was at `since` (a `performance.now()`
 * time); false once the recovery budget is spent or the server asks to wait beyond it.
 */
export async function backOff(
  timing: AiTiming,
  failure: CorfedoError,
  failures: number,
  since: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const remaining = timing.recoveryBudget - (performance.now() - since);
  if (remaining <= 0) return false;
  const delay =
    failure.retryAfter !== undefined ? failure.retryAfter * 1000 : Math.min(timing.retryDelay(failures), remaining);
  if (delay > remaining) return false;
  await sleep(delay, signal);
  return true;
}

function sleep(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
