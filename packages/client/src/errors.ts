import type { ApiSpendingLimit } from "./generated/models.js";

/** Failure categories of Corfedo operations. */
export const CorfedoFailure = {
  AuthenticationRequired: "AuthenticationRequired",
  ReauthorizationRequired: "ReauthorizationRequired",
  ConnectionMismatch: "ConnectionMismatch",
  AccessDenied: "AccessDenied",
  InvalidRequest: "InvalidRequest",
  ReferenceUnavailable: "ReferenceUnavailable",
  ContinuationInvalid: "ContinuationInvalid",
  ContinuationExpired: "ContinuationExpired",
  RateLimited: "RateLimited",
  ServiceUnavailable: "ServiceUnavailable",
  TransportFailure: "TransportFailure",
  DeadlineExceeded: "DeadlineExceeded",
  ProtocolIncompatible: "ProtocolIncompatible",
  ResponseTooLarge: "ResponseTooLarge",
  RequestTooLarge: "RequestTooLarge",
  PaginationLimitReached: "PaginationLimitReached",
  /**
   * The request conflicts with the conversation's or the workspace's current state; `serverCode` names it:
   * `conversation_busy`, `client_message_conflict`, `other_source` or `profile_unavailable`.
   */
  Conflict: "Conflict",
  /** A monthly AI spending limit is reached; `spendingLimit` says which and when it resets. */
  SpendingLimitReached: "SpendingLimitReached",
  /** An AI run's stream failed; `serverCode` carries the stream's error code. */
  StreamFailed: "StreamFailed",
} as const;
export type CorfedoFailure = (typeof CorfedoFailure)[keyof typeof CorfedoFailure];

export interface CorfedoErrorDetails {
  readonly statusCode?: number | undefined;
  readonly serverCode?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly retryAfter?: number | undefined;
  readonly candidates?: readonly string[] | undefined;
  readonly scope?: string | undefined;
  readonly spendingLimit?: ApiSpendingLimit | undefined;
}

/**
 * A failed Corfedo operation. The message is fixed text; server messages, request bodies and
 * credentials are never included.
 */
export class CorfedoError extends Error {
  readonly failure: CorfedoFailure;
  readonly operationId: string;
  readonly statusCode: number | undefined;
  /** A recognized public error code returned by the server. */
  readonly serverCode: string | undefined;
  readonly correlationId: string | undefined;
  /** Seconds to wait before retrying, from Retry-After or the error body. */
  readonly retryAfter: number | undefined;
  /**
   * For `ambiguous_repository`, the authorized canonical repository names the request may refer to; for
   * `repository_not_found`, readable repository names that contain the requested name's last segment, possibly none.
   */
  readonly candidates: readonly string[] | undefined;
  /** For `missing_scope`, the scope the credential lacks: sign in again with it, or use an API key that has it. */
  readonly scope: string | undefined;
  /** For `SpendingLimitReached`, the limit that is reached and when it resets. */
  readonly spendingLimit: ApiSpendingLimit | undefined;

  constructor(failure: CorfedoFailure, operationId: string, details: CorfedoErrorDetails = {}) {
    super(`Corfedo operation failed: ${failure}.`);
    this.name = "CorfedoError";
    this.failure = failure;
    this.operationId = operationId;
    this.statusCode = details.statusCode;
    this.serverCode = details.serverCode;
    this.correlationId = details.correlationId;
    this.retryAfter = details.retryAfter;
    this.candidates = details.candidates;
    this.scope = details.scope;
    this.spendingLimit = details.spendingLimit;
  }
}

/** Records the error that caused a failure as the standard, non-enumerable `cause`. */
export function withCause(error: CorfedoError, cause: unknown): CorfedoError {
  Object.defineProperty(error, "cause", { value: cause, writable: true, configurable: true });
  return error;
}
