// Scripted API and issuer peers for client tests. Test keys only.
import { createHash, generateKeyPairSync, webcrypto } from "node:crypto";
import { CorfedoApiKey, CorfedoClient, type CorfedoClientOptions, CorfedoCredentials } from "@corfedo/client";
import type { ConnectionBinding, Credential, Lease } from "../../packages/client/src/auth/binding.js";
import { fetchOverride } from "../../packages/client/src/client.js";
import { ApiTransport } from "../../packages/client/src/http/transport.js";
import { CodeOperations } from "../../packages/client/src/operations/code.js";
import { CompletionsOperations } from "../../packages/client/src/operations/completions.js";
import { ConnectionOperations } from "../../packages/client/src/operations/connection.js";
import { DependencyOperations } from "../../packages/client/src/operations/dependencies.js";
import { PackageOperations } from "../../packages/client/src/operations/packages.js";
import { RepositoryOperations } from "../../packages/client/src/operations/repositories.js";
import { ScopeOperations } from "../../packages/client/src/operations/scope.js";
import { SearchOperations } from "../../packages/client/src/operations/search.js";
import { SecurityOperations } from "../../packages/client/src/operations/security.js";
import { SymbolsOperations } from "../../packages/client/src/operations/symbols.js";
import { resolveOptions } from "../../packages/client/src/options.js";
import { CorfedoPages } from "../../packages/client/src/pages.js";

export const BASE = "https://acme.corfedo.example/";
export const ISSUER = BASE;
export const TOKEN_ENDPOINT = `${BASE}connect/token`;
export const AUTHORIZATION_ENDPOINT = `${BASE}connect/authorize`;
export const RESOURCE = `${BASE}api`;
export const CLIENT_ID = "sdk-test";
export const ACTOR = "11111111-1111-1111-1111-111111111111";
export const TENANT = "22222222-2222-2222-2222-222222222222";
export const CONNECTION = "33333333-3333-3333-3333-333333333333";
export const REPOSITORY = "github.com/corfedo/corfedo-platform";
export const PATH = "src/Search.cs";
export const REVISION = "0123456789abcdef0123456789abcdef01234567";
export const CORRELATION = "44444444-4444-4444-4444-444444444444";
export const OTHER_GUID = "55555555-5555-5555-5555-555555555555";

export const DISCOVERY = {
  issuer: ISSUER,
  resource: RESOURCE,
  dpop: { algs: ["ES256"] },
};
export const METADATA = {
  issuer: ISSUER,
  token_endpoint: TOKEN_ENDPOINT,
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
};

export const BINDING: ConnectionBinding = {
  apiBaseUri: BASE,
  issuer: ISSUER,
  resource: RESOURCE,
  clientId: CLIENT_ID,
  tenantId: TENANT,
  actorId: ACTOR,
  clientConnectionId: CONNECTION,
};

export interface KeyMaterial {
  readonly text: string;
  readonly document: Record<string, unknown> & { key: Record<string, string> };
  readonly publicJwk: webcrypto.JsonWebKey;
}

