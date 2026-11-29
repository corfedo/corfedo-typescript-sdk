# @corfedo/client

Framework-independent client for Corfedo's public code-search API: API-key and browser sign-in
authentication with DPoP, the read operations, bounded pagination and typed failures. ES modules
for Node.js 22.12 or later. Apache-2.0.

```sh
npm install @corfedo/client
```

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
result as exact JSON text. Its `instructions` is optional text for the agent's system prompt: it
explains that a run of `*` in a credential is masked by the index. `@corfedo/client/chat` holds the framework-neutral parts of the chat
models in `@corfedo/ai-sdk` and `@corfedo/langchain`.

See the [repository README](https://github.com/corfedo/corfedo-typescript-sdk) for sign-in,
framework adapters and examples.

Guide: [docs.corfedo.ai](https://docs.corfedo.ai/connect/sdks/typescript/).
