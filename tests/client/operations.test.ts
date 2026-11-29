import { type CorfedoClient, CorfedoError, CorfedoFailure, InMemoryProofKey } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import {
  BINDING,
  connection,
  fixedClient,
  OTHER_GUID,
  PATH,
  REPOSITORY,
  REVISION,
  rejection,
  response,
  Script,
  session,
  sessionClient,
} from "./fixtures.js";

const PREFIX = "/api/v1/";
type Client = Pick<
  CorfedoClient,
  "connection" | "repositories" | "scope" | "search" | "code" | "symbols" | "completions"
>;

const RESPONSES: Record<string, Record<string, unknown>> = {
  connection: connection(),
  repositories: { repositories: [], nextCursor: "next/page+1=" },
  "scope/lookup": { matches: [] },
  search: { status: "partial", continuation: "opaque-cursor", outputTruncated: true },
  "code/file": { repository: REPOSITORY, path: PATH, status: "stale", currentRevision: REVISION },
  "code/tree": { repository: REPOSITORY, status: "found" },
  "code/symbols": { repository: REPOSITORY, path: PATH, status: "found" },
  "code/chunks": { repository: REPOSITORY, path: PATH, status: "found" },
  "symbols/lookup": { status: "unavailable" },
  completions: { status: "complete" },
};

const CALLS: Record<string, (client: Client) => Promise<unknown>> = {
  connection: (c) => c.connection.get(),
  repositories: (c) => c.repositories.list({ limit: 100, cursor: "page/one+=" }),
  "scope/lookup": (c) => c.scope.lookup({}),
  search: (c) => c.search.search({ query: "where are search requests parsed" }),
  "code/file": (c) => c.code.readFile({ repository: REPOSITORY, path: PATH, revision: "abcdef0" }),
  "code/tree": (c) => c.code.listTree({ repository: REPOSITORY }),
  "code/symbols": (c) => c.code.listSymbols({ repository: REPOSITORY, path: PATH }),
  "code/chunks": (c) => c.code.readChunks({ repository: REPOSITORY, path: PATH }),
  "symbols/lookup": (c) => c.symbols.lookup({ name: "Search" }),
  completions: (c) => c.completions.get({ field: "symbol", prefix: "Sea" }),
};

function api(script: Script, bodies: Record<string, unknown> = RESPONSES) {
  for (const [name, body] of Object.entries(bodies))
    script.route(
      name === "connection" || name === "repositories" ? "GET" : "POST",
      "acme.corfedo.example",
      PREFIX + name,
      () => response(body),
    );
}

async function failure(promise: Promise<unknown>): Promise<CorfedoError> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(CorfedoError);
  return error as CorfedoError;
}

describe("operations", () => {
  it.each(Object.keys(CALLS))("%s uses its route and returns the model", async (operation) => {
    const script = new Script();
    api(script);
    const result = (await CALLS[operation]?.(fixedClient(script))) as Record<string, unknown>;
    const [request] = script.requests;
    expect(script.requests).toHaveLength(1);
    expect(request?.url.pathname).toBe(PREFIX + operation);
    expect(request?.headers.get("authorization")).toBe("Bearer opaque-test-credential");
    const body = new TextDecoder().decode(request?.body);
    if (operation === "connection" || operation === "repositories") {
      expect(request?.method).toBe("GET");
      expect(body).toBe("");
    } else {
      expect(request?.method).toBe("POST");
      expect(request?.headers.get("content-type")).toBe("application/json");
      expect(body).not.toBe("");
      expect(body).not.toContain("tenantId");
    }
    if (operation === "repositories") {
      expect(request?.url.search).toBe("?limit=100&cursor=page%2Fone%2B%3D");
      expect(result.nextCursor).toBe("next/page+1=");
    }
    if (operation === "search")
      expect(result).toMatchObject({ status: "partial", continuation: "opaque-cursor", outputTruncated: true });
    if (operation === "code/file") {
      expect(result.status).toBe("stale");
      expect(JSON.parse(body).revision).toBe("abcdef0");
    }
  });

  it.each(["code/file", "code/symbols", "code/chunks"])("%s rejects a response for another path", async (operation) => {
    const script = new Script();
    api(script, { [operation]: { ...RESPONSES[operation], path: "src/Other.cs" } });
    const error = await failure(CALLS[operation]?.(fixedClient(script)) as Promise<unknown>);
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
    expect(script.requests).toHaveLength(1);
  });

  it("rejects operations without sending once the client is closed", async () => {
    const script = new Script();
    api(script);
    const client = sessionClient(script);
    await client.close();
    await expect(client.connection.get()).rejects.toThrow("The Corfedo client is closed.");
    expect(script.requests).toEqual([]);
  });

  it("accepts a canonical repository name in file results", async () => {
    const script = new Script();
    api(script, { "code/file": { ...RESPONSES["code/file"], repository: "github.com/corfedo/canonical" } });
    const result = await fixedClient(script).code.readFile({ repository: "canonical", path: PATH });
    expect(result.repository).toBe("github.com/corfedo/canonical");
  });

  it.each([{ limit: 0 }, { limit: 101 }, { limit: 2.5 }, { cursor: "" }, { cursor: 5 as unknown as string }])(
    "checks repository listing arguments before sending (%o)",
    async (request) => {
      const script = new Script();
      expect((await failure(fixedClient(script).repositories.list(request))).failure).toBe(
        CorfedoFailure.InvalidRequest,
      );
      expect(script.requests).toEqual([]);
    },
  );

  it.each([
    (c: Client) => c.code.readFile({ repository: REPOSITORY, path: PATH, revision: "xyz" }),
    (c: Client) => c.code.readFile({ repository: REPOSITORY, path: PATH, lines: { start: 0, end: null } }),
    (c: Client) => c.search.search({ query: 5 as unknown as string }),
    (c: Client) => c.search.search({ query: "q", unknown: true } as never),
  ])("rejects invalid requests before sending (%#)", async (call) => {
    const script = new Script();
    expect((await failure(call(fixedClient(script)))).failure).toBe(CorfedoFailure.InvalidRequest);
    expect(script.requests).toEqual([]);
  });

  it.each([
    { repositories: [{ repositoryId: "0", name: "x" }] },
    { repositories: [{ repositoryId: "01", name: "x" }] },
    { repositories: [null] },
    { repositories: "none" },
  ])("treats malformed collection entries as protocol failures (%j)", async (body) => {
    const script = new Script();
    api(script, { repositories: body });
    expect((await failure(fixedClient(script).repositories.list())).failure).toBe(CorfedoFailure.ProtocolIncompatible);
  });
});

