// Human sign-in, refresh and verification of consumer-held credentials.
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
import * as oauth from "oauth4webapi";
import { CorfedoError, CorfedoFailure } from "../errors.js";
import { validateBase } from "../http/endpoint-policy.js";
import { type CallOptions, type Fetch, withDeadline } from "../http/transport.js";
import { type CorfedoClientOptions, resolveOptions } from "../options.js";
import { bindingMatches, type ConnectionBinding } from "./binding.js";
import { inspectConnection, verified } from "./connection.js";
import { CorfedoCredentials, validateSession } from "./credentials.js";
import { type AuthenticationDiscovery, discover } from "./discovery.js";
import { InMemoryProofKey, type ProofKey } from "./dpop.js";
import { OAuthClient, TokenSet } from "./oauth.js";
import { untilAborted } from "./pending.js";

export const defaultScopes: readonly string[] = Object.freeze([
  "corfedo:repositories:code:read",
  "corfedo:repositories:dependencies:read",
  "offline_access",
]);
// corfedo:repositories:security:read reads security findings, and corfedo:ai:invoke lets the application send messages
// to Corfedo's agent and spend the workspace's AI budget, so both are accepted only when requested. The saved-context
// scopes read contexts, manage the caller's own and manage the workspace's; they are also requested only when asked.
const acceptedScopes: readonly string[] = Object.freeze([
  ...defaultScopes,
  "corfedo:repositories:security:read",
  "corfedo:ai:invoke",
  "corfedo:tenant:contexts:read",
  "corfedo:tenant:contexts:write",
  "corfedo:tenant:workspace-contexts:write",
]);
/** Corfedo SDK's Client ID Metadata Document URL, the default public client. */
const defaultClientId = "https://clients.corfedo.ai/sdk.json";
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
const control = /[\u0000-\u001f\u007f-\u009f]/u;
const signInMilliseconds = 300_000;
const emptyGuid = "00000000-0000-0000-0000-000000000000";
const guidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const closedPage =
  "<!doctype html><meta charset=utf-8><title>Corfedo</title><p>Sign-in is complete. You can close this window.</p>";
const loopbackAddresses = new BlockList();
loopbackAddresses.addSubnet("127.0.0.0", 8, "ipv4");
loopbackAddresses.addAddress("::1", "ipv6");

/** Opens the authorization URL in a browser. */
export type BrowserOpener = (url: string) => void | Promise<void>;

/** Sign-in settings. Only `apiBaseUri` is required. */
export interface HumanAuthenticationOptions {
  readonly apiBaseUri: string;
  /** DPoP key for the session; an in-memory key is created when absent. */
  readonly proofKey?: ProofKey | undefined;
  /** OAuth client ID, normally a Client ID Metadata Document URL; the Corfedo SDK document when absent. */
  readonly clientId?: string | undefined;
  readonly tenantId?: string | undefined;
  readonly actorId?: string | undefined;
  /** Registered loopback callback, without a port. Sign-in adds an available dynamic port. */
  readonly redirectUri?: string | undefined;
  /**
   * Scopes from the default set (code and dependency read), plus `corfedo:repositories:security:read` to read security
   * findings and `corfedo:ai:invoke` to send messages to Corfedo's agent, which spends the workspace's AI budget;
   * `offline_access` and at least one Corfedo scope are required.
   */
  readonly scopes?: readonly string[] | undefined;
  /** Opens the authorization URL; the platform's URL opener when absent. */
  readonly openBrowser?: BrowserOpener | undefined;
}

interface ResolvedSignIn {
  readonly apiBaseUri: string;
  readonly proofKey: ProofKey | undefined;
  readonly clientId: string;
  readonly tenantId: string | undefined;
  readonly actorId: string | undefined;
  readonly path: string;
  readonly scopes: readonly string[];
  readonly openBrowser: BrowserOpener;
}

function invalidOptions(): TypeError {
  return new TypeError("Specify valid optional identity constraints and the registered loopback callback path.");
}

function guid(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !guidPattern.test(value) || value === emptyGuid) throw invalidOptions();
  return value.toLowerCase();
}

function resolveSignIn(options: HumanAuthenticationOptions): ResolvedSignIn {
  validateBase(options.apiBaseUri);
  const redirect = options.redirectUri ?? "http://localhost/corfedo/callback";
  const scopes = options.scopes ?? defaultScopes;
  const clientId = options.clientId ?? defaultClientId;
  let url: URL;
  try {
    url = new URL(redirect);
  } catch {
    throw invalidOptions();
  }
  if (
    typeof clientId !== "string" ||
    clientId.trim() === "" ||
    control.test(clientId) ||
    url.protocol !== "http:" ||
    !redirect.startsWith("http://localhost/") ||
    url.host !== "localhost" ||
    url.pathname === "/" ||
    url.search !== "" ||
    redirect.includes("?") ||
    redirect.includes("#") ||
    redirect.includes("%") ||
    !Array.isArray(scopes) ||
    !scopes.includes("offline_access") ||
    scopes.length < 2 ||
    scopes.some((scope) => !acceptedScopes.includes(scope))
  )
    throw invalidOptions();
  return {
    apiBaseUri: options.apiBaseUri,
    proofKey: options.proofKey,
    clientId,
    tenantId: guid(options.tenantId),
    actorId: guid(options.actorId),
    path: url.pathname,
    scopes: [...scopes],
    openBrowser: options.openBrowser ?? systemBrowser,
  };
}

