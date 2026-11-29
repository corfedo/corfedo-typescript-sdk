import { CorfedoError, CorfedoFailure, InMemoryProofKey } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import type { Lease } from "../../packages/client/src/auth/binding.js";
import { ApiTransport } from "../../packages/client/src/http/transport.js";
import { resolveOptions } from "../../packages/client/src/options.js";
import {
  BASE,
  BINDING,
  CORRELATION,
  chunks,
  connection,
  failure,
  fixedClient,
  fixedCredential,
  type Handler,
  rejection,
  response,
  Script,
  verifyEs256,
} from "./fixtures.js";

const CONNECTION_ROUTE = "/api/v1/connection";
const encoder = new TextEncoder();

function connectionClient(script: Script, handler: Handler, options = {}) {
  script.route("GET", "acme.corfedo.example", CONNECTION_ROUTE, handler);
  return fixedClient(script, options);
}

async function fail(script: Script, handler: Handler, options = {}): Promise<CorfedoError> {
  const error = await rejection(connectionClient(script, handler, options).connection.get());
  expect(error).toBeInstanceOf(CorfedoError);
  return error as CorfedoError;
}

describe("error mapping", () => {
  it.each([
    [401, "unauthenticated", CorfedoFailure.AuthenticationRequired],
    [403, "permission_denied", CorfedoFailure.AccessDenied],
    [404, "not_found", CorfedoFailure.ReferenceUnavailable],
    [404, "repository_not_found", CorfedoFailure.ReferenceUnavailable],
    [410, "continuation_expired", CorfedoFailure.ContinuationExpired],
    [409, "conflict", CorfedoFailure.InvalidRequest],
    [409, "revision_changed", CorfedoFailure.InvalidRequest],
    [409, "already_exists", CorfedoFailure.InvalidRequest],
    [429, "resource_exhausted", CorfedoFailure.RateLimited],
    [503, "unavailable", CorfedoFailure.ServiceUnavailable],
    [500, "internal", CorfedoFailure.ServiceUnavailable],
    [504, "deadline_exceeded", CorfedoFailure.DeadlineExceeded],
    [400, "invalid_argument", CorfedoFailure.InvalidRequest],
    [413, "invalid_argument", CorfedoFailure.InvalidRequest],
    [415, "invalid_argument", CorfedoFailure.InvalidRequest],
    [400, "invalid_host", CorfedoFailure.InvalidRequest],
    [400, "https_required", CorfedoFailure.InvalidRequest],
    [400, "ambiguous_repository", CorfedoFailure.InvalidRequest],
  ])("maps %i %s without server text", async (status, code, expected) => {
    const script = new Script();
    const error = await fail(script, () => failure(code, status));
    expect(error.failure).toBe(expected);
    expect(error.operationId).toBe("getConnection");
    expect(error.statusCode).toBe(status);
    expect(error.serverCode).toBe(code);
    expect(error.correlationId).toBe(CORRELATION);
    expect(error.retryAfter).toBeUndefined();
    expect(error.candidates).toEqual(
      code === "ambiguous_repository" || code === "repository_not_found" ? [] : undefined,
    );
    expect(error.message).toBe(`Corfedo operation failed: ${expected}.`);
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain("secret");
    expect(error.cause).toBeUndefined();
    expect(script.count("/connection")).toBe(1);
  });

  it.each([
    [400, "unauthenticated"],
    [418, "teapot"],
    [500, "unavailable"],
    [404, "conflict"],
    [502, "unavailable"],
  ])("hides unrecognized %i %s", async (status, code) => {
    const error = await fail(new Script(), () => failure(code, status));
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(error.statusCode).toBe(status);
    expect(error.serverCode).toBeUndefined();
    expect(error.correlationId).toBe(CORRELATION);
  });

  it("keeps candidates for ambiguous and unknown repository names only", async () => {
    const candidates = ["github.com/a/x", "gitlab.com/a/x"];
    expect((await fail(new Script(), () => failure("ambiguous_repository", 400, { candidates }))).candidates).toEqual(
      candidates,
    );
    const error = await fail(new Script(), () => failure("repository_not_found", 404, { candidates }));
    expect(error.failure).toBe(CorfedoFailure.ReferenceUnavailable);
    expect(error.candidates).toEqual(candidates);
    expect((await fail(new Script(), () => failure("not_found", 404, { candidates }))).candidates).toBeUndefined();
  });
});