export function keyJson(overrides: Record<string, unknown> = {}): KeyMaterial {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const x = jwk.x as string;
  const y = jwk.y as string;
  const kid = createHash("sha256").update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`).digest("base64url");
  const document = {
    type: "corfedo_api_key",
    apiBaseUri: BASE,
    clientId: CLIENT_ID,
    clientConnectionId: CONNECTION,
    tenantId: TENANT,
    actorId: ACTOR,
    key: { kty: "EC", crv: "P-256", kid, x, y, d: jwk.d as string },
    ...overrides,
  };
  return { text: JSON.stringify(document), document, publicJwk: publicKey.export({ format: "jwk" }) };
}

export function connection(
  options: { kind?: string; dpopBound?: boolean; expiresAt?: Date } = {},
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const kind = options.kind ?? "interactive";
  return {
    tenantId: TENANT,
    actorId: ACTOR,
    clientConnectionId: CONNECTION,
    clientId: CLIENT_ID,
    resource: RESOURCE,
    kind,
    actorKind: kind === "apiKey" ? "serviceAccount" : "user",
    dpopBound: options.dpopBound ?? false,
    permissions: { repository: ["codeRead"], tenant: [] },
    repositorySelection: { mode: "all", count: 0 },
    expiresAt: (options.expiresAt ?? new Date(Date.now() + 3_600_000)).toISOString(),
    ...overrides,
  };
}

const encoder = new TextEncoder();

/** An unread response, as the network returns it. */
export function response(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
  raw?: Uint8Array | ReadableStream<Uint8Array>,
): Response {
  const content = raw ?? encoder.encode(JSON.stringify(body));
  const merged: Record<string, string> = { "content-type": "application/json" };
  if (content instanceof Uint8Array) merged["content-length"] = String(content.byteLength);
  return new Response(content, { status, headers: { ...merged, ...headers } });
}

export function failure(code: string, status: number, extra: Record<string, unknown> = {}): Response {
  const body = { code, message: "opaque-test-token raw secret body", correlationId: CORRELATION, ...extra };
  return response(body, status, { "x-correlation-id": CORRELATION });
}

/** A body delivered in chunks, optionally with a delay before each chunk. */
export function chunks(parts: Uint8Array[], delay = 0): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const part = parts[index++];
      if (part === undefined) controller.close();
      else controller.enqueue(part);
    },
  });
}

export interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly signal: AbortSignal | undefined;
}

export type Handler = (request: Recorded) => Response | Promise<Response>;

/** Routes requests by method, host and path to handlers and records them. */
export class Script {
  readonly requests: Recorded[] = [];
  readonly routes = new Map<string, Handler>();

  constructor() {
    this.route("GET", "acme.corfedo.example", "/api/v1/authentication", () => response(DISCOVERY));
    this.route("GET", "acme.corfedo.example", "/.well-known/openid-configuration", () => response(METADATA));
  }

  route(method: string, host: string, path: string, handler: Handler): void {
    this.routes.set(`${method} ${host} ${path}`, handler);
  }

  count(suffix: string): number {
    return this.requests.filter((request) => request.url.pathname.endsWith(suffix)).length;
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init.method ?? "GET";
    let body: Uint8Array = new Uint8Array();
    if (init.body instanceof Uint8Array) body = init.body;
    else if (typeof init.body === "string") body = encoder.encode(init.body);
    else if (init.body instanceof URLSearchParams) body = encoder.encode(init.body.toString());
    const recorded: Recorded = {
      method,
      url,
      headers: new Headers(init.headers as Record<string, string>),
      body,
      signal: init.signal ?? undefined,
    };
    this.requests.push(recorded);
    const handler = this.routes.get(`${method} ${url.host} ${url.pathname}`);
    if (handler === undefined) throw new Error(`Unexpected request ${method} ${url}`);
    init.signal?.throwIfAborted();
    const pending = Promise.resolve(handler(recorded));
    if (init.signal === undefined || init.signal === null) return pending;
    const signal = init.signal;
    return Promise.race([
      pending,
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ]);
  };
}

export function form(request: Recorded): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(new TextDecoder().decode(request.body)));
}

export function jwtParts(token: string): [Record<string, unknown>, Record<string, unknown>, Uint8Array, string] {
  const [header, payload, signature] = token.split(".") as [string, string, string];
  return [
    JSON.parse(Buffer.from(header, "base64url").toString()),
    JSON.parse(Buffer.from(payload, "base64url").toString()),
    new Uint8Array(Buffer.from(signature, "base64url")),
    `${header}.${payload}`,
  ];
}

/** Verifies an ES256 compact JWS with a public JWK and returns header and payload. */
export async function verifyEs256(
  jwk: webcrypto.JsonWebKey,
  token: string,
): Promise<[Record<string, unknown>, Record<string, unknown>]> {
  const [header, payload, signature, input] = jwtParts(token);
  if (signature.byteLength !== 64) throw new Error("ES256 signatures have 64 bytes.");
  const key = await webcrypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x as string, y: jwk.y as string },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const valid = await webcrypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signature,
    encoder.encode(input),
  );
  if (!valid) throw new Error("Invalid signature.");
  return [header, payload];
}

export function fixedCredential(token = "opaque-test-credential", binding = BINDING, proofKey?: Lease["proofKey"]) {
  const lease: Lease = { token, binding, expiresAt: new Date(Date.now() + 3_600_000), proofKey };
  return { lease, acquire: async () => lease };
}

export function session(overrides: Partial<ConstructorParameters<typeof CorfedoCredentials>[0]> = {}) {
  return new CorfedoCredentials({
    binding: BINDING,
    accessToken: "opaque-test-credential",
    expiresAt: new Date(Date.now() + 3_600_000),
    ...overrides,
  });
}

export function sessionClient(script: Script, credentials = session(), options: CorfedoClientOptions = {}) {
  return new CorfedoClient(credentials, { ...options, [fetchOverride]: script.fetch } as CorfedoClientOptions);
}

export function apiKeyClient(script: Script, key?: string, options: CorfedoClientOptions = {}) {
  return new CorfedoClient(CorfedoApiKey.fromJson(key ?? keyJson().text), {
    ...options,
    [fetchOverride]: script.fetch,
  } as CorfedoClientOptions);
}

export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection.");
}

/** Operation groups over a fixed bearer credential against the scripted API. */
export function fixedClient(
  script: Script,
  options: CorfedoClientOptions = {},
  credential: Credential = fixedCredential(),
) {
  const transport = new ApiTransport(BASE, credential, resolveOptions(options), script.fetch);
  const groups = {
    connection: new ConnectionOperations(transport),
    repositories: new RepositoryOperations(transport),
    scope: new ScopeOperations(transport),
    search: new SearchOperations(transport),
    code: new CodeOperations(transport),
    symbols: new SymbolsOperations(transport),
    completions: new CompletionsOperations(transport),
    dependencies: new DependencyOperations(transport),
    packages: new PackageOperations(transport),
    security: new SecurityOperations(transport),
  };
  return { ...groups, pages: new CorfedoPages(groups) };
}
