// Signs in through the system browser, searches as the signed-in user, then refreshes the session.
//
// For local tools. The SDK persists nothing: the application keeps `credentials` (its tokens are
// secrets) together with their proof key. The default proof key lives in process memory, so a
// session ends with the process unless the application supplies its own `ProofKey`.
// Usage: node index.ts https://corfedo.example.com/ "where are search requests parsed"
import { CorfedoAuthentication, CorfedoClient } from "@corfedo/client";

const apiBaseUri = process.argv[2];
if (!apiBaseUri) throw new Error("Usage: node index.ts <API base URL> [query]");
const query = process.argv[3] ?? "where are search requests parsed";

let credentials = await CorfedoAuthentication.signIn({ apiBaseUri });
const { tenantId, actorId } = credentials.binding;
console.log(`Signed in to tenant ${tenantId} as ${actorId}; expires ${credentials.expiresAt.toISOString()}.`);

const client = new CorfedoClient(credentials);
try {
  const page = await client.search.search({ query });
  console.log(`${page.results.length} results, status ${page.status}`);
} finally {
  await client.close();
}

// A client never refreshes a human session. Before the access token expires, refresh, keep the
// replacement (refresh tokens rotate), verify it and create a new client with it.
credentials = await CorfedoAuthentication.refresh(credentials);
credentials = await CorfedoAuthentication.verify(credentials);
console.log(`Refreshed; expires ${credentials.expiresAt.toISOString()}.`);
