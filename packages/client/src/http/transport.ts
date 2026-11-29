// Bounded API transport: fixed base URL, credential leases, typed failures and no retries.
import type { ConnectionBinding, Credential, Lease } from "../auth/binding.js";
import { sameBinding } from "../auth/binding.js";
import { createProof } from "../auth/dpop.js";
import { WireError } from "../codec.js";
import { CorfedoError, CorfedoFailure } from "../errors.js";
import type { SchemaTypes } from "../generated/models.js";
import type { ClientBounds } from "../options.js";
import { readJson, type SchemaName, writeJson } from "../wire.js";
import { discard, readBounded } from "./bounded-body.js";
import { validateBase } from "./endpoint-policy.js";

export type Fetch = typeof fetch;

/** An operation's text form and the coverage state sent with it, when the operation has one. */
export interface ApiText {
  readonly text: string;
  readonly coverage: string | undefined;
}

const coverageHeader = "x-corfedo-coverage";
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const guidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const tokenPattern = /^[\x21-\x7e]+$/;
const digits = /^[0-9]+$/;
// IMF-fixdate (RFC 9110), the preferred HTTP date format.
const httpDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const maximumRetrySeconds = 86_400;
const gatewayStatuses = new Set([502, 503, 504]);
// The server ends a wait at the credential's expiry, at most after the maximum stream lifetime.
const maximumWaitMilliseconds = 8 * 3_600_000;
const waitMarginMilliseconds = 30_000;

// Failures for a repository name the platform cannot resolve uniquely carry the names it suggests.
const repositoryNameCodes = new Set(["ambiguous_repository", "repository_not_found"]);
const failures = new Map<string, CorfedoFailure>([
  ["401 unauthenticated", CorfedoFailure.AuthenticationRequired],
  ["403 permission_denied", CorfedoFailure.AccessDenied],
  ["403 missing_scope", CorfedoFailure.AccessDenied],
  ["404 not_found", CorfedoFailure.ReferenceUnavailable],
  ["404 repository_not_found", CorfedoFailure.ReferenceUnavailable],
  ["410 continuation_expired", CorfedoFailure.ContinuationExpired],
  ["409 conflict", CorfedoFailure.InvalidRequest],
  ["409 revision_changed", CorfedoFailure.InvalidRequest],
  ["409 already_exists", CorfedoFailure.InvalidRequest],
  ["429 resource_exhausted", CorfedoFailure.RateLimited],
  ["503 unavailable", CorfedoFailure.ServiceUnavailable],
  ["504 deadline_exceeded", CorfedoFailure.DeadlineExceeded],
  ["400 ambiguous_repository", CorfedoFailure.InvalidRequest],
  ["500 internal", CorfedoFailure.ServiceUnavailable],
  ["409 limit_exceeded", CorfedoFailure.SpendingLimitReached],
]);
for (const code of ["conversation_busy", "client_message_conflict", "other_source", "profile_unavailable"])
  failures.set(`409 ${code}`, CorfedoFailure.Conflict);
for (const status of [400, 413, 415])
  for (const code of ["invalid_argument", "invalid_host", "https_required"])
    failures.set(`${status} ${code}`, CorfedoFailure.InvalidRequest);

export interface CallOptions {
  /** Cancels the call; the call rejects with the signal's reason. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Runs `action` under the caller's signal and a deadline. Caller cancellation rejects with the
 * signal's reason; the deadline rejects with `DeadlineExceeded`.
 */
export async function withDeadline<T>(
  timeout: number,
  operation: string,
  caller: AbortSignal | undefined,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  caller?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeout);
  const signal = caller === undefined ? deadline : AbortSignal.any([caller, deadline]);
  try {
    const result = await action(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (caller?.aborted) throw caller.reason;
    if (deadline.aborted && !(error instanceof CorfedoError))
      throw new CorfedoError(CorfedoFailure.DeadlineExceeded, operation);
    throw error;
  }
}

/**
 * A deadline that can be moved or cleared while a request runs. Caller cancellation keeps the
 * signal's reason.
 */
class Deadline {
  readonly #controller = new AbortController();
  readonly signal: AbortSignal;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(caller: AbortSignal | undefined, milliseconds: number) {
    caller?.throwIfAborted();
    this.signal = caller === undefined ? this.#controller.signal : AbortSignal.any([caller, this.#controller.signal]);
    this.reset(milliseconds);
  }

  get expired(): boolean {
    return this.#controller.signal.aborted;
  }

