import { AiOperations } from "./ai/operations.js";
import { CorfedoApiKey } from "./auth/api-key.js";
import { ApiKeyCredential } from "./auth/api-key-credential.js";
import type { Credential } from "./auth/binding.js";
import { CorfedoCredentials } from "./auth/credentials.js";
import { SessionCredential } from "./auth/session-credential.js";
import { ApiTransport, type Fetch } from "./http/transport.js";
import { CodeOperations } from "./operations/code.js";
import { CompletionsOperations } from "./operations/completions.js";
import { ConnectionOperations } from "./operations/connection.js";
import { ContextOperations } from "./operations/contexts.js";
import { DependencyOperations } from "./operations/dependencies.js";
import { PackageOperations } from "./operations/packages.js";
import { RepositoryOperations } from "./operations/repositories.js";
import { ScopeOperations } from "./operations/scope.js";
import { SearchOperations } from "./operations/search.js";
import { SecurityOperations } from "./operations/security.js";
import { SymbolsOperations } from "./operations/symbols.js";
import { type CorfedoClientOptions, type CorfedoSessionClientOptions, resolveOptions } from "./options.js";
import { CorfedoPages } from "./pages.js";

/** Replaces `fetch` for scripted tests; not part of the public options. */
export const fetchOverride: unique symbol = Symbol("fetchOverride");

interface InternalOptions extends CorfedoClientOptions {
  readonly [fetchOverride]?: Fetch;
}

/**
 * Client for the public read API with a fixed, verified connection.
 *
 * Constructors perform no I/O. The first operation verifies the connection and pins it for the
 * client's lifetime. Close the client with `close()` or `await using`.
 */
export class CorfedoClient implements AsyncDisposable {
  readonly connection: ConnectionOperations;
  readonly repositories: RepositoryOperations;
  readonly scope: ScopeOperations;
  readonly contexts: ContextOperations;
  readonly dependencies: DependencyOperations;
  readonly packages: PackageOperations;
  readonly security: SecurityOperations;
  readonly search: SearchOperations;
  readonly code: CodeOperations;
  readonly symbols: SymbolsOperations;
  readonly completions: CompletionsOperations;
  readonly pages: CorfedoPages;
  /** Corfedo's agent; requires the `corfedo:ai:invoke` scope, which sign-in requests only when asked. */
  readonly ai: AiOperations;
  readonly #transport: ApiTransport;

  /** Creates a client for an API key without connecting. */
  constructor(credentials: CorfedoApiKey, options?: CorfedoClientOptions);
  /** Creates a client for a human session without connecting; `renew` keeps the session beyond its access token. */
  constructor(credentials: CorfedoCredentials, options?: CorfedoSessionClientOptions);
  constructor(credentials: CorfedoApiKey | CorfedoCredentials, options?: CorfedoClientOptions);
  constructor(credentials: CorfedoApiKey | CorfedoCredentials, options: CorfedoSessionClientOptions = {}) {
    const bounds = resolveOptions(options);
    const fetchImpl = (options as InternalOptions)[fetchOverride] ?? globalThis.fetch;
    let base: string;
    let credential: Credential;
    if (credentials instanceof CorfedoApiKey) {
      if (options.renew !== undefined) throw new TypeError("Session renewal applies to human sessions only.");
      base = credentials.apiBaseUri;
      credential = new ApiKeyCredential(credentials, bounds, fetchImpl);
    } else if (credentials instanceof CorfedoCredentials) {
      base = credentials.binding.apiBaseUri;
      credential = new SessionCredential(credentials, bounds, fetchImpl, options.renew);
    } else throw new TypeError("An API key or complete session credentials are required.");
    const transport = new ApiTransport(base, credential, bounds, fetchImpl);
    this.#transport = transport;
    this.connection = new ConnectionOperations(transport);
    this.repositories = new RepositoryOperations(transport);
    this.scope = new ScopeOperations(transport);
    this.contexts = new ContextOperations(transport);
    this.dependencies = new DependencyOperations(transport);
    this.packages = new PackageOperations(transport);
    this.security = new SecurityOperations(transport);
    this.search = new SearchOperations(transport);
    this.code = new CodeOperations(transport);
    this.symbols = new SymbolsOperations(transport);
    this.completions = new CompletionsOperations(transport);
    this.pages = new CorfedoPages(this);
    this.ai = new AiOperations(transport);
  }

  /** Reads and validates an API-key file, then creates a client. */
  static fromApiKeyFile(path: string | URL, options?: CorfedoClientOptions): CorfedoClient {
    return new CorfedoClient(CorfedoApiKey.fromFile(path), options);
  }

  /**
   * Closes the client: later operations reject with an error. Requests use the runtime's shared
   * connection pool, so no connections remain open.
   */
  async close(): Promise<void> {
    this.#transport.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
