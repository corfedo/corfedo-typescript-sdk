// OAuth requests through oauth4webapi with the Corfedo HTTP policy: issuer-origin HTTPS only, no
// redirects or decompression, responses bounded to 256 KiB and no retries. Callers bound the
// whole acquisition with one deadline.
import { webcrypto } from "node:crypto";
import { inspect } from "node:util";
import * as oauth from "oauth4webapi";
import { CorfedoError, CorfedoFailure } from "../errors.js";
import { discard, readBounded } from "../http/bounded-body.js";
import type { Fetch } from "../http/transport.js";
import type { PrivateJwk } from "./api-key.js";
import { createProof, type ProofKey } from "./dpop.js";

const maximumOAuthBytes = 256 * 1024;

const oauthFailures: Record<string, CorfedoFailure> = {
  invalid_grant: CorfedoFailure.ReauthorizationRequired,
  server_error: CorfedoFailure.ServiceUnavailable,
  temporarily_unavailable: CorfedoFailure.ServiceUnavailable,
  access_denied: CorfedoFailure.AccessDenied,
  invalid_client: CorfedoFailure.AuthenticationRequired,
  unauthorized_client: CorfedoFailure.AuthenticationRequired,
  invalid_scope: CorfedoFailure.InvalidRequest,
  invalid_target: CorfedoFailure.InvalidRequest,
};

/** Tokens from one token response. */
export class TokenSet {
  readonly accessToken: string;
  readonly refreshToken: string | undefined;
  readonly expiresAt: Date;
  readonly proofKey: ProofKey | undefined;

  constructor(accessToken: string, refreshToken: string | undefined, expiresAt: Date, proofKey: ProofKey | undefined) {
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.expiresAt = expiresAt;
    this.proofKey = proofKey;
  }

  toString(): string {
    return "[credentials redacted]";
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

function origin(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

/** A fetch restricted to the issuer origin that bounds undecoded responses. */
function issuerPolicy(
  issuer: URL,
  inner: Fetch,
): (url: string, init: oauth.CustomFetchOptions<string, unknown>) => Promise<Response> {
  const expected = origin(issuer);
  return async (url, init) => {
    const target = new URL(url);
    if (
      target.protocol !== "https:" ||
      origin(target) !== expected ||
      target.username ||
      target.password ||
      target.hash
    )
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "oauthEndpoint");
    let response: Response;
    try {
      response = await inner(url, {
        ...(init as RequestInit),
        headers: { ...init.headers, "accept-encoding": "identity" },
        redirect: "manual",
      });
    } catch {
      if (init.signal?.aborted) throw init.signal.reason;
      throw new CorfedoError(CorfedoFailure.TransportFailure, "oauthRequest");
    }
    try {
      if ((response.status >= 300 && response.status < 400) || response.headers.has("content-encoding"))
        throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "oauthResponse");
      let body: Uint8Array;
      try {
        body = await readBounded(response, maximumOAuthBytes, "oauthResponse", init.signal);
      } catch (error) {
        if (init.signal?.aborted) throw init.signal.reason;
        if (error instanceof CorfedoError) throw error;
        throw new CorfedoError(CorfedoFailure.TransportFailure, "oauthResponse");
      }
      return new Response(body, { status: response.status, headers: response.headers });
    } finally {
      await discard(response);
    }
  };
}

export interface OAuthClientOptions {
  /** The API key's private assertion key; absent for public native clients. */
  readonly assertionKey?: PrivateJwk | undefined;
  readonly proofKey?: ProofKey | undefined;
  /** The loopback redirect URI of an authorization-code sign-in. */
  readonly redirectUri?: string | undefined;
  readonly fetch: Fetch;
}

/** OAuth client for one issuer, client and resource. */
export class OAuthClient {
  readonly issuer: string;
  readonly resource: string;
  readonly #client: oauth.Client;
  readonly #proofKey: ProofKey | undefined;
  readonly #assertionKey: PrivateJwk | undefined;
  readonly #redirectUri: string | undefined;
  readonly #fetch: ReturnType<typeof issuerPolicy>;
  #authentication: oauth.ClientAuth | undefined;
  #metadata: oauth.AuthorizationServer | undefined;

  constructor(issuer: string, clientId: string, resource: string, options: OAuthClientOptions) {
    this.issuer = issuer;
    this.resource = resource;
    this.#client = { client_id: clientId };
    this.#proofKey = options.proofKey;
    this.#assertionKey = options.assertionKey;
    this.#redirectUri = options.redirectUri;
    this.#fetch = issuerPolicy(new URL(issuer), options.fetch);
  }

  /** The issuer's discovery metadata; its issuer must equal the discovered issuer. */
  async metadata(signal: AbortSignal): Promise<oauth.AuthorizationServer> {
    if (this.#metadata !== undefined) return this.#metadata;
    const issuer = new URL(this.issuer);
    const metadata = await this.#call("oauthMetadata", async () => {
      const response = await oauth.discoveryRequest(issuer, { [oauth.customFetch]: this.#fetch, signal });
      if (response.status === 502 || response.status === 503 || response.status === 504)
        throw new CorfedoError(CorfedoFailure.ServiceUnavailable, "oauthMetadata", { statusCode: response.status });
      return oauth.processDiscoveryResponse(issuer, response);
    });
    if (metadata.issuer !== this.issuer || typeof metadata.token_endpoint !== "string")
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "oauthMetadata");
    this.#metadata = metadata;
    return metadata;
  }

  async #clientAuthentication(): Promise<oauth.ClientAuth> {
    if (this.#authentication !== undefined) return this.#authentication;
    const jwk = this.#assertionKey;
    if (jwk === undefined) this.#authentication = oauth.None();
    else {
      const key = await webcrypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      this.#authentication = oauth.PrivateKeyJwt(
        { key, kid: jwk.kid },
        {
          [oauth.modifyAssertion]: (header) => {
            header.typ = "client-authentication+jwt";
          },
        },
      );
    }
    return this.#authentication;
  }

