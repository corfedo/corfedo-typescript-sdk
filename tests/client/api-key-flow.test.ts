import { CorfedoError, CorfedoFailure } from "@corfedo/client";
import { describe, expect, it, vi } from "vitest";
import {
  apiKeyClient,
  CLIENT_ID,
  CONNECTION,
  connection,
  DISCOVERY,
  form,
  type Handler,
  ISSUER,
  jwtParts,
  keyJson,
  METADATA,
  OTHER_GUID,
  RESOURCE,
  type Recorded,
  rejection,
  response,
  Script,
  TOKEN_ENDPOINT,
  verifyEs256,
} from "./fixtures.js";

const AUTHENTICATION = "/api/v1/authentication";
const CONNECTION_PATH = "/api/v1/connection";
const REPOSITORIES = "/api/v1/repositories";
const WELL_KNOWN = "/.well-known/openid-configuration";

const token = (overrides: Record<string, unknown> = {}) => ({
  access_token: "service-token",
  expires_in: 3600,
  token_type: "DPoP",
  ...overrides,
});

function serviceApi(
  script: Script,
  info: () => Record<string, unknown> = () => connection({ kind: "apiKey", dpopBound: true }),
) {
  script.route("GET", "acme.corfedo.example", CONNECTION_PATH, () => response(info()));
  script.route("GET", "acme.corfedo.example", REPOSITORIES, () => response({ repositories: [] }));
}

function issuer(script: Script, handler: Handler = () => response(token())) {
  script.route("POST", "acme.corfedo.example", "/connect/token", handler);
}

const order = (script: Script) => script.requests.map((request) => request.url.pathname.split("/").at(-1));

async function failure(promise: Promise<unknown>): Promise<CorfedoError> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(CorfedoError);
  return error as CorfedoError;
}