  /** Moves the deadline to `milliseconds` from now; `undefined` clears it. */
  reset(milliseconds: number | undefined): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (milliseconds === undefined || this.expired) return;
    const timer = setTimeout(() => this.#controller.abort(new DOMException("Deadline", "TimeoutError")), milliseconds);
    (timer as { unref?: () => void }).unref?.();
    this.#timer = timer;
  }
}

/** Fetches through `fetch`; network failures are `TransportFailure`, aborts keep the signal's reason. */
export async function send(fetchImpl: Fetch, url: string, init: RequestInit, operation: string): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, redirect: "manual" });
  } catch (error) {
    if (init.signal?.aborted) throw init.signal.reason;
    if (error instanceof CorfedoError) throw error;
    throw new CorfedoError(CorfedoFailure.TransportFailure, operation);
  }
}

/** Reads a bounded body; aborts keep the signal's reason, other stream failures are `TransportFailure`. */
export async function readBody(response: Response, limit: number, operation: string, signal: AbortSignal) {
  try {
    return await readBounded(response, limit, operation, signal);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error instanceof CorfedoError) throw error;
    throw new CorfedoError(CorfedoFailure.TransportFailure, operation);
  }
}

export function mediaType(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function correlation(response: Response): string | undefined {
  // Headers joins repeated values with ", ", which the GUID pattern rejects.
  const value = response.headers.get("x-correlation-id");
  return value !== null && guidPattern.test(value) ? value.toLowerCase() : undefined;
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (value === undefined) return undefined;
  let delay: number;
  if (digits.test(value)) delay = Number(value);
  else if (httpDate.test(value)) delay = (Date.parse(value) - Date.now()) / 1000;
  else return undefined;
  if (Number.isNaN(delay)) return undefined;
  return Math.min(Math.max(delay, 0), maximumRetrySeconds);
}

type Validate<T> = (value: T) => void;
type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** Serializes a request body of a schema within `limit` bytes; failures are typed. */
export function serialize<Q extends SchemaName>(type: Q, request: SchemaTypes[Q], limit: number, operation: string) {
  let body: Uint8Array;
  try {
    body = writeJson(type, request);
  } catch (error) {
    if (error instanceof WireError || error instanceof TypeError || error instanceof RangeError)
      throw new CorfedoError(CorfedoFailure.InvalidRequest, operation);
    throw error;
  }
  if (body.byteLength > limit) throw new CorfedoError(CorfedoFailure.RequestTooLarge, operation);
  return body;
}

/** Sends API requests for one client. Each lease must carry the binding pinned by the first request. */
export class ApiTransport {
  readonly #base: string;
  readonly #credential: Credential;
  readonly #bounds: ClientBounds;
  readonly #fetch: Fetch;
  #binding: ConnectionBinding | undefined;
  #closed = false;

  constructor(apiBaseUri: string, credential: Credential, bounds: ClientBounds, fetchImpl: Fetch) {
    validateBase(apiBaseUri);
    this.#base = apiBaseUri;
    this.#credential = credential;
    this.#bounds = bounds;
    this.#fetch = fetchImpl;
  }

  /** Rejects later requests; requests already sent complete normally. */
  close(): void {
    this.#closed = true;
  }

  /** The client's request bounds. */
  get bounds(): ClientBounds {
    return this.#bounds;
  }

  get<R extends SchemaName>(
    path: string,
    operation: string,
    responseType: R,
    options: CallOptions = {},
    validate?: Validate<SchemaTypes[R]>,
  ): Promise<SchemaTypes[R]> {
    return this.#call("GET", path, operation, undefined, responseType, options.signal, false, validate);
  }

  async post<Q extends SchemaName, R extends SchemaName>(
    path: string,
    operation: string,
    requestType: Q,
    request: SchemaTypes[Q],
    responseType: R,
    options: CallOptions = {},
    validate?: Validate<SchemaTypes[R]>,
  ): Promise<SchemaTypes[R]> {
    options.signal?.throwIfAborted();
    const body = serialize(requestType, request, this.#bounds.maximumRequestBytes, operation);
    return this.#call("POST", path, operation, body, responseType, options.signal, false, validate);
  }

  /** Sends a JSON request and reads the JSON response of the operation's success `status`. */
  async send<Q extends SchemaName, R extends SchemaName>(
    method: "POST" | "PATCH",
    path: string,
    operation: string,
    requestType: Q,
    request: SchemaTypes[Q],
    responseType: R,
    status: 200 | 201,
    options: CallOptions = {},
  ): Promise<SchemaTypes[R]> {
    options.signal?.throwIfAborted();
    const body = serialize(requestType, request, this.#bounds.maximumRequestBytes, operation);
    return this.#call(method, path, operation, body, responseType, options.signal, false, undefined, status);
  }

  /**
   * Asks for the operation's text form: UTF-8 `text/plain`, with the coverage state the server
   * sends with it. Failures stay typed because the server answers them as JSON.
   */
  async text<Q extends SchemaName>(
    method: "GET" | "POST",
    path: string,
    operation: string,
    request: { readonly type: Q; readonly value: SchemaTypes[Q] } | undefined,
    options: CallOptions = {},
  ): Promise<ApiText> {
    options.signal?.throwIfAborted();
    const body =
      request === undefined
        ? undefined
        : serialize(request.type, request.value, this.#bounds.maximumRequestBytes, operation);
    return this.#within(operation, options.signal, async (deadline) => {
      const response = await this.#open(method, path, operation, body, "text/plain", deadline, false);
      try {
        const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(response.headers.get("content-type") ?? "")?.[1];
        if (response.status !== 200 || (charset !== undefined && charset.toLowerCase() !== "utf-8"))
          throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode: response.status });
        const data = await readBody(response, this.#bounds.maximumResponseBytes, operation, deadline.signal);
        let text: string;
        try {
          text = strictUtf8.decode(data);
        } catch {
          throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
        }
        // Headers joins repeated values with ", ", which no coverage label matches.
        return { text, coverage: response.headers.get(coverageHeader) ?? undefined };
      } finally {
        await discard(response);
      }
    });
  }

  /**
   * Posts a request the server answers when its wait ends: when the work ends, or at the latest
   * when the credential's admitted lifetime ends. The deadline is therefore that lifetime plus a
   * margin instead of the request timeout.
   */
  postAndWait<R extends SchemaName>(
    path: string,
    operation: string,
    body: Uint8Array,
    responseType: R,
    options: CallOptions = {},
    validate?: Validate<SchemaTypes[R]>,
  ): Promise<SchemaTypes[R]> {
    return this.#call("POST", path, operation, body, responseType, options.signal, true, validate);
  }

  /** Posts a request without a body. */
  postEmpty<R extends SchemaName>(
    path: string,
    operation: string,
    responseType: R,
    options: CallOptions = {},
  ): Promise<SchemaTypes[R]> {
    return this.#call("POST", path, operation, undefined, responseType, options.signal, false, undefined);
  }

  /** Sends a DELETE that the server answers with 204. */
  async delete(path: string, operation: string, options: CallOptions = {}): Promise<void> {
    await this.#within(operation, options.signal, async (deadline) => {
      const response = await this.#open("DELETE", path, operation, undefined, "application/json", deadline, false);
      await discard(response);
    });
  }

  /**
   * Opens a server-sent event stream within the request timeout. Reading it is bounded only by the
   * caller's signal and the reader's idle timeout.
   */
  openEvents(
    method: "GET" | "POST",
    path: string,
    operation: string,
    body: Uint8Array | undefined,
    signal?: AbortSignal,
  ) {
    return this.#within(operation, signal, async (deadline) => {
      const response = await this.#open(method, path, operation, body, "text/event-stream", deadline, false);
      deadline.reset(undefined);
      return response;
    });
  }

  #call<R extends SchemaName>(
    method: Method,
    path: string,
    operation: string,
    body: Uint8Array | undefined,
    responseType: R,
    caller: AbortSignal | undefined,
    wait: boolean,
    validate: Validate<SchemaTypes[R]> | undefined,
    status = 200,
  ): Promise<SchemaTypes[R]> {
    return this.#within(operation, caller, async (deadline) => {
      const response = await this.#open(method, path, operation, body, "application/json", deadline, wait);
      try {
        if (response.status !== status)
          throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode: response.status });
        const data = await readBody(response, this.#bounds.maximumResponseBytes, operation, deadline.signal);
        const result = readJson(responseType, data);
        validate?.(result);
        return result;
      } catch (error) {
        if (error instanceof WireError) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
        throw error;
      } finally {
        await discard(response);
      }
    });
  }

  // Runs `action` under the caller's signal and the request timeout; the deadline is DeadlineExceeded.
  async #within<T>(operation: string, caller: AbortSignal | undefined, action: (deadline: Deadline) => Promise<T>) {
    const deadline = new Deadline(caller, this.#bounds.requestTimeout);
    try {
      const result = await action(deadline);
      deadline.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (caller?.aborted) throw caller.reason;
      if (deadline.expired && !(error instanceof CorfedoError))
        throw new CorfedoError(CorfedoFailure.DeadlineExceeded, operation);
      throw error;
    } finally {
      if (!deadline.signal.aborted) deadline.reset(undefined);
    }
  }

  // Sends the request and returns a successful response; a failure response becomes its typed error.
  // A wait's deadline moves to the credential's remaining lifetime once the credential is known.
  async #open(
    method: Method,
    path: string,
    operation: string,
    body: Uint8Array | undefined,
    accept: string,
    deadline: Deadline,
    wait: boolean,
  ): Promise<Response> {
    if (this.#closed) throw new Error("The Corfedo client is closed.");
    const signal = deadline.signal;
    const target = this.#base + path;
    const lease = await this.#credential.acquire(signal);
    signal.throwIfAborted();
    if (lease.expiresAt.getTime() <= Date.now() || !tokenPattern.test(lease.token))
      throw new CorfedoError(CorfedoFailure.AuthenticationRequired, operation);
    this.#binding ??= lease.binding;
    if (lease.binding.apiBaseUri !== this.#base || !sameBinding(lease.binding, this.#binding))
      throw new CorfedoError(CorfedoFailure.ConnectionMismatch, operation);
    if (wait) deadline.reset(this.#waitTimeout(lease));
    const headers: Record<string, string> = { accept, "accept-encoding": "identity" };
    if (lease.proofKey === undefined) headers.authorization = `Bearer ${lease.token}`;
    else {
      headers.authorization = `DPoP ${lease.token}`;
      headers.dpop = await createProof(lease.proofKey, method, target, lease.token);
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    const init: RequestInit = { method, headers, signal };
    if (body !== undefined) init.body = body;
    const response = await send(this.#fetch, target, init, operation);
    try {
      await this.#check(response, method, operation, accept, signal);
      return response;
    } catch (error) {
      await discard(response);
      throw error;
    }
  }

  #waitTimeout(lease: Lease): number {
    const remaining = lease.expiresAt.getTime() - Date.now();
    return Math.min(Math.max(remaining, this.#bounds.requestTimeout), maximumWaitMilliseconds) + waitMarginMilliseconds;
  }

  // Accepts 200 or 201 with the requested media type, or 204 for a DELETE; anything else throws its typed failure.
  async #check(response: Response, method: Method, operation: string, accept: string, signal: AbortSignal) {
    const status = response.status;
    if (status >= 300 && status < 400)
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode: status });
    const correlationId = correlation(response);
    let retry = retryAfter(response);
    // A gateway status without a valid Corfedo error comes from a proxy in front of the API, for example while a replica restarts.
    const gateway = gatewayStatuses.has(status);
    const unrecognized = () =>
      gateway
        ? new CorfedoError(CorfedoFailure.ServiceUnavailable, operation, {
            statusCode: status,
            correlationId,
            retryAfter: retry,
          })
        : new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode: status, correlationId });
    if (status === 204 && method === "DELETE") return;
    if (status === 200 || status === 201) {
      if (mediaType(response) !== accept || response.headers.has("content-encoding"))
        throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode: status, correlationId });
      return;
    }
    if (mediaType(response) !== "application/json" || response.headers.has("content-encoding")) throw unrecognized();
    const data = await readBody(response, this.#bounds.maximumErrorBytes, operation, signal);
    let error: SchemaTypes["ApiFailure"];
    try {
      error = readJson("ApiFailure", data);
    } catch (failure) {
      if (gateway && failure instanceof WireError) throw unrecognized();
      if (failure instanceof WireError) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
      throw failure;
    }
    const failure = failures.get(`${status} ${error.code}`) ?? CorfedoFailure.ProtocolIncompatible;
    if (
      !guidPattern.test(error.correlationId) ||
      (correlationId !== undefined && correlationId !== error.correlationId.toLowerCase()) ||
      (error.retryAfterSeconds !== null && error.retryAfterSeconds < 0)
    )
      throw gateway
        ? unrecognized()
        : new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode: status });
    if (retry === undefined && error.retryAfterSeconds !== null)
      retry = Math.min(error.retryAfterSeconds, maximumRetrySeconds);
    if (failure === CorfedoFailure.SpendingLimitReached && error.limit === null)
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode: status });
    // Only recognized public codes are exposed; server message text is never surfaced.
    throw new CorfedoError(failure, operation, {
      statusCode: status,
      serverCode: failure === CorfedoFailure.ProtocolIncompatible ? undefined : error.code,
      correlationId: error.correlationId.toLowerCase(),
      retryAfter: retry,
      candidates: repositoryNameCodes.has(error.code) ? Object.freeze([...(error.candidates ?? [])]) : undefined,
      scope: error.code === "missing_scope" ? (error.scope ?? undefined) : undefined,
      spendingLimit: failure === CorfedoFailure.SpendingLimitReached ? (error.limit ?? undefined) : undefined,
    });
  }
}
