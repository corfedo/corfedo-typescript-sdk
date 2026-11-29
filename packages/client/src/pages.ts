import { CorfedoError, CorfedoFailure } from "./errors.js";
import type {
  AdvisoryPage,
  CodeSearchPage,
  CodeSymbolPage,
  CodeTreePage,
  DependencyPage,
  ListAdvisories,
  ListCodeSymbols,
  ListCodeTree,
  ListDependencies,
  ListPackageUses,
  ListSecurityFindings,
  PackageUsePage,
  RepositoryPage,
  SchemaTypes,
  SearchCode,
  SecurityFindingPage,
} from "./generated/models.js";
import type { CallOptions } from "./http/transport.js";
import type { CodeOperations } from "./operations/code.js";
import type { DependencyOperations } from "./operations/dependencies.js";
import type { PackageOperations } from "./operations/packages.js";
import type { RepositoryOperations } from "./operations/repositories.js";
import type { SearchOperations } from "./operations/search.js";
import type { SecurityOperations } from "./operations/security.js";
import { readJson, type SchemaName, writeJson } from "./wire.js";

const operation = "pageTraversal";

export interface PageTraversalOptions {
  /** Pages before `PaginationLimitReached`, 1–10,000; default 100. */
  readonly maximumPages?: number;
  /** Milliseconds for the whole traversal, at most 1,800,000; default 120,000. */
  readonly timeout?: number;
  /** Cancels the traversal; iteration rejects with the signal's reason. */
  readonly signal?: AbortSignal;
}

type Fetch<P> = (cursor: string | undefined, options: CallOptions) => Promise<P>;

/**
 * A single-use async iteration over pages. Each page keeps its status, coverage and
 * partial-result metadata. The continuation is captured before a page is yielded; a repeated
 * cursor is `ContinuationInvalid`.
 */
export class PageTraversal<P> implements AsyncIterable<P> {
  readonly #fetch: Fetch<P>;
  readonly #next: (page: P) => string | undefined;
  readonly #initial: string | undefined;
  readonly #maximumPages: number;
  readonly #timeout: number;
  readonly #signal: AbortSignal | undefined;
  #started = false;

  constructor(
    fetch: Fetch<P>,
    next: (page: P) => string | undefined,
    initial: string | undefined,
    options: PageTraversalOptions,
  ) {
    const { maximumPages = 100, timeout = 120_000 } = options;
    if (
      !Number.isInteger(maximumPages) ||
      maximumPages < 1 ||
      maximumPages > 10_000 ||
      !(timeout > 0 && timeout <= 1_800_000)
    )
      throw new RangeError("Specify a bounded page count and traversal timeout.");
    this.#fetch = fetch;
    this.#next = next;
    this.#initial = initial;
    this.#maximumPages = maximumPages;
    this.#timeout = timeout;
    this.#signal = options.signal;
  }

