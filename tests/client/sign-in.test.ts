import { createHash } from "node:crypto";
import { CorfedoAuthentication, CorfedoError, CorfedoFailure, InMemoryProofKey } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import type { CorfedoCredentials } from "../../packages/client/src/auth/credentials.js";
import { type HumanAuthenticationOptions, refresh, signIn, verify } from "../../packages/client/src/auth/sign-in.js";
import {
  ACTOR,
  AUTHORIZATION_ENDPOINT,
  BASE,
  BINDING,
  CLIENT_ID,
  connection,
  form,
  ISSUER,
  jwtParts,
  METADATA,
  OTHER_GUID,
  RESOURCE,
  type Recorded,
  rejection,
  response,
  Script,
  session,
  TENANT,
  TOKEN_ENDPOINT,
  verifyEs256,
} from "./fixtures.js";

type Callback = (request: Record<string, string>) => Record<string, string>;

function humanTokens(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    access_token: "opaque-human",
    refresh_token: "synthetic-refresh",
    expires_in: 3600,
    token_type: "DPoP",
    ...overrides,
  };
  for (const [name, value] of Object.entries(body)) if (value === undefined) delete body[name];
  return body;
}

const granted: Callback = (request) => ({ code: "synthetic-code", state: request.state as string, iss: ISSUER });

/** Plays the system browser: checks the authorization request and calls the loopback callback. */
class Browser {
  authorization: Record<string, string> = {};
  readonly statuses: number[] = [];
  readonly #callback: Callback;
  readonly #extra: Record<string, string>[];

  constructor(callback: Callback = granted, extra: Record<string, string>[] = []) {
    this.#callback = callback;
    this.#extra = extra;
  }

  readonly open = async (url: string): Promise<void> => {
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(AUTHORIZATION_ENDPOINT);
    const names = [...parsed.searchParams.keys()];
    expect(new Set(names).size).toBe(names.length);
    this.authorization = Object.fromEntries(parsed.searchParams);
    const redirect = this.authorization.redirect_uri as string;
    for (const parameters of this.#extra)
      this.statuses.push((await fetch(`${redirect}?${new URLSearchParams(parameters)}`)).status);
    const result = await fetch(`${redirect}?${new URLSearchParams(this.#callback(this.authorization))}`);
    this.statuses.push(result.status);
  };
}

function peer(
  script: Script,
  token?: (request: Recorded) => Response,
  info: Record<string, unknown> = connection({ dpopBound: true }),
): Recorded[] {
  const requests: Recorded[] = [];
  script.route("POST", "acme.corfedo.example", "/connect/token", (request) => {
    requests.push(request);
    return token ? token(request) : response(humanTokens());
  });
  script.route("GET", "acme.corfedo.example", "/api/v1/connection", () => response(info));
  return requests;
}

function options(browser: Browser, overrides: Partial<HumanAuthenticationOptions> = {}): HumanAuthenticationOptions {
  return { apiBaseUri: BASE, clientId: CLIENT_ID, tenantId: TENANT, openBrowser: browser.open, ...overrides };
}

const challenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

async function failureOf(promise: Promise<unknown>): Promise<CorfedoError> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(CorfedoError);
  return error as CorfedoError;
}

