import { CorfedoError, CorfedoFailure } from "../errors.js";
import { type Fetch, withDeadline } from "../http/transport.js";
import type { ClientBounds } from "../options.js";
import { type CorfedoApiKey, privateJwk } from "./api-key.js";
import { bindingMatches, type ConnectionBinding, type Credential, type Lease } from "./binding.js";
import { inspectConnection, verified } from "./connection.js";
import { discover } from "./discovery.js";
import { InMemoryProofKey } from "./dpop.js";
import { OAuthClient, type TokenSet } from "./oauth.js";
import { SharedAttempt } from "./pending.js";

const operation = "authenticateApiKey";
const renewalMilliseconds = 30_000;
const emptyGuid = "00000000-0000-0000-0000-000000000000";

/**
 * Acquires DPoP-bound tokens for one API key.
 *
 * The first acquisition discovers issuer and resource, obtains a token with a client assertion
 * and verifies the connection against the key file. Concurrent callers share one attempt, which
 * runs under its own deadline; a failed attempt caches nothing. Renewal keeps the pinned issuer
 * and resource; a changed binding quarantines the credential.
 */
export class ApiKeyCredential implements Credential {
  readonly #key: CorfedoApiKey;
  readonly #bounds: ClientBounds;
  readonly #fetch: Fetch;
  readonly #attempt = new SharedAttempt();
  #proofKey: InMemoryProofKey | undefined;
  #oauth: OAuthClient | undefined;
  #binding: ConnectionBinding | undefined;
  #tokens: TokenSet | undefined;
  #quarantined = false;

  constructor(key: CorfedoApiKey, bounds: ClientBounds, fetchImpl: Fetch) {
    this.#key = key;
    this.#bounds = bounds;
    this.#fetch = fetchImpl;
  }

  async acquire(signal: AbortSignal): Promise<Lease> {
    if (this.#quarantined) throw new CorfedoError(CorfedoFailure.ReauthorizationRequired, operation);
    if (this.#tokens === undefined || this.#tokens.expiresAt.getTime() <= Date.now() + renewalMilliseconds)
      await this.#attempt.run(
        () =>
          withDeadline(this.#bounds.requestTimeout, operation, undefined, (deadline) =>
            this.#binding === undefined ? this.#connect(deadline) : this.#renew(deadline),
          ),
        signal,
      );
    const tokens = this.#tokens as TokenSet;
    return {
      token: tokens.accessToken,
      binding: this.#binding as ConnectionBinding,
      expiresAt: tokens.expiresAt,
      proofKey: tokens.proofKey,
    };
  }

  async #connect(signal: AbortSignal): Promise<void> {
    const key = this.#key;
    this.#proofKey ??= await InMemoryProofKey.create();
    const identity = await discover(key.apiBaseUri, this.#fetch, this.#bounds.requestTimeout, signal);
    const candidate = new OAuthClient(identity.issuer, key.clientId, identity.resource, {
      assertionKey: privateJwk(key),
      proofKey: this.#proofKey,
      fetch: this.#fetch,
    });
    const acquired = await candidate.clientCredentials(signal);
    const provisional: ConnectionBinding = {
      apiBaseUri: key.apiBaseUri,
      issuer: identity.issuer,
      resource: identity.resource,
      clientId: key.clientId,
      tenantId: emptyGuid,
      actorId: emptyGuid,
      clientConnectionId: emptyGuid,
    };
    const info = await inspectConnection(provisional, acquired, this.#bounds, this.#fetch, signal);
    if (
      info.kind !== "apiKey" ||
      !info.dpopBound ||
      info.clientId !== key.clientId ||
      info.resource !== identity.resource ||
      info.clientConnectionId !== key.clientConnectionId ||
      info.tenantId !== key.tenantId ||
      info.actorId !== key.actorId
    )
      throw new CorfedoError(CorfedoFailure.ConnectionMismatch, "getConnection");
    const tokens = verified(acquired, info);
    signal.throwIfAborted();
    this.#tokens = tokens;
    this.#binding = Object.freeze({
      ...provisional,
      tenantId: info.tenantId,
      actorId: info.actorId,
      clientConnectionId: info.clientConnectionId,
    });
    this.#oauth = candidate;
  }

  async #renew(signal: AbortSignal): Promise<void> {
    const binding = this.#binding as ConnectionBinding;
    const replacement = await (this.#oauth as OAuthClient).clientCredentials(signal);
    const info = await inspectConnection(binding, replacement, this.#bounds, this.#fetch, signal);
    if (!bindingMatches(binding, info)) {
      this.#quarantined = true;
      throw new CorfedoError(CorfedoFailure.ConnectionMismatch, operation);
    }
    this.#tokens = verified(replacement, info);
  }
}