  [Symbol.asyncIterator](): AsyncIterator<P> {
    if (this.#started) throw new TypeError("Create a new traversal for each iteration.");
    this.#started = true;
    return this.#iterate();
  }

  async *#iterate(): AsyncGenerator<P, void, undefined> {
    const caller = this.#signal;
    const deadline = AbortSignal.timeout(this.#timeout);
    const signal = caller === undefined ? deadline : AbortSignal.any([caller, deadline]);
    let cursor = this.#initial;
    const seen = new Set<string>(cursor === undefined ? [] : [cursor]);
    for (let count = 1; ; count++) {
      let page: P;
      try {
        page = await this.#fetch(cursor, { signal });
      } catch (error) {
        if (caller?.aborted) throw caller.reason;
        if (deadline.aborted && !(error instanceof CorfedoError && error.failure !== CorfedoFailure.DeadlineExceeded))
          throw new CorfedoError(CorfedoFailure.DeadlineExceeded, operation);
        throw error;
      }
      // Capture the continuation before yielding: consumer changes to a page cannot retarget the traversal.
      cursor = this.#next(page);
      yield page;
      if (cursor === undefined) return;
      if (seen.has(cursor)) throw new CorfedoError(CorfedoFailure.ContinuationInvalid, operation);
      seen.add(cursor);
      if (count >= this.#maximumPages) throw new CorfedoError(CorfedoFailure.PaginationLimitReached, operation);
    }
  }
}

function snapshot<K extends SchemaName>(type: K, request: SchemaTypes[K]): SchemaTypes[K] {
  try {
    return readJson(type, writeJson(type, request));
  } catch {
    throw new CorfedoError(CorfedoFailure.InvalidRequest, operation);
  }
}

const continuation = (page: { continuation: string | null }) => page.continuation ?? undefined;
const nextCursor = (page: { nextCursor: string | null }) => page.nextCursor ?? undefined;

export interface RepositoryTraversal extends PageTraversalOptions {
  /** Page size, 1–100; default 25. */
  readonly limit?: number;
  /** Starts at this cursor, a page's `nextCursor`. */
  readonly cursor?: string;
}

interface Operations {
  readonly repositories: RepositoryOperations;
  readonly search: SearchOperations;
  readonly code: CodeOperations;
  readonly dependencies: DependencyOperations;
  readonly packages: PackageOperations;
  readonly security: SecurityOperations;
}

/** Bounded page traversals. Requests are deep-copied when a traversal is created. */
export class CorfedoPages {
  readonly #client: Operations;

  constructor(client: Operations) {
    this.#client = client;
  }

  search(request: SearchCode, options: PageTraversalOptions = {}): PageTraversal<CodeSearchPage> {
    const copy = snapshot("SearchCode", request);
    return new PageTraversal(
      (cursor, call) => this.#client.search.search({ ...copy, continuation: cursor ?? null }, call),
      continuation,
      copy.continuation ?? undefined,
      options,
    );
  }

  tree(request: ListCodeTree, options: PageTraversalOptions = {}): PageTraversal<CodeTreePage> {
    const copy = snapshot("ListCodeTree", request);
    return new PageTraversal(
      (cursor, call) => this.#client.code.listTree({ ...copy, continuation: cursor ?? null }, call),
      continuation,
      copy.continuation ?? undefined,
      options,
    );
  }

  fileSymbols(request: ListCodeSymbols, options: PageTraversalOptions = {}): PageTraversal<CodeSymbolPage> {
    const copy = snapshot("ListCodeSymbols", request);
    return new PageTraversal(
      (cursor, call) => this.#client.code.listSymbols({ ...copy, continuation: cursor ?? null }, call),
      continuation,
      copy.continuation ?? undefined,
      options,
    );
  }

  dependencies(request: ListDependencies, options: PageTraversalOptions = {}): PageTraversal<DependencyPage> {
    const copy = snapshot("ListDependencies", request);
    return new PageTraversal(
      (cursor, call) => this.#client.dependencies.list({ ...copy, cursor: cursor ?? null }, call),
      nextCursor,
      copy.cursor ?? undefined,
      options,
    );
  }

  /** Later pages keep to the usage revision of the first; a changed revision fails with the server code `conflict`. */
  packageUses(request: ListPackageUses, options: PageTraversalOptions = {}): PageTraversal<PackageUsePage> {
    const copy = snapshot("ListPackageUses", request);
    let revision = copy.revision ?? null;
    return new PageTraversal(
      (cursor, call) => this.#client.packages.listUses({ ...copy, cursor: cursor ?? null, revision }, call),
      (page) => {
        revision ??= page.revision;
        return nextCursor(page);
      },
      copy.cursor ?? undefined,
      options,
    );
  }

  securityFindings(
    request: ListSecurityFindings,
    options: PageTraversalOptions = {},
  ): PageTraversal<SecurityFindingPage> {
    const copy = snapshot("ListSecurityFindings", request);
    return new PageTraversal(
      (cursor, call) => this.#client.security.listFindings({ ...copy, cursor: cursor ?? null }, call),
      nextCursor,
      copy.cursor ?? undefined,
      options,
    );
  }

  advisories(request: ListAdvisories, options: PageTraversalOptions = {}): PageTraversal<AdvisoryPage> {
    const copy = snapshot("ListAdvisories", request);
    return new PageTraversal(
      (cursor, call) => this.#client.security.listAdvisories({ ...copy, cursor: cursor ?? null }, call),
      nextCursor,
      copy.cursor ?? undefined,
      options,
    );
  }

  /** Repository pages, from `cursor` when given. */
  repositories(options: RepositoryTraversal = {}): PageTraversal<RepositoryPage> {
    const { limit = 25, cursor } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new CorfedoError(CorfedoFailure.InvalidRequest, "listRepositories");
    return new PageTraversal(
      (next, call) => this.#client.repositories.list(next === undefined ? { limit } : { limit, cursor: next }, call),
      nextCursor,
      cursor,
      options,
    );
  }
}