describe("sign-in", () => {
  it("uses PKCE, DPoP and a dynamic loopback port", async () => {
    const script = new Script();
    const tokens = peer(script);
    const browser = new Browser();
    const credentials = await signIn(options(browser), undefined, undefined, script.fetch);
    expect(credentials.binding).toEqual(BINDING);
    expect(credentials.accessToken).toBe("opaque-human");
    expect(credentials.refreshToken).toBe("synthetic-refresh");
    expect(credentials.proofKey).toBeInstanceOf(InMemoryProofKey);
    expect(browser.statuses).toEqual([200]);

    const request = browser.authorization;
    expect(request.response_type).toBe("code");
    expect(request.client_id).toBe(CLIENT_ID);
    expect(request.code_challenge_method).toBe("S256");
    expect(request.resource).toBe(RESOURCE);
    expect(request.scope?.split(" ")).toEqual([
      "corfedo:repositories:code:read",
      "corfedo:repositories:dependencies:read",
      "offline_access",
    ]);
    const redirect = new URL(request.redirect_uri as string);
    expect([redirect.protocol, redirect.hostname, redirect.pathname]).toEqual([
      "http:",
      "localhost",
      "/corfedo/callback",
    ]);
    expect(Number(redirect.port)).toBeGreaterThan(0);
    expect((request.state as string).length).toBeGreaterThanOrEqual(32);

    expect(tokens).toHaveLength(1);
    const tokenRequest = tokens[0] as Recorded;
    const body = form(tokenRequest);
    expect(body.grant_type).toBe("authorization_code");
    expect(body.code).toBe("synthetic-code");
    expect(body.redirect_uri).toBe(request.redirect_uri);
    expect(body.resource).toBe(RESOURCE);
    expect(body.client_id).toBe(CLIENT_ID);
    expect(body).not.toHaveProperty("client_secret");
    expect(body).not.toHaveProperty("client_assertion");
    expect(challenge(body.code_verifier as string)).toBe(request.code_challenge);
    expect((body.code_verifier as string).length).toBeGreaterThanOrEqual(43);
    expect((body.code_verifier as string).length).toBeLessThanOrEqual(128);
    const proof = tokenRequest.headers.get("dpop") as string;
    const jwk = jwtParts(proof)[0].jwk as Record<string, string>;
    const [, claims] = await verifyEs256(jwk, proof);
    expect(claims.htm).toBe("POST");
    expect(claims.htu).toBe(TOKEN_ENDPOINT);
    expect(claims).not.toHaveProperty("ath");
    expect(jwk).toEqual({ ...credentials.proofKey?.publicJwk });
    expect(script.requests.at(-1)?.headers.get("authorization")).toBe("DPoP opaque-human");
  });

  it("defaults to the Corfedo SDK document and uses a supplied proof key", async () => {
    const script = new Script();
    peer(script, undefined, connection({ dpopBound: true }, { clientId: "https://clients.corfedo.ai/sdk.json" }));
    const key = await InMemoryProofKey.create();
    const browser = new Browser();
    const credentials = await signIn(
      { apiBaseUri: BASE, proofKey: key, openBrowser: browser.open },
      undefined,
      undefined,
      script.fetch,
    );
    expect(browser.authorization.client_id).toBe("https://clients.corfedo.ai/sdk.json");
    expect(credentials.binding.clientId).toBe("https://clients.corfedo.ai/sdk.json");
    expect(credentials.proofKey).toBe(key);
  });

  it("ignores requests with another state", async () => {
    const script = new Script();
    const tokens = peer(script);
    const browser = new Browser(granted, [{ code: "stolen", state: "wrong" }, { error: "access_denied" }]);
    await signIn(options(browser), undefined, undefined, script.fetch);
    expect(browser.statuses).toEqual([400, 400, 200]);
    expect(form(tokens[0] as Recorded).code).toBe("synthetic-code");
  });

  it("answers other paths and methods with 404", async () => {
    const script = new Script();
    peer(script);
    const statuses: number[] = [];
    const open = async (url: string) => {
      const request = Object.fromEntries(new URL(url).searchParams);
      const redirect = new URL(request.redirect_uri as string);
      statuses.push((await fetch(`http://localhost:${redirect.port}/other`)).status);
      statuses.push((await fetch(redirect, { method: "POST", body: "x" })).status);
      const query = new URLSearchParams({ code: "c", state: request.state as string, iss: ISSUER });
      statuses.push((await fetch(`${redirect}?${query}`)).status);
    };
    await signIn(options(new Browser(), { openBrowser: open }), undefined, undefined, script.fetch);
    expect(statuses).toEqual([404, 404, 200]);
  });

  const callbackErrors: [string, Callback, CorfedoFailure][] = [
    ["access_denied", (r) => ({ error: "access_denied", state: r.state as string }), CorfedoFailure.AccessDenied],
    ["server_error", (r) => ({ error: "server_error", state: r.state as string }), CorfedoFailure.ServiceUnavailable],
    ["unknown error", (r) => ({ error: "unknown", state: r.state as string }), CorfedoFailure.ProtocolIncompatible],
    ["missing code", (r) => ({ state: r.state as string, iss: ISSUER }), CorfedoFailure.ProtocolIncompatible],
    [
      "other issuer",
      (r) => ({ code: "c", state: r.state as string, iss: "https://other.example/" }),
      CorfedoFailure.ProtocolIncompatible,
    ],
  ];

  it.each(callbackErrors)("types the callback error %s and sends no token request", async (_, callback, expected) => {
    const script = new Script();
    const tokens = peer(script);
    const error = await failureOf(signIn(options(new Browser(callback)), undefined, undefined, script.fetch));
    expect(error.failure).toBe(expected);
    expect(error.operationId).toBe("signIn");
    expect(tokens).toEqual([]);
  });

  it("requires iss when the issuer advertises it", async () => {
    const script = new Script();
    const tokens = peer(script);
    script.route("GET", "acme.corfedo.example", "/.well-known/openid-configuration", () =>
      response({ ...METADATA, authorization_response_iss_parameter_supported: true }),
    );
    const browser = new Browser((r) => ({ code: "c", state: r.state as string }));
    const error = await failureOf(signIn(options(browser), undefined, undefined, script.fetch));
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(tokens).toEqual([]);
  });

  it.each([
    [humanTokens({ refresh_token: undefined }), CorfedoFailure.ProtocolIncompatible],
    [humanTokens({ token_type: "Bearer" }), CorfedoFailure.ProtocolIncompatible],
    [{ error: "invalid_grant" }, CorfedoFailure.ReauthorizationRequired],
  ])("needs a DPoP-bound refreshable session (%o)", async (body, expected) => {
    const script = new Script();
    peer(script, () => response(body, "error" in body ? 400 : 200));
    const error = await failureOf(signIn(options(new Browser()), undefined, undefined, script.fetch));
    expect(error.failure).toBe(expected);
  });

  it.each([
    [{ tenantId: OTHER_GUID }, {}],
    [{ actorId: OTHER_GUID }, {}],
    [{}, { clientId: "another" }],
    [{}, { resource: "https://acme.corfedo.example/other" }],
  ])("checks identity constraints (%o, %o)", async (constraints, info) => {
    const script = new Script();
    peer(script, undefined, connection({ dpopBound: true }, info));
    const error = await failureOf(signIn(options(new Browser(), constraints), undefined, undefined, script.fetch));
    expect(error.failure).toBe(CorfedoFailure.ConnectionMismatch);
  });

  it("accepts an expected actor", async () => {
    const script = new Script();
    peer(script);
    const credentials = await signIn(
      options(new Browser(), { actorId: ACTOR.toUpperCase() }),
      undefined,
      undefined,
      script.fetch,
    );
    expect(credentials.binding.actorId).toBe(ACTOR);
  });

  it("has one deadline and honors cancellation", async () => {
    const script = new Script();
    peer(script);
    const never = async () => {};
    const error = await failureOf(
      signIn(options(new Browser(), { openBrowser: never }), undefined, undefined, script.fetch, 200),
    );
    expect(error.failure).toBe(CorfedoFailure.DeadlineExceeded);

    const controller = new AbortController();
    const pending = signIn(
      options(new Browser(), { openBrowser: never }),
      undefined,
      { signal: controller.signal },
      script.fetch,
    );
    setTimeout(() => controller.abort(new Error("caller stopped")), 100);
    const cancelled = await rejection(pending);
    expect(cancelled).toBeInstanceOf(Error);
    expect(cancelled).not.toBeInstanceOf(CorfedoError);
    expect((cancelled as Error).message).toBe("caller stopped");
  });

  it("closes the loopback listener after sign-in", async () => {
    const script = new Script();
    peer(script);
    const browser = new Browser();
    await signIn(options(browser), undefined, undefined, script.fetch);
    await expect(fetch(browser.authorization.redirect_uri as string)).rejects.toThrow();
  });

  it("requests the security, AI and context scopes only when asked", async () => {
    const script = new Script();
    peer(script);
    const browser = new Browser();
    const scopes = [
      "corfedo:repositories:security:read",
      "corfedo:ai:invoke",
      "corfedo:tenant:contexts:read",
      "corfedo:tenant:contexts:write",
      "corfedo:tenant:workspace-contexts:write",
      "offline_access",
    ];
    await signIn({ ...options(browser), scopes }, undefined, undefined, script.fetch);
    expect(browser.authorization.scope?.split(" ")).toEqual(scopes);
  });

  it.each<Partial<HumanAuthenticationOptions>>([
    { redirectUri: "http://localhost:8080/corfedo/callback" },
    { redirectUri: "https://localhost/corfedo/callback" },
    { redirectUri: "http://127.0.0.1/corfedo/callback" },
    { redirectUri: "http://localhost/" },
    { redirectUri: "http://localhost/corfedo/callback?x=1" },
    { redirectUri: "http://localhost/corfedo%2Fcallback" },
    { redirectUri: "http://user@localhost/corfedo/callback" },
    { scopes: ["corfedo:repositories:code:read"] },
    { scopes: ["offline_access"] },
    { scopes: ["openid", "offline_access", "corfedo:repositories:code:read"] },
    { scopes: ["offline_access", "corfedo:ai:admin"] },
    { scopes: ["offline_access", "corfedo:repositories:code:read", "corfedo:repositories:metadata:read"] },
    { tenantId: "00000000-0000-0000-0000-000000000000" },
    { actorId: "00000000-0000-0000-0000-000000000000" },
    { tenantId: "not-a-guid" },
    { clientId: " " },
    { clientId: "https://clients.example/app.json\n" },
    { clientId: "https://clients.example/\u0085app.json" },
    { apiBaseUri: "http://acme.corfedo.example/" },
  ])("validates options before I/O (%o)", async (overrides) => {
    const script = new Script();
    await expect(signIn({ apiBaseUri: BASE, ...overrides }, undefined, undefined, script.fetch)).rejects.toThrow(
      TypeError,
    );
    expect(script.requests).toEqual([]);
  });
});