describe("retry and correlation", () => {
  const unavailable = (headers: Record<string, string>, body: Record<string, unknown> = {}) =>
    response({ code: "unavailable", message: "m", correlationId: CORRELATION, ...body }, 503, headers);

  it.each([
    [{ "retry-after": "5" }, { retryAfterSeconds: 3 }, 5],
    [{}, { retryAfterSeconds: 3 }, 3],
    [{ "retry-after": "999999" }, {}, 86_400],
    [{}, { retryAfterSeconds: 999_999 }, 86_400],
    [{ "retry-after": "soon" }, { retryAfterSeconds: 7 }, 7],
    [{ "retry-after": "-5" }, {}, undefined],
    [{ "retry-after": "1e3" }, {}, undefined],
    [{ "retry-after": "Sat, 01 Jan 2000 00:00:00 GMT" }, {}, 0],
  ])("uses the header, then the body, clamped (%j %j)", async (headers, body, expected) => {
    const error = await fail(new Script(), () => unavailable(headers, body));
    expect(error.failure).toBe(CorfedoFailure.ServiceUnavailable);
    expect(error.retryAfter).toBe(expected);
  });

  it("measures dates from now", async () => {
    const date = new Date(Date.now() + 120_000).toUTCString();
    const error = await fail(new Script(), () => unavailable({ "retry-after": date }));
    expect(error.retryAfter).toBeGreaterThan(110);
    expect(error.retryAfter).toBeLessThanOrEqual(120);
  });

  const exhausted = (headers: Record<string, string>, body: Record<string, unknown> = {}) =>
    response({ code: "resource_exhausted", message: "m", correlationId: CORRELATION, ...body }, 429, headers);

  it.each([
    () => exhausted({ "x-correlation-id": "55555555-5555-5555-5555-555555555555" }),
    () => response({ code: "resource_exhausted", message: "m", correlationId: "not-a-guid" }, 429),
    () => response({ code: "resource_exhausted", message: "m", correlationId: `{${CORRELATION}}` }, 429),
    () => exhausted({}, { retryAfterSeconds: -1 }),
  ])("rejects invalid correlation or retry bodies (%#)", async (build) => {
    const error = await fail(new Script(), build);
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(error.statusCode).toBe(429);
    expect(error.serverCode).toBeUndefined();
    expect(error.correlationId).toBeUndefined();
  });

  it.each([
    [502, { "content-type": "text/html" }, "<html>502 Bad Gateway</html>"],
    [503, { "content-type": "text/plain" }, "busy"],
    [504, { "content-type": "text/html" }, "<html>504 Gateway Time-out</html>"],
    [503, {}, '{"code":'],
    [502, {}, "[]"],
    [503, { "content-encoding": "identity" }, "{}"],
    [
      504,
      { "x-correlation-id": "55555555-5555-5555-5555-555555555555" },
      JSON.stringify({ code: "unavailable", message: "m", correlationId: CORRELATION }),
    ],
  ])("treats %i %j without a valid Corfedo error as a proxy's unavailable answer", async (status, headers, body) => {
    const script = new Script();
    const error = await fail(script, () =>
      response(undefined, status, { "retry-after": "2", ...headers }, encoder.encode(body)),
    );
    expect(error.failure).toBe(CorfedoFailure.ServiceUnavailable);
    expect(error.statusCode).toBe(status);
    expect(error.serverCode).toBeUndefined();
    expect(error.retryAfter).toBe(2);
    expect(script.count("/connection")).toBe(1);
  });

  it("ignores repeated correlation headers", async () => {
    const error = await fail(new Script(), () => {
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("x-correlation-id", CORRELATION);
      headers.append("x-correlation-id", "55555555-5555-5555-5555-555555555555");
      return new Response(JSON.stringify({ code: "unavailable", message: "m", correlationId: CORRELATION }), {
        status: 503,
        headers,
      });
    });
    expect(error.failure).toBe(CorfedoFailure.ServiceUnavailable);
    expect(error.correlationId).toBe(CORRELATION);
  });
});