/** Opens a URL with the platform's opener (`open`, `xdg-open`, or `rundll32 url.dll` on Windows). */
export function systemBrowser(url: string): Promise<void> {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", () => reject(new Error("No browser is available; supply openBrowser.")));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * A one-shot HTTP listener on every loopback address of `localhost`, sharing one dynamic port.
 *
 * Only a GET of the callback path whose `state` matches completes it; other requests are answered
 * and ignored.
 */
class Loopback {
  readonly #path: string;
  readonly #servers: Server[] = [];
  #state: Buffer | undefined;
  #settled = false;
  #resolve!: (parameters: URLSearchParams) => void;
  readonly result: Promise<URLSearchParams>;

  constructor(path: string) {
    this.#path = path;
    this.result = new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  async start(): Promise<number> {
    let addresses: string[];
    try {
      addresses = [...new Set((await lookup("localhost", { all: true })).map((entry) => entry.address))];
    } catch {
      addresses = [];
    }
    if (
      addresses.length === 0 ||
      !addresses.every((address) => {
        const family = isIP(address);
        return family !== 0 && loopbackAddresses.check(address, family === 4 ? "ipv4" : "ipv6");
      })
    )
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, "loopbackCallback");
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const port = await this.#listen(addresses[0] as string, 0);
        for (const address of addresses.slice(1)) await this.#listen(address, port);
        return port;
      } catch {
        await this.close();
      }
    }
    throw new CorfedoError(CorfedoFailure.TransportFailure, "loopbackCallback");
  }

  expect(state: string): void {
    this.#state = Buffer.from(state);
  }

  #listen(address: string, port: number): Promise<number> {
    const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000 }, (request, response) =>
      this.#handle(request, response),
    );
    this.#servers.push(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: address, port, exclusive: true }, () => {
        server.off("error", reject);
        const bound = server.address();
        resolve(typeof bound === "object" && bound !== null ? bound.port : 0);
      });
    });
  }

  #handle(request: IncomingMessage, response: ServerResponse): void {
    let status = 404;
    let body = "";
    const target = request.url ?? "";
    const query = target.indexOf("?");
    const path = query < 0 ? target : target.slice(0, query);
    if (request.method === "GET" && path === this.#path) {
      status = 400;
      const parameters = new URLSearchParams(query < 0 ? "" : target.slice(query + 1));
      const names = [...parameters.keys()];
      const state = Buffer.from(parameters.get("state") ?? "");
      if (
        new Set(names).size === names.length &&
        this.#state !== undefined &&
        state.length === this.#state.length &&
        timingSafeEqual(state, this.#state) &&
        !this.#settled
      ) {
        this.#settled = true;
        this.#resolve(parameters);
        status = 200;
        body = closedPage;
      }
    }
    response.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      connection: "close",
    });
    response.end(body);
  }

  async close(): Promise<void> {
    const servers = this.#servers.splice(0);
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            if (!server.listening) return resolve();
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
  }
}

export async function signIn(
  options: HumanAuthenticationOptions,
  clientOptions: CorfedoClientOptions | undefined,
  call: CallOptions | undefined,
  fetchImpl: Fetch,
  deadline = signInMilliseconds,
): Promise<CorfedoCredentials> {
  const settings = resolveSignIn(options);
  const bounds = resolveOptions(clientOptions);
  return withDeadline(deadline, "signIn", call?.signal, async (signal) => {
    const proofKey = settings.proofKey ?? (await InMemoryProofKey.create());
    const identity = await discover(settings.apiBaseUri, fetchImpl, bounds.requestTimeout, signal);
    const { clientId } = settings;
    const loopback = new Loopback(settings.path);
    let tokens: TokenSet;
    try {
      const port = await loopback.start();
      const client = new OAuthClient(identity.issuer, clientId, identity.resource, {
        proofKey,
        redirectUri: `http://localhost:${port}${settings.path}`,
        fetch: fetchImpl,
      });
      const verifier = oauth.generateRandomCodeVerifier();
      const state = oauth.generateRandomState();
      const url = await client.authorizationUrl(settings.scopes, verifier, state, signal);
      loopback.expect(state);
      await untilAborted(Promise.resolve(settings.openBrowser(url)), signal);
      const callback = await untilAborted(loopback.result, signal);
      tokens = await client.authorizationCode(callback, state, verifier, signal);
    } finally {
      await loopback.close();
    }
    const provisional: ConnectionBinding = {
      apiBaseUri: settings.apiBaseUri,
      issuer: identity.issuer,
      resource: identity.resource,
      clientId,
      tenantId: settings.tenantId ?? emptyGuid,
      actorId: emptyGuid,
      clientConnectionId: emptyGuid,
    };
    const info = await inspectConnection(provisional, tokens, bounds, fetchImpl, signal);
    if (
      (settings.tenantId !== undefined && info.tenantId !== settings.tenantId) ||
      (settings.actorId !== undefined && info.actorId !== settings.actorId) ||
      info.clientId !== clientId ||
      info.resource !== identity.resource
    )
      throw new CorfedoError(CorfedoFailure.ConnectionMismatch, "signIn");
    const session = verified(tokens, info);
    return new CorfedoCredentials({
      binding: {
        ...provisional,
        tenantId: info.tenantId,
        actorId: info.actorId,
        clientConnectionId: info.clientConnectionId,
      },
      accessToken: session.accessToken,
      expiresAt: session.expiresAt,
      refreshToken: session.refreshToken,
      proofKey,
    });
  });
}

