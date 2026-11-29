import { type CorfedoError, CorfedoFailure, type ListDependencies, type ListPackageUses } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import { failure, fixedClient, rejection, response, Script } from "./fixtures.js";

const HOST = "acme.corfedo.example";
const HEADING = { advisoryId: "GHSA-6q48-6c7w-9gw2", severity: "critical", classification: "vulnerability" };
const FINDING = {
  findingId: "193",
  repository: "acme/api",
  advisory: HEADING,
  ecosystem: "pypi",
  package: "certifi",
  origin: "installed",
  version: "2026.10.18",
  manifestPath: "uv.lock",
  severity: "critical",
  fixedVersions: ["2026.10.19"],
  state: "open",
  firstDetectedAt: "2026-10-26T16:50:11Z",
};
const COVERAGE = {
  analysed: 3,
  notAnalysed: [{ state: "failed", repositories: 1 }],
  gaps: [{ ecosystem: "pypi", kind: "manifestsWithoutLockfile", files: 2, repositories: 1 }],
  transitiveNotRecorded: [],
};

const DEPENDENCY = {
  ecosystem: "pypi",
  name: "certifi",
  canonicalName: "certifi",
  origin: "installed",
  version: "2026.10.18",
  directness: "transitive",
  files: [{ path: "uv.lock", kind: "lockfile", uses: [{ contexts: [] }] }],
};
const ADVISORY = {
  heading: HEADING,
  aliases: [],
  records: [],
  affectedPackages: [],
  affectedInWorkspace: [],
  affectedTruncated: false,
  weaknesses: [],
};
const encoder = new TextEncoder();
const decode = (body: Uint8Array) => (body.byteLength === 0 ? undefined : JSON.parse(new TextDecoder().decode(body)));

function text(body: string | Uint8Array, coverage?: string, contentType = "text/plain; charset=utf-8") {
  const headers: Record<string, string> = { "content-type": contentType };
  if (coverage !== undefined) headers["x-corfedo-coverage"] = coverage;
  return response(undefined, 200, headers, typeof body === "string" ? encoder.encode(body) : body);
}

const uses = (revision: string, nextCursor: string | null) => ({
  uses: [
    {
      repository: "acme/api",
      directness: "direct",
      origin: "installed",
      version: "1.0",
      files: [{ path: "uv.lock", kind: "lockfile", uses: [{ contexts: [] }] }],
    },
  ],
  total: 2,
  revision,
  nextCursor,
});