function stored(overrides: Partial<ConstructorParameters<typeof CorfedoCredentials>[0]> = {}) {
  return session({
    accessToken: "expired-access",
    expiresAt: new Date(Date.now() - 60_000),
    refreshToken: "old-refresh",
    ...overrides,
  });
}

describe("refresh", () => {
  it.each([false, true])("returns replacements without API inspection (bound %s)", async (bound) => {
    const script = new Script();
    const key = bound ? await InMemoryProofKey.create() : undefined;
    const initial = stored({ proofKey: key });
    const requests = peer(script, (request) => {
      expect(form(request)).toEqual({
        grant_type: "refresh_token",
        refresh_token: "old-refresh",
        resource: RESOURCE,
        client_id: CLIENT_ID,
      });
      expect(request.headers.has("dpop")).toBe(bound);
      return response(
        humanTokens({
          access_token: "replacement-access",
          refresh_token: "replacement-refresh",
          token_type: bound ? "DPoP" : "Bearer",
        }),
      );
    });
    const replacement = await refresh(initial, undefined, undefined, script.fetch);
    expect(replacement.binding).toEqual(initial.binding);
    expect([replacement.accessToken, replacement.refreshToken]).toEqual(["replacement-access", "replacement-refresh"]);
    expect(replacement.expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(replacement.proofKey).toBe(key);
    expect(initial.refreshToken).toBe("old-refresh");
    expect(requests).toHaveLength(1);
    expect(script.count("/connection")).toBe(0);
  });

  it.each([
    [
      () => response(humanTokens({ refresh_token: undefined, token_type: "Bearer" })),
      CorfedoFailure.ProtocolIncompatible,
    ],
    [() => response({ error: "invalid_grant" }, 400), CorfedoFailure.ReauthorizationRequired],
    [() => response({ error: "temporarily_unavailable" }, 503), CorfedoFailure.ServiceUnavailable],
  ])("types failed refreshes and does not retry them", async (build, expected) => {
    const script = new Script();
    const requests = peer(script, build);
    const error = await failureOf(refresh(stored(), undefined, undefined, script.fetch));
    expect(error.failure).toBe(expected);
    expect(requests).toHaveLength(1);
  });

  it("requires reauthorization without a refresh token", async () => {
    const script = new Script();
    const error = await failureOf(refresh(stored({ refreshToken: undefined }), undefined, undefined, script.fetch));
    expect(error.failure).toBe(CorfedoFailure.ReauthorizationRequired);
    expect(script.requests).toEqual([]);
  });
});

describe("verify", () => {
  it("bounds expiry and rejects every mismatch", async () => {
    let script = new Script();
    const expires = new Date(Date.now() + 30 * 60_000);
    script.route("GET", "acme.corfedo.example", "/api/v1/connection", () =>
      response(connection({ expiresAt: expires })),
    );
    const supplied = stored({ accessToken: "consumer-token", expiresAt: new Date(Date.now() + 86_400_000) });
    const result = await verify(supplied, undefined, undefined, script.fetch);
    expect(result.binding).toEqual(BINDING);
    expect(Math.abs(result.expiresAt.getTime() - expires.getTime())).toBeLessThan(1000);
    expect(script.requests[0]?.headers.get("authorization")).toBe("Bearer consumer-token");
    for (const changed of [
      { tenantId: OTHER_GUID },
      { actorId: OTHER_GUID },
      { clientConnectionId: OTHER_GUID },
      { clientId: "another-client" },
      { resource: "https://acme.corfedo.example/another-resource" },
    ]) {
      script = new Script();
      script.route("GET", "acme.corfedo.example", "/api/v1/connection", () => response(connection({}, changed)));
      const error = await failureOf(verify(supplied, undefined, undefined, script.fetch));
      expect(error.failure).toBe(CorfedoFailure.ConnectionMismatch);
    }
  });

  it("requires complete bindings for verify and refresh", async () => {
    for (const binding of [
      { ...BINDING, tenantId: "00000000-0000-0000-0000-000000000000" },
      { ...BINDING, clientId: "" },
    ]) {
      await expect(CorfedoAuthentication.verify(stored({ binding }))).rejects.toThrow(TypeError);
      await expect(CorfedoAuthentication.refresh(stored({ binding }), {})).rejects.toThrow(TypeError);
    }
  });

  it("is a frozen object of functions", () => {
    expect(Object.isFrozen(CorfedoAuthentication)).toBe(true);
    expect(Object.keys(CorfedoAuthentication).sort()).toEqual(["discover", "refresh", "signIn", "verify"]);
  });
});
