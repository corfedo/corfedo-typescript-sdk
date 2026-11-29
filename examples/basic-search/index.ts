// Searches with an API key, prints paths, snippets and coverage for up to two pages, then reads the
// start of the first file found.
// Usage: CORFEDO_API_KEY_FILE=key.json node index.ts "where are search requests parsed"
import { CorfedoClient, CorfedoError, CorfedoFailure, isUnknownVariant } from "@corfedo/client";

const file = process.env.CORFEDO_API_KEY_FILE;
if (!file) throw new Error("Set CORFEDO_API_KEY_FILE to an API-key file.");
const query = process.argv[2] ?? "where are search requests parsed";

const client = CorfedoClient.fromApiKeyFile(file);
try {
  let first: { repository: string; path: string } | undefined;
  try {
    for await (const page of client.pages.search({ query, options: { pageSize: 10 } }, { maximumPages: 2 })) {
      for (const result of page.results) {
        // Results of a kind this SDK version does not know are skipped.
        if (isUnknownVariant(result) || result.kind !== "file") continue;
        first ??= result;
        console.log(`${result.repository}/${result.path}`);
        const snippet = result.contentMatch?.chunks[0]?.content;
        if (snippet) console.log(`  ${snippet.split("\n")[0]}`);
      }
      console.log(`status: ${page.status}`);
      for (const coverage of page.repositories)
        if (coverage.state !== "complete") console.log(`incomplete: ${coverage.repositoryId} (${coverage.state})`);
    }
  } catch (error) {
    // The traversal stops at maximumPages while more pages remain.
    if (!(error instanceof CorfedoError && error.failure === CorfedoFailure.PaginationLimitReached)) throw error;
    console.log("more results are available");
  }

  if (first) {
    const read = await client.code.readFile({ ...first, lines: { start: 1, end: 20 } });
    if (read.status === "found") {
      console.log(`\n${read.repository}/${read.path} at ${read.revision}:`);
      console.log(new TextDecoder().decode(read.content));
    }
  }
} catch (error) {
  // Messages are fixed text; the failure, server code and correlation ID identify the cause.
  if (!(error instanceof CorfedoError)) throw error;
  console.error(`${error.message} (${error.serverCode ?? error.failure}, correlation ${error.correlationId})`);
  process.exitCode = 1;
} finally {
  await client.close();
}