  // Maps library and network failures to typed failures; CorfedoErrors and aborts pass through.
  async #call<T>(operation: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof CorfedoError) throw error;
      if (error instanceof oauth.ResponseBodyError)
        throw new CorfedoError(oauthFailures[error.error] ?? CorfedoFailure.ProtocolIncompatible, operation);
      if (error instanceof oauth.WWWAuthenticateChallengeError) {
        const code = error.cause[0]?.parameters.error;
        throw new CorfedoError(
          (code === undefined ? undefined : oauthFailures[code]) ?? CorfedoFailure.ProtocolIncompatible,
          operation,
        );
      }
      if (
        error instanceof oauth.OperationProcessingError ||
        error instanceof oauth.UnsupportedOperationError ||
        error instanceof TypeError ||
        error instanceof SyntaxError
      )
        throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
      throw error;
    }
  }

  async #token(
    operation: string,
    signal: AbortSignal,
    request: (
      metadata: oauth.AuthorizationServer,
      authentication: oauth.ClientAuth,
      options: oauth.TokenEndpointRequestOptions,
    ) => Promise<Response>,
    process: (
      metadata: oauth.AuthorizationServer,
      client: oauth.Client,
      response: Response,
    ) => Promise<oauth.TokenEndpointResponse> = oauth.processGenericTokenEndpointResponse,
  ): Promise<TokenSet> {
    const metadata = await this.metadata(signal);
    const authentication = await this.#clientAuthentication();
    const headers: Record<string, string> = {};
    if (this.#proofKey !== undefined)
      headers.dpop = await createProof(this.#proofKey, "POST", metadata.token_endpoint as string);
    const result = await this.#call(operation, async () => {
      const response = await request(metadata, authentication, {
        [oauth.customFetch]: this.#fetch,
        signal,
        headers,
      });
      if (response.status >= 500)
        throw new CorfedoError(CorfedoFailure.ServiceUnavailable, operation, { statusCode: response.status });
      return process(metadata, this.#client, response);
    });
    const expected = this.#proofKey === undefined ? "bearer" : "dpop";
    const expiresIn = result.expires_in;
    if (result.token_type !== expected || result.access_token === "" || typeof expiresIn !== "number" || expiresIn <= 0)
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "tokenResponse");
    return new TokenSet(
      result.access_token,
      result.refresh_token,
      new Date(Date.now() + expiresIn * 1000),
      this.#proofKey,
    );
  }

  /** API-key acquisition: no scope parameter and no refresh token. */
  async clientCredentials(signal: AbortSignal): Promise<TokenSet> {
    const tokens = await this.#token("authenticateApiKey", signal, (metadata, authentication, options) =>
      oauth.clientCredentialsGrantRequest(metadata, this.#client, authentication, { resource: this.resource }, options),
    );
    if (tokens.refreshToken !== undefined)
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "authenticateApiKey");
    return tokens;
  }

  /** The PKCE S256 authorization request URL for the loopback redirect URI. */
  async authorizationUrl(scopes: readonly string[], codeVerifier: string, state: string, signal: AbortSignal) {
    const metadata = await this.metadata(signal);
    const endpoint = metadata.authorization_endpoint;
    if (typeof endpoint !== "string" || !endpoint.startsWith("https://"))
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "oauthMetadata");
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "oauthMetadata");
    }
    const parameters = url.searchParams;
    parameters.set("response_type", "code");
    parameters.set("client_id", this.#client.client_id);
    parameters.set("redirect_uri", this.#redirectUri as string);
    parameters.set("scope", scopes.join(" "));
    parameters.set("state", state);
    parameters.set("code_challenge", await oauth.calculatePKCECodeChallenge(codeVerifier));
    parameters.set("code_challenge_method", "S256");
    parameters.set("resource", this.resource);
    return url.href;
  }

  /**
   * Exchanges the code of a loopback callback whose state was already checked.
   *
   * The callback is validated by the library (`iss`, `state`, `error`); error responses are
   * typed. A refresh token is required.
   */
  async authorizationCode(callback: URLSearchParams, state: string, codeVerifier: string, signal: AbortSignal) {
    const metadata = await this.metadata(signal);
    let parameters: URLSearchParams;
    try {
      parameters = oauth.validateAuthResponse(metadata, this.#client, callback, state);
    } catch (error) {
      if (error instanceof oauth.AuthorizationResponseError)
        throw new CorfedoError(oauthFailures[error.error] ?? CorfedoFailure.ProtocolIncompatible, "signIn");
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "signIn");
    }
    if (!parameters.get("code")) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "signIn");
    const tokens = await this.#token(
      "signIn",
      signal,
      (metadata, authentication, options) =>
        oauth.authorizationCodeGrantRequest(
          metadata,
          this.#client,
          authentication,
          parameters,
          this.#redirectUri as string,
          codeVerifier,
          { ...options, additionalParameters: { resource: this.resource } },
        ),
      oauth.processAuthorizationCodeResponse,
    );
    if (tokens.refreshToken === undefined) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "signIn");
    return tokens;
  }

  /** One refresh-token grant; the response must carry a refresh token. */
  async refresh(refreshToken: string, signal: AbortSignal): Promise<TokenSet> {
    const tokens = await this.#token("refresh", signal, (metadata, authentication, options) =>
      oauth.refreshTokenGrantRequest(metadata, this.#client, authentication, refreshToken, {
        ...options,
        additionalParameters: { resource: this.resource },
      }),
    );
    if (tokens.refreshToken === undefined) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "refresh");
    return tokens;
  }
}