export async function refresh(
  credentials: CorfedoCredentials,
  clientOptions: CorfedoClientOptions | undefined,
  call: CallOptions | undefined,
  fetchImpl: Fetch,
): Promise<CorfedoCredentials> {
  validateSession(credentials);
  const refreshToken = credentials.refreshToken;
  if (!refreshToken) throw new CorfedoError(CorfedoFailure.ReauthorizationRequired, "refresh");
  const bounds = resolveOptions(clientOptions);
  const binding = credentials.binding;
  const client = new OAuthClient(binding.issuer, binding.clientId, binding.resource, {
    proofKey: credentials.proofKey,
    fetch: fetchImpl,
  });
  const tokens = await withDeadline(bounds.requestTimeout, "refresh", call?.signal, (signal) =>
    client.refresh(refreshToken, signal),
  );
  return new CorfedoCredentials({
    binding,
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt,
    refreshToken: tokens.refreshToken,
    proofKey: credentials.proofKey,
  });
}

export async function verify(
  credentials: CorfedoCredentials,
  clientOptions: CorfedoClientOptions | undefined,
  call: CallOptions | undefined,
  fetchImpl: Fetch,
): Promise<CorfedoCredentials> {
  validateSession(credentials);
  const bounds = resolveOptions(clientOptions);
  const supplied = new TokenSet(
    credentials.accessToken,
    credentials.refreshToken,
    credentials.expiresAt,
    credentials.proofKey,
  );
  const info = await inspectConnection(credentials.binding, supplied, bounds, fetchImpl, call?.signal);
  if (!bindingMatches(credentials.binding, info))
    throw new CorfedoError(CorfedoFailure.ConnectionMismatch, "getConnection");
  return new CorfedoCredentials({
    binding: credentials.binding,
    accessToken: credentials.accessToken,
    expiresAt: verified(supplied, info).expiresAt,
    refreshToken: credentials.refreshToken,
    proofKey: credentials.proofKey,
  });
}

/** Discovery, human sign-in, refresh and verification. Nothing is persisted. */
export const CorfedoAuthentication = Object.freeze({
  /** Discovers issuer and resource from the API, without credentials. */
  discover(
    apiBaseUri: string,
    clientOptions?: CorfedoClientOptions,
    call?: CallOptions,
  ): Promise<AuthenticationDiscovery> {
    const bounds = resolveOptions(clientOptions);
    return discover(apiBaseUri, globalThis.fetch, bounds.requestTimeout, call?.signal);
  },

  /**
   * Signs in through the system browser and returns verified, DPoP-bound credentials.
   *
   * Uses the authorization code flow with PKCE (S256) and a loopback callback on `localhost` with
   * a dynamic port, within five minutes. A refresh token is required.
   */
  signIn(
    options: HumanAuthenticationOptions,
    clientOptions?: CorfedoClientOptions,
    call?: CallOptions,
  ): Promise<CorfedoCredentials> {
    return signIn(options, clientOptions, call, globalThis.fetch);
  },

  /**
   * Performs one refresh and returns replacement credentials without API inspection.
   *
   * Retain the replacement before calling `verify` or creating a client; do not replay an
   * ambiguous refresh.
   */
  refresh(
    credentials: CorfedoCredentials,
    clientOptions?: CorfedoClientOptions,
    call?: CallOptions,
  ): Promise<CorfedoCredentials> {
    return refresh(credentials, clientOptions, call, globalThis.fetch);
  },

  /** Verifies credentials against the server connection and bounds their expiry by it. */
  verify(
    credentials: CorfedoCredentials,
    clientOptions?: CorfedoClientOptions,
    call?: CallOptions,
  ): Promise<CorfedoCredentials> {
    return verify(credentials, clientOptions, call, globalThis.fetch);
  },
});