describe("response checks", () => {
  it.each([
    [500, '{"code":'],
    [429, "[]"],
    [400, '{"code":"invalid_argument"}'],
    [200, '{"actorId":'],
    [200, "{}"],
  ])("unparseable %i %s is incompatible without status", async (status, body) => {
    const error = await fail(new Script(), () => response(undefined, status, {}, encoder.encode(body)));
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(error.statusCode).toBeUndefined();
  });

  it.each([
    [302, { location: "https://elsewhere.example/" }],
    [307, { location: "https://acme.corfedo.example/api/v1/connection" }],
    [200, { "content-type": "text/html" }],
    [200, { "content-type": "application/problem+json" }],
    [200, { "content-encoding": "gzip" }],
    [500, { "content-encoding": "identity" }],
  ])("%i %j is incompatible", async (status, headers) => {
    const script = new Script();
    const error = await fail(script, () => response(connection(), status, headers));
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(error.statusCode).toBe(status);
    expect(script.count("/connection")).toBe(1);
  });

  it("accepts media type parameters", async () => {
    const client = connectionClient(new Script(), () =>
      response(connection(), 200, { "content-type": "Application/JSON; charset=utf-8" }),
    );
    expect((await client.connection.get()).clientId).toBe("sdk-test");
  });

  it.each([true, false])("bounds success and error bodies (declared length: %s)", async (declared) => {
    const big = encoder.encode(JSON.stringify(connection({}, { label: "x".repeat(2000) })));
    const error = await fail(
      new Script(),
      () =>
        declared
          ? response(undefined, 200, {}, big)
          : response(undefined, 200, {}, chunks([big.slice(0, 1000), big.slice(1000)])),
      { maximumResponseBytes: 1024 },
    );
    expect(error.failure).toBe(CorfedoFailure.ResponseTooLarge);
    const padded = { code: "unavailable", message: "x".repeat(2000), correlationId: CORRELATION };
    expect((await fail(new Script(), () => response(padded, 503), { maximumErrorBytes: 1024 })).failure).toBe(
      CorfedoFailure.ResponseTooLarge,
    );
  });

  it("counts bytes despite a small declared length", async () => {
    const body = encoder.encode(JSON.stringify(connection({}, { label: "x".repeat(2000) })));
    const error = await fail(
      new Script(),
      () => response(undefined, 200, { "content-length": "10" }, chunks([body.slice(0, 500), body.slice(500)])),
      { maximumResponseBytes: 1024 },
    );
    expect(error.failure).toBe(CorfedoFailure.ResponseTooLarge);
  });

  it.each(["5000", "1", "+1", "1e3", " 1"])("rejects a mismatched Content-Length %j", async (length) => {
    const body = encoder.encode(JSON.stringify(connection()));
    const error = await fail(new Script(), () =>
      response(undefined, 200, { "content-length": length }, chunks([body])),
    );
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
  });
});

