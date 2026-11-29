// Code-search invariants of the public API beyond JSON structure and types.
import { isUnknownVariant, WireError } from "./codec.js";
import type * as M from "./generated/models.js";

const utf8 = new TextEncoder();
const emptyGuid = "00000000-0000-0000-0000-000000000000";

function require(condition: boolean): asserts condition {
  if (!condition) throw new WireError("The model violates a public API invariant.");
}

function bounds(value: number | null | undefined, minimum: number, maximum: number) {
  require(value === null || value === undefined || (value >= minimum && value <= maximum));
}

const nonBlank = (value: string) => value.trim().length > 0;

// A repository name, an optional full or prefix commit SHA (7–64 hexadecimal characters) and, for files, a path.
function address(repository: string, revision: string | null | undefined) {
  require(nonBlank(repository));
  require(revision === null || revision === undefined || /^[0-9a-fA-F]{7,64}$/.test(revision));
}

const byteRange = (range: M.CodeByteRange) => require(range.end >= range.start);
// One-based inclusive; an empty range ends one line before it starts.
const lineRange = (range: M.CodeLineRange) => require(range.start >= 1 && range.end + 1 >= range.start);
const revision = (value: string) => require(value.length > 0);
const deadline = (value: number | null | undefined) => bounds(value, 1, 2_147_483_647);

function searchOptions(options: M.CodeSearchOptions | M.SearchCodeOptions | undefined) {
  if (options === undefined) return;
  bounds(options.pageSize, 1, 1000);
  bounds(options.maxRangesPerHit, 1, 256);
  bounds(options.snippetBytes, 0, 16384);
  bounds(options.maximumFileBytes, 1, 32 * 1024 * 1024);
  deadline(options.deadlineMilliseconds);
}

function scope(value: M.SearchScope | null | undefined) {
  if (value === null || value === undefined) return;
  // Regex selectors only report ignored repo: filters in responses.
  for (const selector of [...(value.repositories ?? []), ...(value.excludedRepositories ?? [])])
    require(selector.kind !== "regex");
}

const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length;
const id = (value: string | null | undefined) => require(value !== emptyGuid);

// Context membership is a static list, so repositories are selected by ID or exact name only.
function contextRepositories(selectors: readonly M.RepositorySelector[] | null | undefined) {
  for (const selector of selectors ?? [])
    require(
      !isUnknownVariant(selector) && (selector.kind === "id" || (selector.kind === "name" && selector.name.length > 0)),
    );
}

// Dependency and security reads: the server's page limits, and a cursor or revision only as a previous page returned it.
const cursor = (value: string | null | undefined) => require(value !== "");
const absent = (value: unknown) => value === null || value === undefined;

