import { CorfedoError, CorfedoFailure, withCause } from "../errors.js";
import type { Fetch } from "../http/transport.js";
import type { ClientBounds } from "../options.js";
import { bindingMatches, type Credential, type Lease, sameBinding } from "./binding.js";
import { inspectConnection, verified } from "./connection.js";
import { CorfedoCredentials, validateSession } from "./credentials.js";
import { TokenSet } from "./oauth.js";
import { SharedAttempt, untilAborted } from "./pending.js";

/**
 * Replaces a human session's credentials shortly before its access token expires.
 *
 * It receives the credentials the client uses now and a signal that aborts at the request
 * deadline. The consumer owns the session: under its own lock it returns a replacement another
 * process already stored, or refreshes with `CorfedoAuthentication.refresh`, stores the
 * replacement and returns it. A refresh rotates the refresh token, so an interrupted one must not
 * be repeated blindly. The client invokes it once at a time; if it rejects before the deadline,
 * the client fails that and every later operation with `ReauthorizationRequired` whose `cause` is
 * the rejection.
 */
export type CorfedoSessionRenewal = (current: CorfedoCredentials, signal: AbortSignal) => Promise<CorfedoCredentials>;

const operation = "renewSession";
const renewalMilliseconds = 30_000;

/**
 * Verifies a supplied session on first use and pins its binding.
 *
 * Without a renewal callback the session ends at the access token's expiry. Concurrent callers
 * share one verification or renewal. A failed renewal fails the client, so no retry replays a
 * refresh whose outcome is unknown; a renewal that outlives the deadline is not cached.
 */
export class SessionCredential implements Credential {
  readonly #bounds: ClientBounds;
  readonly #fetch: Fetch;
  readonly #renew: CorfedoSessionRenewal | undefined;
  readonly #attempt = new SharedAttempt();
  #session: CorfedoCredentials;
  #tokens: TokenSet | undefined;
  #failure: CorfedoError | undefined;

  constructor(
    session: CorfedoCredentials,
    bounds: ClientBounds,
    fetchImpl: Fetch,
    renew: CorfedoSessionRenewal | undefined,
  ) {
    validateSession(session);
    this.#session = session;
    this.#bounds = bounds;
    this.#fetch = fetchImpl;
    this.#renew = renew;
  }

  async acquire(signal: AbortSignal): Promise<Lease> {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#expiring() || this.#tokens === undefined)
      await this.#attempt.run(async () => {
        if (this.#expiring()) await this.#renewSession();
        else if (this.#tokens === undefined) this.#tokens = await this.#verify(this.#session);
      }, signal);
    const tokens = this.#tokens as TokenSet;
    if (tokens.expiresAt.getTime() <= Date.now())
      throw new CorfedoError(CorfedoFailure.AuthenticationRequired, "getConnection");
    return {
      token: tokens.accessToken,
      binding: this.#session.binding,
      expiresAt: tokens.expiresAt,
      proofKey: this.#session.proofKey,
    };
  }

  #expiring(): boolean {
    const expiresAt = this.#tokens?.expiresAt ?? this.#session.expiresAt;
    return this.#renew !== undefined && expiresAt.getTime() <= Date.now() + renewalMilliseconds;
  }

  async #renewSession(): Promise<void> {
    const renew = this.#renew as CorfedoSessionRenewal;
    const session = this.#session;
    const tokens = this.#tokens;
    const current =
      tokens === undefined
        ? session
        : new CorfedoCredentials({ ...session, accessToken: tokens.accessToken, expiresAt: tokens.expiresAt });
    const deadline = AbortSignal.timeout(this.#bounds.requestTimeout);
    let replacement: CorfedoCredentials;
    try {
      replacement = await untilAborted(
        Promise.resolve().then(() => renew(current, deadline)),
        deadline,
      );
      if (!(replacement instanceof CorfedoCredentials))
        throw new TypeError("A session renewal returns CorfedoCredentials.");
      validateSession(replacement);
    } catch (error) {
      if (deadline.aborted) throw new CorfedoError(CorfedoFailure.DeadlineExceeded, operation);
      this.#failure = withCause(new CorfedoError(CorfedoFailure.ReauthorizationRequired, operation), error);
      throw this.#failure;
    }
    if (!sameBinding(replacement.binding, session.binding)) {
      this.#failure = new CorfedoError(CorfedoFailure.ConnectionMismatch, operation);
      throw this.#failure;
    }
    // A verification that fails transiently is repeated on the next acquisition without renewing again.
    this.#session = replacement;
    this.#tokens = undefined;
    this.#tokens = await this.#verify(replacement);
  }

  async #verify(session: CorfedoCredentials): Promise<TokenSet> {
    const supplied = new TokenSet(session.accessToken, session.refreshToken, session.expiresAt, session.proofKey);
    const info = await inspectConnection(session.binding, supplied, this.#bounds, this.#fetch, undefined);
    if (!bindingMatches(session.binding, info)) {
      this.#failure = new CorfedoError(CorfedoFailure.ConnectionMismatch, "getConnection");
      throw this.#failure;
    }
    return verified(supplied, info);
  }
}
