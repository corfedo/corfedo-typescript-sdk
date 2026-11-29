import { CorfedoError, CorfedoFailure, type SearchCode } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import { fixedClient, PATH, REPOSITORY, REVISION, rejection, response, Script } from "./fixtures.js";

const PREFIX = "/api/v1/";
type Body = Record<string, unknown>;

function scripted(
  script: Script,
  route: string,
  pages: (count: number, body: Body) => unknown,
  method = "POST",
): Body[] {
  const sent: Body[] = [];
  script.route(method, "acme.corfedo.example", PREFIX + route, (request) => {
    const body: Body =
      request.body.byteLength > 0
        ? JSON.parse(new TextDecoder().decode(request.body))
        : Object.fromEntries(request.url.searchParams);
    sent.push(body);
    return response(pages(sent.length, body));
  });
  return sent;
}

async function drain(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const pages: unknown[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

async function failure(promise: Promise<unknown>): Promise<CorfedoError> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(CorfedoError);
  return error as CorfedoError;
}

describe("page traversals", () => {
  it("snapshot the search request and keep partial pages", async () => {
    const script = new Script();
    const sent = scripted(script, "search", (count) => ({
      status: "partial",
      continuation: count === 1 ? "next" : null,
      scopeReduced: true,
      outputTruncated: true,
    }));
    const repositories = [{ kind: "id" as const, repositoryId: 7n }];
    const request: SearchCode = { query: '"original" OR /orig.*/', scope: { repositories }, options: { pageSize: 3 } };
    const pages = fixedClient(script).pages.search(request);
    request.query = "changed";
    repositories.length = 0;
    (request.options as { pageSize: number }).pageSize = 99;
    let seen = 0;
    for await (const page of pages) {
      seen++;
      expect(page).toMatchObject({ status: "partial", scopeReduced: true, outputTruncated: true });
      page.continuation = "consumer-change";
    }
    expect(seen).toBe(2);
    for (const body of sent) {
      expect(body.query).toBe('"original" OR /orig.*/');
      expect((body.scope as Body).repositories).toEqual([{ kind: "id", repositoryId: "7" }]);
      expect((body.options as Body).pageSize).toBe(3);
    }
    expect(sent[0]?.continuation).toBeUndefined();
    expect(sent[1]?.continuation).toBe("next");
  });

  it("end a tree traversal with a stale page", async () => {
    const script = new Script();
    const current = "fedcba9876543210fedcba9876543210fedcba98";
    const sent = scripted(script, "code/tree", (count) =>
      count === 1
        ? {
            status: "found",
            repository: REPOSITORY,
            revision: REVISION,
            entries: [{ path: "src", directory: true }],
            continuation: "next",
          }
        : { status: "stale", repository: REPOSITORY, currentRevision: current },
    );
    const pages = await drain(fixedClient(script).pages.tree({ repository: REPOSITORY }));
    expect(pages).toMatchObject([
      { status: "found" },
      { status: "stale", entries: [], continuation: null, currentRevision: current },
    ]);
    expect(sent.map((body) => body.continuation)).toEqual([undefined, "next"]);
  });

  it.each([
    ["search", (c: ReturnType<typeof fixedClient>) => c.pages.search({ query: "q" }), { status: "complete" }],
    [
      "code/symbols",
      (c: ReturnType<typeof fixedClient>) => c.pages.fileSymbols({ repository: REPOSITORY, path: PATH }),
      { status: "found", repository: REPOSITORY, path: PATH },
    ],
  ])("continue %s with the returned continuation", async (route, traverse, page) => {
    const script = new Script();
    const sent = scripted(script, route, (count) => ({ ...page, ...(count === 1 ? { continuation: "next" } : {}) }));
    expect(await drain(traverse(fixedClient(script)))).toHaveLength(2);
    expect(sent.map((body) => body.continuation)).toEqual([undefined, "next"]);
  });

  it("continue a symbol search with its declaration totals on each page", async () => {
    const script = new Script();
    const hit = (name: string, id: number) => ({
      kind: "symbol",
      repository: REPOSITORY,
      repositoryId: "5",
      revision: REVISION,
      status: "found",
      path: PATH,
      symbol: { id, name, kind: "method", bytes: { start: "0", end: "9" }, lines: { start: 1, end: 2 } },
    });
    const declarationTotals = {
      declarations: "2",
      repositories: [{ repositoryId: "5", repository: REPOSITORY, declarations: "2" }],
      languages: [{ language: "C#", declarations: "2" }],
      complete: true,
    };
    const sent = scripted(script, "search", (count) => ({
      status: "complete",
      resultType: "symbol",
      results: [count === 1 ? hit("Run", 1) : hit("RunAsync", 2)],
      declarationTotals,
      ...(count === 1 ? { continuation: "next" } : {}),
    }));
    const pages = await drain(fixedClient(script).pages.search({ query: "sym:Run type:symbol" }));
    expect(pages).toMatchObject([
      { resultType: "symbol", results: [{ symbol: { name: "Run" } }], continuation: "next" },
      { resultType: "symbol", results: [{ symbol: { name: "RunAsync" } }], continuation: null },
    ]);
    expect(pages.map((page) => (page as Body).declarationTotals)).toEqual([
      {
        declarations: 2n,
        repositories: [{ repositoryId: 5n, repository: REPOSITORY, declarations: 2n }],
        languages: [{ language: "C#", declarations: 2n }],
        complete: true,
      },
      expect.objectContaining({ declarations: 2n }),
    ]);
    expect(sent.map((body) => [body.query, body.continuation])).toEqual([
      ["sym:Run type:symbol", undefined],
      ["sym:Run type:symbol", "next"],
    ]);
  });

  it.each([
    [1, CorfedoFailure.PaginationLimitReached, 1],
    [5, CorfedoFailure.ContinuationInvalid, 2],
  ])("stop cycles and page limits without an extra fetch (maximum %i)", async (maximumPages, expected, calls) => {
    const script = new Script();
    const sent = scripted(script, "search", () => ({ status: "complete", continuation: "same" }));
    const error = await failure(drain(fixedClient(script).pages.search({ query: "q" }, { maximumPages })));
    expect(error.failure).toBe(expected);
    expect(sent).toHaveLength(calls);
  });

  it("treat a cursor equal to the initial continuation as a cycle", async () => {
    const script = new Script();
    const sent = scripted(script, "search", () => ({ status: "complete", continuation: "start" }));
    const error = await failure(drain(fixedClient(script).pages.search({ query: "q", continuation: "start" })));
    expect(error.failure).toBe(CorfedoFailure.ContinuationInvalid);
    expect(sent).toHaveLength(1);
  });

  it("are single use and bounded", async () => {
    const script = new Script();
    scripted(script, "search", () => ({ status: "complete" }));
    const client = fixedClient(script);
    const traversal = client.pages.search({ query: "q" });
    expect(await drain(traversal)).toHaveLength(1);
    expect(() => traversal[Symbol.asyncIterator]()).toThrow(TypeError);
    for (const options of [{ maximumPages: 0 }, { maximumPages: 10_001 }, { timeout: 0 }, { timeout: 1_800_001 }])
      expect(() => client.pages.search({ query: "q" }, options)).toThrow(RangeError);
  });

  it("end with DeadlineExceeded when the traversal timeout passes", async () => {
    const script = new Script();
    script.route("POST", "acme.corfedo.example", `${PREFIX}search`, () => new Promise<Response>(() => {}));
    const error = await failure(drain(fixedClient(script).pages.search({ query: "q" }, { timeout: 50 })));
    expect(error.failure).toBe(CorfedoFailure.DeadlineExceeded);
    expect(error.operationId).toBe("pageTraversal");
  });

  it("reject with the caller's reason when cancelled", async () => {
    const script = new Script();
    script.route("POST", "acme.corfedo.example", `${PREFIX}search`, () => new Promise<Response>(() => {}));
    const controller = new AbortController();
    const pending = rejection(drain(fixedClient(script).pages.search({ query: "q" }, { signal: controller.signal })));
    const reason = new Error("stop");
    controller.abort(reason);
    expect(await pending).toBe(reason);
  });

  it("follow repository page cursors", async () => {
    const script = new Script();
    const next: Record<number, string> = { 1: "first/page", 2: "second+page" };
    const sent = scripted(
      script,
      "repositories",
      (count) => ({
        repositories: [{ repositoryId: String(count), name: `r${count}` }],
        nextCursor: next[count] ?? null,
      }),
      "GET",
    );
    expect(await drain(fixedClient(script).pages.repositories({ limit: 1 }))).toHaveLength(3);
    expect(sent).toEqual([{ limit: "1" }, { limit: "1", cursor: "first/page" }, { limit: "1", cursor: "second+page" }]);
  });

  it("reject repository pages that repeat a cursor", async () => {
    const script = new Script();
    scripted(script, "repositories", () => ({ repositories: [], nextCursor: "same" }), "GET");
    const client = fixedClient(script);
    expect((await failure(drain(client.pages.repositories()))).failure).toBe(CorfedoFailure.ContinuationInvalid);
    expect(() => client.pages.repositories({ limit: 0 })).toThrow(CorfedoError);
  });
});
