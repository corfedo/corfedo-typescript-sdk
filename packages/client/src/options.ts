import type { CorfedoSessionRenewal } from "./auth/session-credential.js";

/** Request deadline and body size bounds of a client. */
export interface CorfedoClientOptions {
  /** Milliseconds for one operation, including credential acquisition and body reading; 1–300,000, default 30,000. */
  readonly requestTimeout?: number;
  /** Request body bound in bytes; at most and by default 256 KiB. */
  readonly maximumRequestBytes?: number;
  /** Success response bound in bytes; at most 64 MiB, default 16 MiB. */
  readonly maximumResponseBytes?: number;
  /** Error response bound in bytes; at most and by default 64 KiB. */
  readonly maximumErrorBytes?: number;
}

/** Options of a client for a human session. */
export interface CorfedoSessionClientOptions extends CorfedoClientOptions {
  /** Renews the session shortly before its access token expires; without it the client ends at expiry. */
  readonly renew?: CorfedoSessionRenewal;
}

export type ClientBounds = Required<CorfedoClientOptions>;

const inRange = (value: number, minimum: number, maximum: number) =>
  Number.isInteger(value) && value >= minimum && value <= maximum;

/** Applies defaults and checks the supported ranges. */
export function resolveOptions(options: CorfedoClientOptions = {}): ClientBounds {
  const bounds: ClientBounds = {
    requestTimeout: options.requestTimeout ?? 30_000,
    maximumRequestBytes: options.maximumRequestBytes ?? 256 * 1024,
    maximumResponseBytes: options.maximumResponseBytes ?? 16 * 1024 * 1024,
    maximumErrorBytes: options.maximumErrorBytes ?? 64 * 1024,
  };
  if (
    !inRange(bounds.requestTimeout, 1, 300_000) ||
    !inRange(bounds.maximumRequestBytes, 1, 256 * 1024) ||
    !inRange(bounds.maximumResponseBytes, 1, 64 * 1024 * 1024) ||
    !inRange(bounds.maximumErrorBytes, 1, 64 * 1024)
  )
    throw new RangeError("Client bounds are outside the supported range.");
  return bounds;
}
