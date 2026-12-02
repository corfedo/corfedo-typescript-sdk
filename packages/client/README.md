# @corfedo/client

Search and read code across the indexed repositories your connection can access, and ask Corfedo AI, from TypeScript and
JavaScript. Sign in with an API key or through the browser. ES modules for Node.js 22.12 or later. Apache-2.0.

```sh
npm install @corfedo/client
```

In your Corfedo workspace, open **Connect** › **Manage connections**, select **Create API key** with the **Search and read code** permission
and download its key file. Set `CORFEDO_API_KEY_FILE` to its path.

```ts
import { CorfedoClient } from "@corfedo/client";

const client = CorfedoClient.fromApiKeyFile(process.env.CORFEDO_API_KEY_FILE!);
try {
  const page = await client.search.search({ query: "where are search requests parsed" });
} finally {
  await client.close();
}
```

`@corfedo/client/tools` holds the framework-neutral AI tools: `createCorfedoTools(client)` returns
tool `definitions` (name, description, JSON Schema) and `execute(name, input)`, which returns the
result as JSON text. Optionally add its `instructions` to the system prompt so the model knows that masked credentials
appear as a run of `*`.

See the [repository README](https://github.com/corfedo/corfedo-typescript-sdk) for sign-in,
framework adapters and examples.

Guide: [docs.corfedo.ai](https://docs.corfedo.ai/connect/sdks/typescript/).