describe("human sessions", () => {
  it("are verified lazily, once, and pinned", async () => {
    const script = new Script();
    api(script);
    const client = sessionClient(script);
    expect(script.requests).toEqual([]);
    await client.repositories.list();
    await client.repositories.list();
    expect(script.requests.map((request) => request.url.pathname.split("/").at(-1))).toEqual([
      "connection",
      "repositories",
      "repositories",
    ]);
  });

  it("treat a mismatch as terminal", async () => {
    const script = new Script();
    api(script, { connection: connection({}, { actorId: OTHER_GUID }) });
    const client = sessionClient(script);
    for (let index = 0; index < 2; index++)
      expect((await failure(client.repositories.list())).failure).toBe(CorfedoFailure.ConnectionMismatch);
    expect(script.requests).toHaveLength(1);
  });

  it("cannot outlive their connection or token", async () => {
    let script = new Script();
    api(script, { connection: connection({ expiresAt: new Date(Date.now() - 60_000) }) });
    expect((await failure(sessionClient(script).connection.get())).failure).toBe(CorfedoFailure.AuthenticationRequired);
    script = new Script();
    api(script);
    const expired = session({ expiresAt: new Date(Date.now() - 60_000) });
    expect((await failure(sessionClient(script, expired).connection.get())).failure).toBe(
      CorfedoFailure.AuthenticationRequired,
    );
  });

  it("bound to a proof key must be DPoP-bound", async () => {
    const script = new Script();
    api(script);
    const client = sessionClient(script, session({ proofKey: await InMemoryProofKey.create() }));
    expect((await failure(client.connection.get())).failure).toBe(CorfedoFailure.ConnectionMismatch);
    expect(script.requests[0]?.headers.get("authorization")).toMatch(/^DPoP /);
  });

  it.each([
    { tenantId: "00000000-0000-0000-0000-000000000000" },
    { actorId: "00000000-0000-0000-0000-000000000000" },
    { clientConnectionId: "not-a-guid" },
    { clientId: " " },
    { apiBaseUri: "http://acme.corfedo.example/" },
    { issuer: "https://acme.corfedo.example/?x=1" },
  ])("require a complete binding (%j)", (overrides) => {
    expect(() => sessionClient(new Script(), session({ binding: { ...BINDING, ...overrides } }))).toThrow(TypeError);
  });

  it("redact credentials and accept uppercase GUIDs", () => {
    const credentials = session({ binding: { ...BINDING, tenantId: BINDING.tenantId.toUpperCase() } });
    expect(credentials.binding.tenantId).toBe(BINDING.tenantId);
    expect(String(credentials)).toBe("[credentials redacted]");
    expect(JSON.stringify(credentials)).toBe('"[credentials redacted]"');
    expect(() => sessionClient(new Script(), credentials, { maximumErrorBytes: 0 })).toThrow(RangeError);
  });
});