const requests: Record<string, (value: never) => void> = {
  ListDependencies(request: M.ListDependencies) {
    require(nonBlank(request.repository));
    bounds(request.limit, 1, 100);
    cursor(request.cursor);
  },
  CompletePackages(request: M.CompletePackages) {
    bounds(request.limit, 1, 20);
  },
  GetPackageUsage(request: M.GetPackageUsage) {
    require(request.name.length > 0);
  },
  // One version is an origin and its version text together.
  ListPackageUses(request: M.ListPackageUses) {
    require(request.name.length > 0 && absent(request.origin) === absent(request.version));
    bounds(request.limit, 1, 100);
    cursor(request.cursor);
    cursor(request.revision);
  },
  ListSecurityFindings(request: M.ListSecurityFindings) {
    bounds(request.limit, 1, 100);
    cursor(request.cursor);
  },
  // Finding IDs are positive decimal numbers, unique within their repository.
  GetSecurityFinding(request: M.GetSecurityFinding) {
    require(nonBlank(request.repository) && /^[1-9][0-9]{0,18}$/.test(request.findingId));
    require(BigInt(request.findingId) <= 9_223_372_036_854_775_807n);
  },
  ListPackageFindings(request: M.ListPackageFindings) {
    require(request.name.length > 0);
  },
  ListAdvisories(request: M.ListAdvisories) {
    bounds(request.limit, 1, 100);
    cursor(request.cursor);
  },
  CreateSavedContext(request: M.CreateSavedContext) {
    require(nonBlank(request.name));
    contextRepositories(request.repositories);
  },
  ChangeSavedContext(request: M.ChangeSavedContext) {
    require(request.revision > 0n && (request.name === null || request.name === undefined || nonBlank(request.name)));
    contextRepositories(request.add);
    contextRepositories(request.remove);
  },
  // The server's bounds of a message: 1–100,000 characters of text, at most 32 references and 16 client tools with distinct names.
  SendAiMessage(message: M.SendAiMessage) {
    require(message.clientMessageId !== undefined);
    id(message.clientMessageId);
    id(message.conversationId);
    require(nonBlank(message.text) && message.text.length <= 100_000);
    require((message.references ?? []).length <= 32);
    const tools = message.clientTools ?? [];
    require(tools.length <= 16 && tools.every((tool) => tool.name.length > 0));
    require(new Set(tools.map((tool) => tool.name)).size === tools.length);
    require((message.tools ?? []).every((tool) => tool.length > 0));
  },
  // 1–64 results for distinct calls, each exactly one of output and error of at most 64 KiB of JSON.
  SubmitAiToolResults(request: M.SubmitAiToolResults) {
    require(request.results.length >= 1 && request.results.length <= 64);
    require(new Set(request.results.map((result) => result.callId)).size === request.results.length);
    for (const result of request.results) {
      id(result.callId);
      const output = result.output ?? null;
      const error = result.error ?? null;
      require((output === null) !== (error === null));
      require(jsonBytes(output ?? error) <= 64 * 1024);
    }
  },
  SearchCode(request: M.SearchCode) {
    require(nonBlank(request.query));
    searchOptions(request.options);
    scope(request.scope);
  },
  LookupScopeNames(request: M.LookupScopeNames) {
    bounds(request.limit, 1, 50);
  },
  ReadCodeFile(request: M.ReadCodeFile) {
    address(request.repository, request.revision);
    require(request.path.length > 0);
    require(
      request.lines === null || request.lines === undefined || request.bytes === null || request.bytes === undefined,
    );
    if (request.lines) {
      const { start, end } = request.lines;
      require(start >= 1 && (end === null || end === undefined || end + 1 >= start));
    }
    if (request.bytes) byteRange(request.bytes);
    bounds(request.maximumBytes, 1, 1024 * 1024);
    deadline(request.deadlineMilliseconds);
  },
  ListCodeTree(request: M.ListCodeTree) {
    address(request.repository, request.revision);
    require(!(request.directory ?? "").endsWith("/"));
    bounds(request.pageSize, 1, 1000);
    deadline(request.deadlineMilliseconds);
  },
  ListCodeSymbols(request: M.ListCodeSymbols) {
    address(request.repository, request.revision);
    require(request.path.length > 0);
    bounds(request.pageSize, 1, 1000);
    deadline(request.deadlineMilliseconds);
  },
  ReadCodeChunks(request: M.ReadCodeChunks) {
    address(request.repository, request.revision);
    require(request.path.length > 0);
    const spans = request.spans ?? [];
    require(spans.length <= 1000);
    for (const span of spans) byteRange(span);
    bounds(request.contextLines, 0, 1000);
    bounds(request.maximumChunks, 1, 100);
    bounds(request.maximumBytes, 1, 1024 * 1024);
    deadline(request.deadlineMilliseconds);
  },
  LookupCodeSymbols(request: M.LookupCodeSymbols) {
    require(request.name.length > 0);
    searchOptions(request.options);
    scope(request.scope);
  },
  CompleteCode(request: M.CompleteCode) {
    scope(request.scope);
    bounds(request.limit, 1, 1000);
    deadline(request.deadlineMilliseconds);
  },
};

function symbol(value: M.CodeSymbol) {
  byteRange(value.bytes);
  lineRange(value.lines);
}

function savedContext(context: M.SavedContext) {
  require(context.contextId !== emptyGuid && context.name.length > 0 && context.revision > 0n);
  require(context.repositoryCount >= 0 && (context.inaccessibleCount === null || context.inaccessibleCount >= 0));
}