describe("API-key authentication", () => {
  it("discovers, authenticates with an assertion and verifies the connection", async () => {
    const key = keyJson();
    const script = new Script();
    serviceApi(script);
    issuer(script);
    const client = apiKeyClient(script, key.text);
    expect(script.requests).toEqual([]);
    const info = await client.connection.get();
    await client.repositories.list();
    expect(info.clientConnectionId).toBe(CONNECTION);
    expect(order(script)).toEqual([
      "authentication",
      "openid-configuration",
      "token",
      "connection",
      "connection",
      "repositories",
    ]);
    const [discovery, metadata, tokenRequest, verification, , listing] = script.requests as Recorded[];
    expect(discovery?.headers.has("authorization")).toBe(false);
    expect(metadata?.headers.has("authorization")).toBe(false);

    const body = form(tokenRequest as Recorded);
    expect(body.grant_type).toBe("client_credentials");
    expect(body.resource).toBe(RESOURCE);
    expect(body.client_id).toBe(CLIENT_ID);
    expect(body.client_assertion_type).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    expect(Object.keys(body).sort()).toEqual([
      "client_assertion",
      "client_assertion_type",
      "client_id",
      "grant_type",
      "resource",
    ]);
    expect(tokenRequest?.headers.has("authorization")).toBe(false);
    const [header, claims] = await verifyEs256(key.publicJwk, body.client_assertion as string);
    expect(header).toMatchObject({ typ: "client-authentication+jwt", alg: "ES256", kid: key.document.key.kid });
    expect(claims.iss).toBe(CLIENT_ID);
    expect(claims.sub).toBe(CLIENT_ID);
    expect(claims.aud).toBe(ISSUER);
    expect((claims.exp as number) - (claims.iat as number)).toBe(60);

    const proofToken = tokenRequest?.headers.get("dpop") as string;
    const proofJwk = jwtParts(proofToken)[0].jwk as { x: string; y: string };
    const [proofHeader, proof] = await verifyEs256(proofJwk, proofToken);
    expect(proofHeader.typ).toBe("dpop+jwt");
    expect(proof.htm).toBe("POST");
    expect(proof.htu).toBe(TOKEN_ENDPOINT);
    expect(proof.ath).toBeUndefined();
    expect(proofJwk.x).not.toBe(key.document.key.x);

    for (const request of [verification, listing] as Recorded[]) {
      expect(request.headers.get("authorization")).toBe("DPoP service-token");
      const [apiHeader, apiProof] = jwtParts(request.headers.get("dpop") as string);
      expect(apiHeader.jwk).toEqual(proofHeader.jwk);
      expect(apiProof.ath).toBeDefined();
    }
    expect(listing?.url.search).toBe("?limit=25");
  });

  it("signs a fresh assertion for every client", async () => {
    const { text } = keyJson();
    const identifiers = new Set<unknown>();
    for (let index = 0; index < 3; index++) {
      const script = new Script();
      serviceApi(script);
      issuer(script, (request) => {
        identifiers.add(jwtParts(form(request).client_assertion as string)[1].jti);
        return response(token());
      });
      await apiKeyClient(script, text).repositories.list();
    }
    expect(identifiers.size).toBe(3);
  });

  it.each([
    token({ token_type: "Bearer" }),
    token({ token_type: undefined }),
    token({ refresh_token: "unexpected" }),
    token({ expires_in: undefined }),
    token({ expires_in: 0 }),
    token({ access_token: "" }),
    token({ access_token: undefined }),
    [token()],
  ])("requires DPoP-bound tokens without refresh (%j)", async (document) => {
    const script = new Script();
    serviceApi(script);
    issuer(script, () => response(document));
    expect((await failure(apiKeyClient(script).repositories.list())).failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(script.count("/connection")).toBe(0);
  });

  it.each([
    { kind: "interactive" },
    { kind: "interactive", dpopBound: false },
    { clientId: "another-client" },
    { resource: "https://acme.corfedo.example/another-resource" },
    { clientConnectionId: OTHER_GUID },
    { tenantId: OTHER_GUID },
    { actorId: OTHER_GUID },
  ])("requires every connection field to match the key file (%j)", async (overrides) => {
    const script = new Script();
    serviceApi(script, () => connection({ kind: "apiKey", dpopBound: true }, overrides));
    issuer(script);
    expect((await failure(apiKeyClient(script).repositories.list())).failure).toBe(CorfedoFailure.ConnectionMismatch);
    expect(script.count("/repositories")).toBe(0);
  });

  it("shares one first attempt between concurrent operations", async () => {
    const script = new Script();
    serviceApi(script);
    issuer(script);
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => {};
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    script.route("GET", "acme.corfedo.example", AUTHENTICATION, async () => {
      started();
      await released;
      return response(DISCOVERY);
    });
    const client = apiKeyClient(script);
    const first = client.repositories.list();
    await began;
    const second = client.repositories.list();
    release();
    await Promise.all([first, second]);
    await client.repositories.list();
    expect(order(script)).toEqual([
      "authentication",
      "openid-configuration",
      "token",
      "connection",
      "repositories",
      "repositories",
      "repositories",
    ]);
  });

  it.each([
    ["discovery", CorfedoFailure.ServiceUnavailable],
    ["metadata", CorfedoFailure.ProtocolIncompatible],
    ["invalid_client", CorfedoFailure.AuthenticationRequired],
    ["client", CorfedoFailure.ConnectionMismatch],
    ["resource", CorfedoFailure.ConnectionMismatch],
    ["expired", CorfedoFailure.AuthenticationRequired],
  ])("caches nothing after a failed first attempt (%s)", async (fault, expected) => {
    let failed = false;
    const once =
      (faulty: () => Response, normal: () => Response): Handler =>
      () => {
        if (failed) return normal();
        failed = true;
        return faulty();
      };
    const script = new Script();
    serviceApi(script);
    issuer(script);
    const healthy = connection({ kind: "apiKey", dpopBound: true });
    if (fault === "discovery")
      script.route(
        "GET",
        "acme.corfedo.example",
        AUTHENTICATION,
        once(
          () => response({}, 503),
          () => response(DISCOVERY),
        ),
      );
    else if (fault === "metadata")
      script.route(
        "GET",
        "acme.corfedo.example",
        WELL_KNOWN,
        once(
          () => response({ issuer: "https://other.example/" }),
          () => response(METADATA),
        ),
      );
    else if (fault === "invalid_client")
      issuer(
        script,
        once(
          () => response({ error: "invalid_client" }, 400),
          () => response(token()),
        ),
      );
    else {
      const changed = {
        client: { clientId: "wrong" },
        resource: { resource: "https://wrong.example/" },
        expired: { expiresAt: new Date(Date.now() - 60_000).toISOString() },
      }[fault as "client" | "resource" | "expired"];
      script.route(
        "GET",
        "acme.corfedo.example",
        CONNECTION_PATH,
        once(
          () => response({ ...healthy, ...changed }),
          () => response(healthy),
        ),
      );
    }
    const client = apiKeyClient(script);
    expect((await failure(client.repositories.list())).failure).toBe(expected);
    await client.repositories.list();
    expect(failed).toBe(true);
    expect(script.count("/authentication")).toBe(2);
    expect(script.count("/token")).toBe(fault === "discovery" || fault === "metadata" ? 1 : 2);
    expect(script.count("/repositories")).toBe(1);
  });

  it("renews with the pinned issuer and re-verifies", async () => {
    const script = new Script();
    serviceApi(script);
    issuer(script, () => response(token({ expires_in: 10 })));
    const client = apiKeyClient(script);
    for (let index = 0; index < 3; index++) await client.repositories.list();
    expect(script.count("/authentication")).toBe(1);
    expect(script.count("/openid-configuration")).toBe(1);
    expect(script.count("/token")).toBe(3);
    expect(script.count("/connection")).toBe(3);
  });

  it("reuses tokens until thirty seconds before expiry", async () => {
    const script = new Script();
    serviceApi(script);
    issuer(script, () => response(token({ expires_in: 31 })));
    const client = apiKeyClient(script);
    await client.repositories.list();
    await client.repositories.list();
    expect(script.count("/token")).toBe(1);
  });

  it("bounds the token by the connection expiry", async () => {
    const script = new Script();
    serviceApi(script, () => connection({ kind: "apiKey", dpopBound: true, expiresAt: new Date(Date.now() + 20_000) }));
    issuer(script);
    const client = apiKeyClient(script);
    await client.repositories.list();
    await client.repositories.list();
    expect(script.count("/token")).toBe(2);
  });

  it("quarantines the client when renewal changes the binding", async () => {
    const script = new Script();
    let inspections = 0;
    serviceApi(script, () =>
      connection({ kind: "apiKey", dpopBound: true }, ++inspections > 1 ? { clientConnectionId: OTHER_GUID } : {}),
    );
    issuer(script, () => response(token({ expires_in: 1 })));
    const client = apiKeyClient(script);
    await client.repositories.list();
    expect((await failure(client.repositories.list())).failure).toBe(CorfedoFailure.ConnectionMismatch);
    const sent = script.requests.length;
    for (let index = 0; index < 2; index++)
      expect((await failure(client.repositories.list())).failure).toBe(CorfedoFailure.ReauthorizationRequired);
    expect(script.requests.length).toBe(sent);
  });

  it.each([
    { issuer: ISSUER, token_endpoint: "https://elsewhere.example/connect/token" },
    { issuer: ISSUER, token_endpoint: "http://acme.corfedo.example/connect/token" },
    { issuer: ISSUER, token_endpoint: "https://acme.corfedo.example:8443/connect/token" },
    { issuer: ISSUER, token_endpoint: "https://user@acme.corfedo.example/connect/token" },
    { issuer: "https://acme.corfedo.example", token_endpoint: TOKEN_ENDPOINT },
    { issuer: ISSUER },
  ])("keeps OAuth traffic on the issuer origin (%j)", async (metadata) => {
    const script = new Script();
    serviceApi(script);
    issuer(script);
    script.route("GET", "acme.corfedo.example", WELL_KNOWN, () => response(metadata));
    expect((await failure(apiKeyClient(script).repositories.list())).failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(script.count("/token")).toBe(0);
  });

  it.each([
    { issuer: "http://acme.corfedo.example/", resource: RESOURCE },
    { issuer: ISSUER, resource: "https://acme.corfedo.example/r?x=1" },
    { issuer: ISSUER },
    { issuer: ISSUER, resource: 5 },
  ])("rejects insecure or incomplete discovery (%j)", async (discovered) => {
    const script = new Script();
    script.route("GET", "acme.corfedo.example", AUTHENTICATION, () => response(discovered));
    const error = await failure(apiKeyClient(script).repositories.list());
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(error.operationId).toBe("discoverAuthentication");
    expect(script.count("/openid-configuration")).toBe(0);
  });

  it.each([
    [404, {}, CorfedoFailure.ProtocolIncompatible],
    [502, {}, CorfedoFailure.ServiceUnavailable],
    [302, { location: "https://elsewhere.example/" }, CorfedoFailure.ProtocolIncompatible],
    [200, { "content-type": "text/html" }, CorfedoFailure.ProtocolIncompatible],
    [200, { "content-encoding": "gzip" }, CorfedoFailure.ProtocolIncompatible],
  ])("checks discovery responses (%i %j)", async (status, headers, expected) => {
    const script = new Script();
    script.route("GET", "acme.corfedo.example", AUTHENTICATION, () =>
      response({ issuer: ISSUER, resource: RESOURCE }, status, headers),
    );
    expect((await failure(apiKeyClient(script).repositories.list())).failure).toBe(expected);
  });

  const encoder = new TextEncoder();
  it.each([
    [
      () => response(token(), 302, { location: "https://acme.corfedo.example/elsewhere" }),
      CorfedoFailure.ProtocolIncompatible,
    ],
    [() => response(token(), 200, { "content-encoding": "gzip" }), CorfedoFailure.ProtocolIncompatible],
    [() => response(token({ padding: "x".repeat(256 * 1024) })), CorfedoFailure.ResponseTooLarge],
    [() => response({ error: "invalid_grant" }, 400), CorfedoFailure.ReauthorizationRequired],
    [() => response({ error: "invalid_target" }, 400), CorfedoFailure.InvalidRequest],
    [() => response({ error: "unknown" }, 400), CorfedoFailure.ProtocolIncompatible],
    [() => response({ error: "temporarily_unavailable" }, 503), CorfedoFailure.ServiceUnavailable],
    [() => response(undefined, 500, {}, encoder.encode("<html>")), CorfedoFailure.ServiceUnavailable],
    [() => response(undefined, 429, {}, encoder.encode("<html>")), CorfedoFailure.ProtocolIncompatible],
    [() => response(undefined, 200, {}, encoder.encode("not json")), CorfedoFailure.ProtocolIncompatible],
    [
      () => response({ error: "invalid_client" }, 401, { "www-authenticate": 'Bearer error="invalid_client"' }),
      CorfedoFailure.AuthenticationRequired,
    ],
  ])("bounds and types token endpoint responses (%#)", async (build, expected) => {
    const script = new Script();
    serviceApi(script);
    issuer(script, build);
    expect((await failure(apiKeyClient(script).repositories.list())).failure).toBe(expected);
    expect(script.count("/token")).toBe(1);
    expect(script.count("/connection")).toBe(0);
  });

  it("accepts token responses up to the bound", async () => {
    const script = new Script();
    serviceApi(script);
    issuer(script, () => response(token({ padding: "x".repeat(255 * 1024) })));
    await apiKeyClient(script).repositories.list();
  });

  it("types OAuth network failures", async () => {
    const script = new Script();
    serviceApi(script);
    issuer(script, () => {
      throw new TypeError("fetch failed");
    });
    expect((await failure(apiKeyClient(script).repositories.list())).failure).toBe(CorfedoFailure.TransportFailure);
  });

  it.each([
    ["GET", "acme.corfedo.example", AUTHENTICATION],
    ["GET", "acme.corfedo.example", WELL_KNOWN],
    ["POST", "acme.corfedo.example", "/connect/token"],
    ["GET", "acme.corfedo.example", CONNECTION_PATH],
  ])("covers the acquisition with one deadline (%s %s%s)", async (method, host, path) => {
    const script = new Script();
    serviceApi(script);
    issuer(script);
    script.route(method, host, path, () => new Promise<Response>(() => {}));
    const error = await failure(apiKeyClient(script, undefined, { requestTimeout: 100 }).repositories.list());
    expect(error.failure).toBe(CorfedoFailure.DeadlineExceeded);
  });

  it("lets a waiter finish the attempt a cancelled caller started", async () => {
    const script = new Script();
    serviceApi(script);
    issuer(script);
    let started: () => void = () => {};
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    script.route("GET", "acme.corfedo.example", AUTHENTICATION, async () => {
      started();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return response(DISCOVERY);
    });
    const client = apiKeyClient(script);
    const controller = new AbortController();
    const first = rejection(client.repositories.list({}, { signal: controller.signal }));
    await began;
    const waiter = client.repositories.list();
    const reason = new Error("caller stopped");
    controller.abort(reason);
    expect(await first).toBe(reason);
    await waiter;
    expect(script.count("/authentication")).toBe(1);
    expect(script.count("/token")).toBe(1);
  });

  it("warns when the workspace has moved", async () => {
    const moved = "https://renamed.corfedo.example/";
    const script = new Script();
    script.route("GET", "acme.corfedo.example", AUTHENTICATION, () => response({ ...DISCOVERY, issuer: moved }));
    script.route("GET", "renamed.corfedo.example", WELL_KNOWN, () =>
      response({ issuer: moved, token_endpoint: `${moved}connect/token` }),
    );
    script.route("POST", "renamed.corfedo.example", "/connect/token", () => response(token()));
    serviceApi(script);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      await apiKeyClient(script).repositories.list();
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`now at ${moved}`), {
        code: "CORFEDO_WORKSPACE_MOVED",
      });
    } finally {
      warn.mockRestore();
    }
    expect(script.count("/repositories")).toBe(1);
  });
});
