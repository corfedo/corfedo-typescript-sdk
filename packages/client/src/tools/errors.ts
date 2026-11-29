import { type CorfedoError, CorfedoFailure } from "../errors.js";

const credentials = "The consumer must reopen a verified client with valid credentials.";
const continuation = "Restart the traversal; repeat identical arguments when continuing.";
const guidanceByFailure = new Map<CorfedoFailure, string>([
  [CorfedoFailure.AuthenticationRequired, credentials],
  [CorfedoFailure.ReauthorizationRequired, credentials],
  [CorfedoFailure.ConnectionMismatch, credentials],
  [CorfedoFailure.AccessDenied, "The requested scope is not authorized."],
  [CorfedoFailure.ContinuationExpired, continuation],
  [CorfedoFailure.ContinuationInvalid, continuation],
  [
    CorfedoFailure.ReferenceUnavailable,
    "The addressed resource is unavailable; use a repo and path returned by a current search or listing.",
  ],
  [CorfedoFailure.InvalidRequest, "Check the tool arguments and their documented bounds."],
  [CorfedoFailure.RateLimited, "Retry only after the indicated delay."],
]);
const guidanceByServerCode = new Map<string, string>([
  [
    "repository_not_found",
    "No repository with this name is available; use a name from list_repositories or a search result.",
  ],
  ["ambiguous_repository", "Several repositories have this name; use one of the canonical names."],
]);
const candidateGuidance =
  "No repository with this name is available; use one of the candidate names if it is the intended repository, or a name from list_repositories or a search result.";
const defaultGuidance = "The read did not complete. The consumer may retry or investigate using the correlation ID.";
// Failures the model cannot work around: the application must restore credentials or update the SDK.
const consumerFailures = new Set<CorfedoFailure>([
  CorfedoFailure.AuthenticationRequired,
  CorfedoFailure.ReauthorizationRequired,
  CorfedoFailure.ConnectionMismatch,
  CorfedoFailure.ProtocolIncompatible,
]);

export interface CorfedoToolErrorDetails {
  readonly correlationId?: string | undefined;
  /** Seconds to wait before retrying. */
  readonly retryAfter?: number | undefined;
  /**
   * For `ambiguous_repository`, the canonical repository names the repo argument may refer to; for
   * `repository_not_found`, readable repository names that contain its last segment, possibly none.
   */
  readonly candidates?: readonly string[] | undefined;
  /** The application must act (credentials or protocol); the model cannot work around the failure. */
  readonly requiresConsumer?: boolean | undefined;
}

/**
 * A safe tool failure for the model. The message is `"<code>: <guidance>"` with optional
 * candidates, correlation ID and retry delay; it never contains arguments, credentials, raw
 * response bodies or inner errors.
 */
export class CorfedoToolError extends Error {
  readonly code: string;
  readonly guidance: string;
  readonly correlationId: string | undefined;
  readonly retryAfter: number | undefined;
  readonly candidates: readonly string[] | undefined;
  /**
   * The application must act (credentials or protocol); the model cannot work around the failure.
   * Framework adapters let these failures end the agent run where the framework allows it and
   * report all others to the model.
   */
  readonly requiresConsumer: boolean;

  constructor(code: string, guidance: string, details: CorfedoToolErrorDetails = {}) {
    let message = `${code}: ${guidance}`;
    if (details.candidates?.length) message += ` Candidates: ${details.candidates.join(", ")}.`;
    if (details.correlationId !== undefined) message += ` Correlation: ${details.correlationId}.`;
    if (details.retryAfter !== undefined) message += ` Retry after ${details.retryAfter} seconds.`;
    super(message);
    this.name = "CorfedoToolError";
    this.code = code;
    this.guidance = guidance;
    this.correlationId = details.correlationId;
    this.retryAfter = details.retryAfter;
    this.candidates = details.candidates === undefined ? undefined : Object.freeze([...details.candidates]);
    this.requiresConsumer = details.requiresConsumer ?? false;
  }

  /** Maps an SDK failure to its code and fixed guidance. */
  static fromError(error: CorfedoError): CorfedoToolError {
    const guidance =
      error.serverCode === "repository_not_found" && error.candidates?.length
        ? candidateGuidance
        : (guidanceByServerCode.get(error.serverCode ?? "") ?? guidanceByFailure.get(error.failure) ?? defaultGuidance);
    return new CorfedoToolError(error.serverCode ?? error.failure, guidance, {
      correlationId: error.correlationId,
      retryAfter: error.retryAfter,
      candidates: error.candidates,
      requiresConsumer: consumerFailures.has(error.failure),
    });
  }
}

export function invalid(guidance: string): CorfedoToolError {
  return new CorfedoToolError("InvalidArguments", guidance);
}
