// Maps API results to the platform MCP tool result shapes. Results keep the member order of the
// .NET tool results. Null, false and empty arrays are omitted, except members that are always
// present; `status` comes last.

import { isUnknownVariant, type UnknownVariant } from "../codec.js";
import type {
  CodeChunkResult,
  CodeCompletions,
  CodeFileResult,
  CodeSearchCoverage,
  CodeSearchExecution,
  CodeSearchPage,
  CodeSearchResult,
  CodeSourceChunk,
  CodeSymbol,
  CodeSymbolLookupPage,
  CodeSymbolPage,
  CodeTreePage,
  ConnectionInfo,
  RepositoryPage,
  ResolvedSearchScope,
  ScopeExclusion,
  ScopeNameSuggestions,
} from "../generated/models.js";
import { CorfedoToolError } from "./errors.js";
import type { Json } from "./json.js";
import { decodeStrict } from "./utf8.js";

export type JsonObject = { [member: string]: Json };

type Member = readonly [string, Json | undefined];
type KnownSearchResult = Exclude<CodeSearchResult, UnknownVariant>;

function object(...members: Member[]): JsonObject {
  const result: JsonObject = {};
  for (const [name, value] of members)
    if (value !== undefined && value !== null && value !== false && !(Array.isArray(value) && value.length === 0))
      result[name] = value;
  return result;
}

function distinct<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

function reasons(execution: CodeSearchExecution | null, coverage: readonly CodeSearchCoverage[] = []): string[] {
  return distinct([...(execution?.partialReasons ?? []), ...coverage.flatMap((entry) => entry.partialReasons)]);
}

function coverage(entries: readonly CodeSearchCoverage[]): JsonObject[] {
  return (
    entries
      // A state this version does not know is reported with its label.
      .filter((entry) => entry.state !== "complete" && entry.state !== "continuable")
      .map((entry) => {
        return {
          repo: entry.repository,
          state: entry.state,
          ...object(
            ["failure", entry.failure === "none" ? null : entry.failure],
            ["reasons", distinct(entry.partialReasons)],
          ),
        };
      })
  );
}

function ignored(scope: ResolvedSearchScope | null): JsonObject[] {
  return (scope?.ignored ?? []).map((entry) => {
    // An entry of a kind this version does not know keeps its kind, with its JSON as the value.
    if (isUnknownVariant(entry))
      return {
        kind: entry.kind,
        value: JSON.stringify(entry.json),
        ...object(["excluded", entry.json.excluded === true]),
      };
    if (entry.kind === "context")
      return { kind: "context", value: entry.name ?? (entry.contextId ? entry.contextId : "") };
    if (entry.kind === "organization")
      return { kind: "org", value: entry.namespace, ...object(["excluded", entry.excluded]) };
    const selector = entry.selector;
    const value = isUnknownVariant(selector)
      ? JSON.stringify(selector.json)
      : selector.kind === "name"
        ? selector.name
        : selector.kind === "glob" || selector.kind === "regex"
          ? selector.pattern
          : selector.repositoryId.toString();
    return { kind: "repo", value, ...object(["excluded", entry.excluded]) };
  });
}

export function repositories(page: RepositoryPage): JsonObject {
  return object(
    ["repos", page.repositories.map((r) => object(["name", r.name], ["revision", r.revision]))],
    ["next", page.nextCursor ?? undefined],
  );
}

export function scope(result: ScopeNameSuggestions): JsonObject {
  const matches = result.matches.filter((s): s is Exclude<typeof s, UnknownVariant> => !isUnknownVariant(s));
  return object(
    ["repos", matches.filter((s) => s.kind === "repository").map((s) => ({ name: s.name }))],
    ["contexts", matches.filter((s) => s.kind === "context").map((s) => ({ name: s.name }))],
    [
      "owners",
      matches.filter((s) => s.kind === "owner").map((s) => ({ name: s.name, repositoryCount: s.repositoryCount })),
    ],
  );
}

function symbol(value: CodeSymbol, snippet: string | null): JsonObject {
  return object(
    ["name", value.name],
    ["kind", value.kind],
    ["lines", [value.lines.start, value.lines.end]],
    ["parent", value.parentId],
    ["snippet", snippet],
  );
}

const encoder = new TextEncoder();

function newlines(content: Uint8Array, start: number, end: number): number {
  let count = 0;
  for (let index = start; index < end; index++) if (content[index] === 0x0a) count++;
  return count;
}