describe("requests", () => {
  it("bounds request bodies before sending", async () => {
    const script = new Script();
    const error = (await rejection(
      fixedClient(script, { maximumRequestBytes: 100 }).search.search({ query: "x".repeat(200) }),
    )) as CorfedoError;
    expect(error.failure).toBe(CorfedoFailure.RequestTooLarge);
    expect(error.operationId).toBe("searchCode");
    expect(script.requests).toEqual([]);
  });

  it("types network failures", async () => {
    const error = await fail(new Script(), () => {
      throw new TypeError("fetch failed");
    });
    expect(error.failure).toBe(CorfedoFailure.TransportFailure);
  });

  it.each([false, true])("covers sending and body reading with the deadline (slow body: %s)", async (slowBody) => {
    const body = encoder.encode(JSON.stringify(connection()));
    const error = await fail(
      new Script(),
      async () => {
        if (!slowBody) await new Promise((resolve) => setTimeout(resolve, 5000));
        return response(undefined, 200, {}, chunks([new Uint8Array(), body], 1000));
      },
      { requestTimeout: 50 },
    );
    expect(error.failure).toBe(CorfedoFailure.DeadlineExceeded);
    expect(error.operationId).toBe("getConnection");
  });

  it.each([false, true])("rejects with the caller's reason on cancellation (slow body: %s)", async (slowBody) => {
    const body = encoder.encode(JSON.stringify(connection()));
    const client = connectionClient(new Script(), async () => {
      if (!slowBody) await new Promise((resolve) => setTimeout(resolve, 5000));
      return response(undefined, 200, {}, chunks([new Uint8Array(), body], 5000));
    });
    const controller = new AbortController();
    const pending = rejection(client.connection.get({ signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reason = new Error("caller stopped");
    controller.abort(reason);
    expect(await pending).toBe(reason);
    const aborted = AbortSignal.abort(reason);
    expect(await rejection(client.connection.get({ signal: aborted }))).toBe(reason);
  });

  it("sends the bearer lease without cookies or compression", async () => {
    const script = new Script();
    const client = connectionClient(script, () => response(connection(), 200, { "set-cookie": "session=abc; Secure" }));
    await client.connection.get();
    await client.connection.get();
    const [first, second] = script.requests;
    expect(first?.headers.get("authorization")).toBe("Bearer opaque-test-credential");
    expect(first?.headers.get("accept")).toBe("application/json");
    expect(first?.headers.get("accept-encoding")).toBe("identity");
    expect(first?.headers.has("dpop")).toBe(false);
    expect(second?.headers.has("cookie")).toBe(false);
  });

  it("sends a fresh bound proof per DPoP request", async () => {
    const key = await InMemoryProofKey.create();
    const script = new Script();
    script.route("GET", "acme.corfedo.example", CONNECTION_ROUTE, () => response(connection({ dpopBound: true })));
    const client = fixedClient(script, {}, fixedCredential("bound-token", BINDING, key));
    await client.connection.get();
    await client.connection.get();
    const identifiers = new Set<unknown>();
    for (const request of script.requests) {
      expect(request.headers.get("authorization")).toBe("DPoP bound-token");
      const [, payload] = await verifyEs256(key.publicJwk, request.headers.get("dpop") as string);
      expect(payload.htm).toBe("GET");
      expect(payload.htu).toBe(`${BASE}api/v1/connection`);
      expect(payload.ath).toBe(
        Buffer.from(await crypto.subtle.digest("SHA-256", encoder.encode("bound-token"))).toString("base64url"),
      );
      identifiers.add(payload.jti);
    }
    expect(identifiers.size).toBe(2);
  });

  it("rejects a changed lease binding before sending", async () => {
    let calls = 0;
    const credential = {
      acquire: async (): Promise<Lease> => ({
        token: "opaque",
        binding: ++calls === 1 ? BINDING : { ...BINDING, tenantId: "99999999-9999-9999-9999-999999999999" },
        expiresAt: new Date(Date.now() + 3_600_000),
        proofKey: undefined,
      }),
    };
    const script = new Script();
    script.route("GET", "acme.corfedo.example", CONNECTION_ROUTE, () => response(connection()));
    const client = fixedClient(script, {}, credential);
    await client.connection.get();
    const error = (await rejection(client.connection.get())) as CorfedoError;
    expect(error.failure).toBe(CorfedoFailure.ConnectionMismatch);
    expect(script.count("/connection")).toBe(1);
  });

  it.each(["", "has space", "line\nbreak"])("requires authentication for malformed lease %j", async (token) => {
    const script = new Script();
    const transport = new ApiTransport(BASE, fixedCredential(token), resolveOptions(), script.fetch);
    const error = (await rejection(
      transport.get("api/v1/connection", "getConnection", "ConnectionInfo"),
    )) as CorfedoError;
    expect(error.failure).toBe(CorfedoFailure.AuthenticationRequired);
    expect(script.requests).toEqual([]);
  });

  it("bounds the options", () => {
    for (const options of [
      { requestTimeout: 0 },
      { requestTimeout: 300_001 },
      { maximumRequestBytes: 256 * 1024 + 1 },
      { maximumResponseBytes: 64 * 1024 * 1024 + 1 },
      { maximumErrorBytes: 64 * 1024 + 1 },
      { requestTimeout: 1.5 },
    ])
      expect(() => resolveOptions(options)).toThrow(RangeError);
  });
});