const responses: Record<string, (value: never) => void> = {
  DependencyPage(page: M.DependencyPage) {
    require(page.repository.length > 0);
  },
  PackageUsePage(page: M.PackageUsePage) {
    require(page.revision.length > 0);
  },
  SavedContext: savedContext,
  SavedContextList(list: M.SavedContextList) {
    for (const context of list.contexts) savedContext(context);
  },
  SavedContextDetail(detail: M.SavedContextDetail) {
    savedContext(detail.context);
    for (const repository of detail.repositories) require(repository.name.length > 0);
  },
  AiRunResult(result: M.AiRunResult) {
    require(result.status !== "ended" || result.outcome !== null);
  },
  AiRunSnapshotEvent(snapshot: M.AiRunSnapshotEvent) {
    require(snapshot.status !== "ended" || snapshot.outcome !== null);
  },
  ConnectionInfo(info: M.ConnectionInfo) {
    require(info.actorId !== emptyGuid && info.tenantId !== emptyGuid && info.clientConnectionId !== emptyGuid);
    require(info.clientId.length > 0 && info.resource.length > 0);
    require(
      (info.kind === "interactive" || info.kind === "apiKey") &&
        (info.actorKind === "user" || info.actorKind === "serviceAccount"),
    );
    require(info.kind !== "apiKey" || info.dpopBound);
    require(info.repositorySelection.count >= 0);
  },
  RepositoryPage(page: M.RepositoryPage) {
    for (const repository of page.repositories) require(repository.name.length > 0);
  },
  // A result type this version does not know names no rule for its results; a result of an unknown kind is kept as received.
  CodeSearchPage(page: M.CodeSearchPage) {
    const known = ["file", "path", "repository", "symbol"].includes(page.resultType);
    for (const result of page.results) {
      if (isUnknownVariant(result)) continue;
      switch (result.kind) {
        case "file": {
          require(!known || page.resultType === "file" || page.resultType === "path");
          require(result.repository.length > 0 && result.path.length > 0);
          revision(result.revision);
          if (page.resultType === "path") require(result.contentMatch === null);
          const match = result.contentMatch;
          if (match !== null) {
            require(match.ranges.length <= 256);
            let end = 0n;
            for (const range of match.ranges) {
              byteRange(range);
              require(range.end > range.start && range.start >= end);
              end = range.end;
            }
            for (const chunk of match.chunks) {
              byteRange(chunk.bytes);
              lineRange(chunk.lines);
              const length = BigInt(utf8.encode(chunk.content).length);
              require(chunk.bytes.end - chunk.bytes.start === length);
              for (const highlight of chunk.highlights) {
                byteRange(highlight);
                require(highlight.end <= length);
              }
            }
          }
          break;
        }
        case "repository":
          require((!known || page.resultType === "repository") && result.repository.length > 0);
          break;
        case "symbol":
          require((!known || page.resultType === "symbol") && result.repository.length > 0);
          revision(result.revision);
          if (result.symbol !== null) symbol(result.symbol);
          break;
      }
    }
    const totals = page.coverage;
    require(totals.total >= 0 && totals.complete >= 0 && totals.partial >= 0 && totals.unavailable >= 0);
  },
  CodeFileResult(result: M.CodeFileResult) {
    require(result.repository.length > 0 && result.path.length > 0);
    if (result.bytes !== null) {
      byteRange(result.bytes);
      require(result.bytes.end <= result.fileSizeBytes);
      require(result.bytes.end - result.bytes.start === BigInt(result.content.length));
    }
    if (result.lines !== null) lineRange(result.lines);
  },
  CodeTreePage(page: M.CodeTreePage) {
    require(page.repository.length > 0);
    for (const entry of page.entries) require(entry.path.length > 0);
  },
  CodeSymbolPage(page: M.CodeSymbolPage) {
    require(page.repository.length > 0 && page.path.length > 0);
    for (const item of page.symbols) symbol(item);
  },
  CodeChunkResult(result: M.CodeChunkResult) {
    require(result.repository.length > 0 && result.path.length > 0);
    for (const chunk of result.chunks) {
      byteRange(chunk.bytes);
      lineRange(chunk.lines);
      for (const highlight of chunk.highlights) byteRange(highlight);
    }
  },
  CodeSymbolLookupPage(page: M.CodeSymbolLookupPage) {
    for (const match of page.matches) {
      revision(match.revision);
      if (match.symbol !== null) symbol(match.symbol);
    }
  },
};

/** Applies the semantic checks of a request or response schema, if it has any. */
export function validate(name: string, value: unknown) {
  (requests[name] ?? responses[name])?.(value as never);
}