// A highlight's lines are the chunk's first line plus the line breaks in the chunk before the
// highlight's first and last byte.
function matchLines(chunk: CodeSourceChunk): [number, number][] {
  const content = encoder.encode(chunk.content);
  return chunk.highlights.map((highlight) => {
    if (highlight.end > BigInt(content.length) || highlight.start > highlight.end)
      throw new CorfedoToolError("ProtocolIncompatible", "A highlight lies outside its chunk.", {
        requiresConsumer: true,
      });
    const start = Number(highlight.start);
    const last = Math.max(start, Number(highlight.end) - 1);
    const first = chunk.lines.start + newlines(content, 0, start);
    return [first, first + newlines(content, start, last)];
  });
}

function file(path: string | null, items: readonly KnownSearchResult[]): JsonObject {
  const matches = items.filter((item) => item.kind === "file");
  const chunks = matches.flatMap((match) => match.contentMatch?.chunks ?? []);
  const lines = new Map<string, [number, number]>();
  for (const pair of chunks.flatMap(matchLines)) if (!lines.has(`${pair}`)) lines.set(`${pair}`, pair);
  const symbols = items.flatMap((item) =>
    item.kind === "symbol" && item.symbol !== null ? [symbol(item.symbol, item.snippet)] : [],
  );
  return object(["path", path], ["lines", [...lines.values()]], ["snippet", chunks[0]?.content], ["symbols", symbols]);
}

// Repository revisions and their files keep the order of their first result; results within a
// file keep theirs. Symbols whose declaration could not be read are left out; their repository is
// reported in incomplete.
function group(results: readonly CodeSearchResult[]): JsonObject[] {
  const groups = new Map<
    string,
    { repo: string; revision: string | null; files: Map<string | null, KnownSearchResult[]> }
  >();
  for (const result of results) {
    // Results of a kind this version does not know have no repository and path to group by, so the tool leaves them out.
    if (isUnknownVariant(result)) continue;
    if (result.kind === "symbol" && result.status !== "found") continue;
    const revision = result.kind === "repository" ? null : result.revision;
    const key = JSON.stringify([result.repository, revision]);
    let entry = groups.get(key);
    if (entry === undefined) {
      entry = { repo: result.repository, revision, files: new Map() };
      groups.set(key, entry);
    }
    if (result.kind === "repository") continue;
    const items = entry.files.get(result.path);
    if (items === undefined) entry.files.set(result.path, [result]);
    else items.push(result);
  }
  return [...groups.values()].map(({ repo, revision, files }) =>
    object(["repo", repo], ["revision", revision], ["files", [...files].map(([path, items]) => file(path, items))]),
  );
}

function exclusion(entry: ScopeExclusion): JsonObject {
  return object(
    ["qualifier", entry.qualifier],
    ["value", entry.value],
    ["negated", entry.negated],
    ["reason", entry.reason],
    ["repos", entry.repositories],
  );
}

export function search(page: CodeSearchPage): JsonObject {
  return object(
    ["repos", group(page.results)],
    ["incomplete", coverage(page.repositories)],
    ["reasons", reasons(page.execution, page.repositories)],
    ["ignored", ignored(page.scope)],
    ["exclusions", (page.scope?.exclusions ?? []).map(exclusion)],
    ["scopeReduced", page.scopeReduced],
    ["truncated", page.outputTruncated],
    ["notSearched", page.unsearchedTexts],
    ["next", page.continuation],
    ["status", page.status],
  );
}

// Matches whose declaration could not be read are left out; their repository is reported in incomplete.
export function lookup(page: CodeSymbolLookupPage): JsonObject {
  const groups = new Map<string, { repo: string; revision: string; files: Map<string | null, JsonObject[]> }>();
  for (const match of page.matches) {
    if (match.status !== "found" || match.symbol === null) continue;
    const key = JSON.stringify([match.repository, match.revision]);
    let entry = groups.get(key);
    if (entry === undefined) {
      entry = { repo: match.repository, revision: match.revision, files: new Map() };
      groups.set(key, entry);
    }
    const symbols = entry.files.get(match.path);
    const value = symbol(match.symbol, match.snippet);
    if (symbols === undefined) entry.files.set(match.path, [value]);
    else symbols.push(value);
  }
  return object(
    [
      "repos",
      [...groups.values()].map(({ repo, revision, files }) =>
        object(
          ["repo", repo],
          ["revision", revision],
          ["files", [...files].map(([path, symbols]) => object(["path", path], ["symbols", symbols]))],
        ),
      ),
    ],
    ["incomplete", coverage(page.repositories)],
    ["reasons", reasons(page.execution, page.repositories)],
    ["ignored", ignored(page.scope)],
    ["scopeReduced", page.scopeReduced],
    ["truncated", page.outputTruncated],
    ["more", page.hasMore],
    ["status", page.status],
  );
}