describe("dependency and security reads", () => {
  it("use their routes and the server default limits", async () => {
    const script = new Script();
    script.route("POST", HOST, "/api/v1/dependencies", () =>
      response({ repository: "github.com/acme/api", state: "partial", gaps: [], dependencies: [DEPENDENCY] }),
    );
    script.route("POST", HOST, "/api/v1/packages/complete", () =>
      response({ packages: [], hasMore: false, coverage: COVERAGE }),
    );
    script.route("POST", HOST, "/api/v1/packages/usage", () =>
      response({
        canonicalName: "certifi",
        versions: [],
        usingRepositories: 0,
        declaredOnlyRepositories: 0,
        coverage: COVERAGE,
        advisoriesSupported: true,
        revision: "r1",
      }),
    );
    script.route("POST", HOST, "/api/v1/packages/uses", () => response(uses("r1", null)));
    script.route("POST", HOST, "/api/v1/security/findings", () =>
      response({ findings: [FINDING], total: 1, totalCapped: false }),
    );
    script.route("POST", HOST, "/api/v1/security/finding", () =>
      response({
        finding: FINDING,
        matchKind: "listedVersion",
        lastSeenAt: "2026-10-26T16:50:11Z",
        coverageState: "scanned",
        matches: [],
        instances: [],
        declarations: [],
        relatedFindings: [],
      }),
    );
    script.route("POST", HOST, "/api/v1/security/package-findings", () => response({ versions: [] }));
    script.route("POST", HOST, "/api/v1/security/advisories", () =>
      response({ advisories: [], total: 0, totalCapped: false }),
    );
    script.route("GET", HOST, "/api/v1/security/advisories/GHSA-6q48-6c7w-9gw2", () => response(ADVISORY));
    script.route("GET", HOST, "/api/v1/security/advisories/a%2Fb", () => response(ADVISORY));
    const api = fixedClient(script);
    const page = await api.dependencies.list({ repository: "acme/api" });
    expect([page.state, page.dependencies[0]?.files[0]?.kind]).toEqual(["partial", "lockfile"]);
    await api.packages.complete({ ecosystem: "nuget", name: "Npgsql", versionPrefix: "" });
    const usage = await api.packages.getUsage({ ecosystem: "pypi", name: "certifi" });
    expect([usage.revision, usage.coverage.analysed, usage.coverage.notAnalysed[0]?.state]).toEqual([
      "r1",
      3,
      "failed",
    ]);
    expect([usage.coverage.gaps[0]?.kind, usage.coverage.gaps[0]?.files]).toEqual(["manifestsWithoutLockfile", 2]);
    await api.packages.listUses({ ecosystem: "pypi", name: "certifi" });
    const [finding] = (await api.security.listFindings({})).findings;
    expect([finding?.findingId, finding?.fixedVersions]).toEqual(["193", ["2026.10.19"]]);
    expect((await api.security.getFinding({ repository: "acme/api", findingId: "193" })).coverageState).toBe("scanned");
    await api.security.listPackageFindings({ ecosystem: "pypi", name: "certifi" });
    await api.security.listAdvisories({ affectedOnly: true });
    expect((await api.security.getAdvisory("GHSA-6q48-6c7w-9gw2")).heading.advisoryId).toBe("GHSA-6q48-6c7w-9gw2");
    // An ID is one path segment.
    await api.security.getAdvisory("a/b");
    expect(script.requests.slice(0, 8).map((request) => decode(request.body))).toEqual([
      { repository: "acme/api", vulnerable: false, limit: 50 },
      { ecosystem: "nuget", name: "Npgsql", versionPrefix: "", limit: 10 },
      { ecosystem: "pypi", name: "certifi" },
      { ecosystem: "pypi", name: "certifi", limit: 50 },
      { states: [], severities: [], classifications: [], sort: "severity", limit: 50 },
      { repository: "acme/api", findingId: "193" },
      { ecosystem: "pypi", name: "certifi" },
      { severities: [], affectedOnly: true, limit: 50 },
    ]);
  });

  it("ask for text and carry the coverage header", async () => {
    const script = new Script();
    script.route("POST", HOST, "/api/v1/dependencies", () => text("## acme/api\ndependencies: partial\n", "partial"));
    script.route("POST", HOST, "/api/v1/security/finding", () => text("finding 193 GHSA-6q48-6c7w-9gw2\n", "failed"));
    script.route("POST", HOST, "/api/v1/packages/complete", () => text("nuget/npgsql (Npgsql)\n"));
    script.route("POST", HOST, "/api/v1/packages/uses", () => text("rows: 2\n"));
    script.route("POST", HOST, "/api/v1/security/findings", () => text("GHSA-6q48-6c7w-9gw2 critical open\n"));
    script.route("POST", HOST, "/api/v1/security/advisories", () => text("advisories ✓\n"));
    script.route("GET", HOST, "/api/v1/security/advisories/CVE-2026-1234", () => text("CVE-2026-1234 high\n"));
    const api = fixedClient(script);
    expect(await api.dependencies.listText({ repository: "acme/api" })).toEqual({
      text: "## acme/api\ndependencies: partial\n",
      state: "partial",
    });
    expect(await api.security.getFindingText({ repository: "acme/api", findingId: "193" })).toEqual({
      text: "finding 193 GHSA-6q48-6c7w-9gw2\n",
      coverageState: "failed",
    });
    expect(await api.packages.completeText({ prefix: "Npg" })).toBe("nuget/npgsql (Npgsql)\n");
    expect(await api.packages.listUsesText({ ecosystem: "pypi", name: "certifi" })).toBe("rows: 2\n");
    expect(await api.security.listFindingsText({})).toBe("GHSA-6q48-6c7w-9gw2 critical open\n");
    expect(await api.security.listAdvisoriesText({})).toBe("advisories ✓\n");
    expect(await api.security.getAdvisoryText("CVE-2026-1234")).toBe("CVE-2026-1234 high\n");
    expect(new Set(script.requests.map((request) => request.headers.get("accept")))).toEqual(new Set(["text/plain"]));
  });

  it.each([
    ["no coverage", () => text("dependencies\n")],
    ["a malformed coverage", () => text("dependencies\n", "some day")],
    ["another charset", () => text("dependencies\n", "partial", "text/plain; charset=iso-8859-1")],
    ["invalid UTF-8", () => text(new Uint8Array([0xff, 0x0a]), "partial", "text/plain")],
    ["JSON", () => response({ repository: "github.com/acme/api", state: "partial", gaps: [], dependencies: [] })],
  ])("treat text with %s as a protocol mismatch", async (_, answer) => {
    const script = new Script();
    script.route("POST", HOST, "/api/v1/dependencies", answer);
    const error = (await rejection(
      fixedClient(script).dependencies.listText({ repository: "acme/api" }),
    )) as CorfedoError;
    expect(error.failure).toBe(CorfedoFailure.ProtocolIncompatible);
  });

  it("keep a coverage label this version does not know", async () => {
    const script = new Script();
    script.route("POST", HOST, "/api/v1/dependencies", () => text("dependencies\n", "someday"));
    expect(await fixedClient(script).dependencies.listText({ repository: "acme/api" })).toEqual({
      text: "dependencies\n",
      state: "someday",
    });
  });

  it("keep text failures typed", async () => {
    const script = new Script();
    const scope = "corfedo:repositories:security:read";
    script.route("POST", HOST, "/api/v1/security/findings", () => failure("missing_scope", 403, { scope }));
    script.route("GET", HOST, "/api/v1/security/advisories/GHSA-0000", () => failure("not_found", 404));
    const api = fixedClient(script);
    const missing = (await rejection(api.security.listFindingsText({}))) as CorfedoError;
    expect([missing.failure, missing.scope]).toEqual([CorfedoFailure.AccessDenied, scope]);
    const unknown = (await rejection(api.security.getAdvisoryText("GHSA-0000"))) as CorfedoError;
    expect(unknown.failure).toBe(CorfedoFailure.ReferenceUnavailable);
  });

  it("hold a row's uses by file and page by row", async () => {
    const row = {
      ...DEPENDENCY,
      files: [
        {
          path: "src/Api/packages.lock.json",
          kind: "lockfile",
          uses: [
            { location: "L12", contexts: ["net10.0"] },
            { location: "L40", contexts: [] },
          ],
        },
        { path: "uv.lock", kind: "lockfile", uses: [{ contexts: [] }] },
      ],
    };
    const script = new Script();
    const pages = [
      { repository: "github.com/acme/api", state: "scanned", gaps: [], dependencies: [row], nextCursor: "d1" },
      { repository: "github.com/acme/api", state: "scanned", gaps: [], dependencies: [DEPENDENCY] },
    ];
    script.route("POST", HOST, "/api/v1/dependencies", () => response(pages.shift()));
    const api = fixedClient(script);
    const listed = [];
    for await (const page of api.pages.dependencies({ repository: "acme/api", limit: 1 })) listed.push(page);
    const files = listed[0]?.dependencies[0]?.files ?? [];
    expect(files.map((file) => [file.path, file.uses.map((use) => [use.location, use.contexts])])).toEqual([
      [
        "src/Api/packages.lock.json",
        [
          ["L12", ["net10.0"]],
          ["L40", []],
        ],
      ],
      ["uv.lock", [[null, []]]],
    ]);
    expect(listed.map((page) => page.dependencies.length)).toEqual([1, 1]);
    expect(script.requests.map((recorded) => decode(recorded.body).cursor)).toEqual([undefined, "d1"]);
  });

  it("say whether advisories are checked for a row or why not", async () => {
    const pinned = {
      ...DEPENDENCY,
      ecosystem: "githubActions",
      name: "actions/checkout",
      canonicalName: "actions/checkout",
      origin: "action",
      version: "de0fac2e4500dabe0009e67214ff5f5447ce83dd",
      directness: "direct",
      security: {
        check: "commitOrDigestPin",
        openFindings: 0,
        uncertainFindings: 0,
        severity: null,
        partialOverlaps: 0,
      },
      files: [{ path: ".github/workflows/ci.yml", kind: "manifest", uses: [{ contexts: ["build"] }] }],
    };
    const script = new Script();
    script.route("POST", HOST, "/api/v1/dependencies", () =>
      response({
        repository: "github.com/acme/api",
        state: "scanned",
        securityState: "scanned",
        gaps: [],
        dependencies: [pinned],
      }),
    );
    const page = await fixedClient(script).dependencies.list({ repository: "acme/api" });
    expect(page.dependencies[0]?.security?.check).toBe("commitOrDigestPin");
  });

  it("say why a declared dependency's files have no installed version", async () => {
    const declared = {
      ...DEPENDENCY,
      origin: "declared",
      version: "^18.2.0",
      directness: "direct",
      files: [
        {
          path: "packages/template/package.json",
          kind: "manifest",
          declaredReason: "notMatchedToLockfile",
          uses: [{ contexts: [] }],
        },
        { path: "site/package.json", kind: "manifest", declaredReason: "someday", uses: [{ contexts: [] }] },
      ],
    };
    const use = {
      repository: "github.com/acme/api",
      version: "v0.3.8",
      origin: "declared",
      directness: "direct",
      files: [{ path: "go.mod", kind: "manifest", declaredReason: "noLockfileFormat", uses: [{ contexts: [] }] }],
    };
    const script = new Script();
    script.route("POST", HOST, "/api/v1/dependencies", () =>
      response({ repository: "github.com/acme/api", state: "scanned", gaps: [], dependencies: [declared] }),
    );
    script.route("POST", HOST, "/api/v1/packages/uses", () => response({ uses: [use], total: 1, revision: "r1" }));
    const client = fixedClient(script);
    const page = await client.dependencies.list({ repository: "acme/api" });
    expect(page.dependencies[0]?.files.map((file) => file.declaredReason)).toEqual(["notMatchedToLockfile", "someday"]);
    const uses = await client.packages.listUses({ ecosystem: "go", name: "golang.org/x/text" });
    expect(uses.uses[0]?.files[0]?.declaredReason).toBe("noLockfileFormat");
  });

  it("count the advisories that affect only some of a declared range's versions", async () => {
    const declared = {
      ...DEPENDENCY,
      origin: "declared",
      version: "^4.3.4",
      directness: "direct",
      security: { check: "checked", openFindings: 1, uncertainFindings: 0, severity: "low", partialOverlaps: 2 },
      files: [{ path: "package.json", kind: "manifest", uses: [{ contexts: [] }] }],
    };
    const use = {
      repository: "github.com/acme/api",
      version: "^4.3.4",
      origin: "declared",
      directness: "direct",
      files: [{ path: "package.json", kind: "manifest", uses: [{ contexts: [] }], partialOverlaps: 2 }],
    };
    const detail = {
      finding: { ...FINDING, origin: "declaredRange", version: "^4.3.4", state: "uncertain" },
      matchKind: "declaredRange",
      uncertainReason: "conditionalRange",
      lastSeenAt: "2026-10-26T16:50:11Z",
      coverageState: "scanned",
      matches: [],
      instances: [],
      declarations: [],
      relatedFindings: [],
    };
    const script = new Script();
    script.route("POST", HOST, "/api/v1/dependencies", () =>
      response({ repository: "github.com/acme/api", state: "scanned", gaps: [], dependencies: [declared] }),
    );
    script.route("POST", HOST, "/api/v1/packages/uses", () => response({ uses: [use], total: 1, revision: "r1" }));
    script.route("POST", HOST, "/api/v1/security/finding", () => response(detail));
    const client = fixedClient(script);
    const page = await client.dependencies.list({ repository: "acme/api" });
    expect(page.dependencies[0]?.security?.partialOverlaps).toBe(2);
    const uses = await client.packages.listUses({ ecosystem: "npm", name: "debug" });
    expect(uses.uses[0]?.files[0]?.partialOverlaps).toBe(2);
    const read = await client.security.getFinding({ repository: "acme/api", findingId: "193" });
    expect([read.finding.origin, read.matchKind, read.uncertainReason]).toEqual([
      "declaredRange",
      "declaredRange",
      "conditionalRange",
    ]);
  });

  it("hold a package use's files with their uses' contexts and findings", async () => {
    const use = {
      repository: "github.com/acme/api",
      commit: "0123456789abcdef0123456789abcdef01234567",
      version: "v4",
      origin: "action",
      directness: "direct",
      files: [
        { path: ".github/workflows/ci.yml", kind: "manifest", uses: [{ contexts: ["build"] }, { contexts: ["test"] }] },
        {
          path: ".github/workflows/release.yml",
          kind: "manifest",
          uses: [{ contexts: ["publish"] }],
          findings: [{ findingId: "12", state: "open", advisoryId: "GHSA-6q48-6c7w-9gw2" }],
        },
      ],
    };
    const script = new Script();
    script.route("POST", HOST, "/api/v1/packages/uses", () => response({ uses: [use], total: 1, revision: "r1" }));
    const page = await fixedClient(script).packages.listUses({ ecosystem: "githubActions", name: "actions/checkout" });
    const row = page.uses[0];
    expect([row?.repository, row?.version, row?.origin]).toEqual(["github.com/acme/api", "v4", "action"]);
    expect(
      row?.files.map((file) => [file.path, file.uses.map((x) => x.contexts), file.findings.map((x) => x.findingId)]),
    ).toEqual([
      [".github/workflows/ci.yml", [["build"], ["test"]], []],
      [".github/workflows/release.yml", [["publish"]], ["12"]],
    ]);
  });

  it("keep the first revision across package use pages", async () => {
    const script = new Script();
    const pages = [uses("r1", "c1"), uses("r2", null)];
    script.route("POST", HOST, "/api/v1/packages/uses", () => response(pages.shift()));
    const findings = [
      { findings: [FINDING], nextCursor: "f1", total: 1, totalCapped: false },
      { findings: [], total: 1, totalCapped: false },
    ];
    script.route("POST", HOST, "/api/v1/security/findings", () => response(findings.shift()));
    const api = fixedClient(script);
    const request: ListPackageUses = { ecosystem: "pypi", name: "certifi", limit: 1 };
    const revisions: string[] = [];
    for await (const page of api.pages.packageUses(request)) revisions.push(page.revision);
    expect(revisions).toEqual(["r1", "r2"]);
    expect([request.cursor, request.revision]).toEqual([undefined, undefined]);
    let count = 0;
    for await (const _ of api.pages.securityFindings({ states: ["open"] })) count++;
    expect(count).toBe(2);
    const sent = script.requests.map((recorded) => decode(recorded.body));
    expect(sent.slice(0, 2).map((body) => [body.cursor, body.revision])).toEqual([
      [undefined, undefined],
      ["c1", "r1"],
    ]);
    expect(sent.slice(2).map((body) => body.cursor)).toEqual([undefined, "f1"]);
  });

  it("reject invalid requests before sending", async () => {
    const script = new Script();
    const api = fixedClient(script);
    const blank: ListDependencies = { repository: " " };
    const calls = [
      () => api.dependencies.list(blank),
      () => api.dependencies.list({ repository: "acme/api", limit: 101 }),
      () => api.dependencies.listText({ repository: "acme/api", cursor: "" }),
      () => api.packages.complete({ prefix: "a", limit: 21 }),
      () => api.packages.getUsage({ ecosystem: "npm", name: "" }),
      () => api.packages.listUses({ ecosystem: "npm", name: "a", origin: "installed" }),
      () => api.security.listFindings({ limit: 0 }),
      () => api.security.getFinding({ repository: "acme/api", findingId: "0" }),
      () => api.security.getFindingText({ repository: "acme/api", findingId: "x1" }),
      () => api.security.listAdvisories({ limit: 0 }),
      () => api.security.getAdvisory(" "),
    ];
    for (const call of calls) {
      const error = (await rejection(call())) as CorfedoError;
      expect(error.failure).toBe(CorfedoFailure.InvalidRequest);
    }
    expect(script.requests).toEqual([]);
  });
});