export function completions(result: CodeCompletions): JsonObject {
  return object(
    ["suggestions", [...result.suggestions]],
    ["more", result.hasMore],
    ["scopeReduced", result.scopeReduced],
    ["truncated", result.outputTruncated],
    ["reasons", reasons(result.execution)],
    ["status", result.status],
  );
}

export function readFile(value: CodeFileResult): JsonObject {
  const head: Member[] = [
    ["repo", value.repository],
    ["path", value.path],
    ["revision", value.revision],
  ];
  const { lines, bytes: span } = value;
  if (value.status !== "found" || lines === null || span === null)
    return object(...head, ["currentRevision", value.currentRevision], ["status", value.status]);
  const content = value.content;
  const { decoded, trimmed, supported } = decodeStrict(content, span.end < value.fileSizeBytes);
  // Trimmed bytes belong to one character on the last line, or start a new line after a kept line break.
  const lineBreak = decoded > 0 && content[decoded - 1] === 0x0a;
  const endLine = !trimmed ? lines.end : decoded === 0 ? lines.start - 1 : lineBreak ? lines.end - 1 : lines.end;
  const partial = trimmed ? !lineBreak : value.lastLinePartial;
  const truncated = value.truncated || trimmed;
  // A cut line is not continued: the next read starts after it, also when none of its characters fit.
  const last = partial && decoded === 0 ? lines.start : endLine;
  return object(
    ...head,
    ["language", value.language],
    ["lines", [lines.start, endLine]],
    ["lineCount", value.lineCount],
    ["encoding", supported ? "utf-8" : "unsupported"],
    ["text", supported ? new TextDecoder().decode(content.subarray(0, decoded)) : null],
    ["truncated", truncated],
    ["lastLinePartial", partial],
    ["nextLine", truncated && last < value.lineCount ? last + 1 : null],
    ["status", value.status],
  );
}

function relative(path: string, directory: string): string {
  const prefix = `${directory}/`;
  return directory && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function tree(page: CodeTreePage, directory: string): JsonObject {
  return {
    ...object(["revision", page.revision], ["currentRevision", page.currentRevision]),
    dir: directory,
    ...object(
      ["dirs", page.entries.filter((e) => e.directory).map((e) => relative(e.path, directory))],
      [
        "files",
        page.entries.filter((e) => !e.directory).map((e) => ({ name: relative(e.path, directory), size: e.sizeBytes })),
      ],
      ["reasons", reasons(page.execution)],
      ["next", page.continuation],
      ["status", page.status],
    ),
  };
}

export function symbols(page: CodeSymbolPage): JsonObject {
  return object(
    ["revision", page.revision],
    ["currentRevision", page.currentRevision],
    [
      "symbols",
      page.symbols.map((s) => ({
        id: s.id,
        ...object(["name", s.name], ["kind", s.kind], ["lines", [s.lines.start, s.lines.end]], ["parent", s.parentId]),
      })),
    ],
    ["reasons", reasons(page.execution)],
    ["next", page.continuation],
    ["status", page.status],
  );
}

export function chunks(result: CodeChunkResult): JsonObject {
  return object(
    ["revision", result.revision],
    ["currentRevision", result.currentRevision],
    [
      "chunks",
      result.chunks.map((c) => ({
        lines: [c.lines.start, c.lines.end],
        bytes: [c.bytes.start, c.bytes.end],
        text: c.content,
      })),
    ],
    ["truncated", result.truncated],
    ["reasons", reasons(result.execution)],
    ["status", result.status],
  );
}

// ISO 8601 with the shortest fraction and an explicit UTC offset.
function timestamp(value: Date): string {
  return value.toISOString().replace(/\.?0*Z$/, "+00:00");
}

export function connection(info: ConnectionInfo): JsonObject {
  const selection = info.repositorySelection;
  return {
    tenant: info.tenantId,
    actor: info.actorId,
    connection: info.clientConnectionId,
    client: info.clientId,
    resource: info.resource,
    expires: timestamp(info.expiresAt),
    permissions: object(["repository", [...info.permissions.repository]], ["tenant", [...info.permissions.tenant]]),
    repos: { mode: selection.mode, ...object(["count", selection.count || null]) },
    status: "complete",
  };
}
