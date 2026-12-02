<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/corfedo-logo-dark.svg">
    <img src="docs/images/corfedo-logo-light.svg" alt="Corfedo" width="280">
  </picture>
</p>

<h1 align="center">Corfedo TypeScript SDK</h1>

<p align="center">
  <a href="https://github.com/corfedo/corfedo-typescript-sdk/actions/workflows/ci.yml"><img src="https://github.com/corfedo/corfedo-typescript-sdk/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@corfedo/client"><img src="https://img.shields.io/npm/v/@corfedo/client.svg?label=%40corfedo%2Fclient" alt="@corfedo/client on npm"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-22.12%2B-5FA04E.svg" alt="Node.js 22.12+"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://docs.corfedo.ai/connect/sdks/typescript/"><img src="https://img.shields.io/badge/docs-docs.corfedo.ai-783B56.svg" alt="Documentation"></a>
</p>

<p align="center"><strong>Search and read code across every repository your Corfedo workspace indexes, and ask Corfedo AI, from TypeScript.</strong></p>

[Corfedo](https://corfedo.ai) is a self-hosted code search and AI service. It indexes the repositories you choose
across your code hosts and answers searches and questions across them, for people and coding agents.
This repository holds the TypeScript and JavaScript packages for its public HTTP API, as ES modules for Node.js 22.12
or later:

| Package | What it gives you |
| --- | --- |
| [`@corfedo/client`](packages/client) | Framework-independent client for the public read API and Corfedo AI; `@corfedo/client/tools` holds the framework-neutral tools |
| [`@corfedo/ai-sdk`](packages/ai-sdk) | Tools and Corfedo AI as a language model for the Vercel AI SDK 7 (peer `ai`) |
| [`@corfedo/langchain`](packages/langchain) | Tools and Corfedo AI as a chat model for LangChain.js (peer `@langchain/core` 1.x) |

## Install

```sh
npm install @corfedo/client
npm install @corfedo/client @corfedo/ai-sdk ai                    # Vercel AI SDK
npm install @corfedo/client @corfedo/langchain @langchain/core langchain   # LangChain.js
```

## Quick start

In your Corfedo workspace, open **Connect** › **Manage connections**, select **Create API key** with the **Search and read code** permission
and download its key file. Set `CORFEDO_API_KEY_FILE` to its path.

```ts
import { CorfedoClient } from "@corfedo/client";

const client = CorfedoClient.fromApiKeyFile(process.env.CORFEDO_API_KEY_FILE!);
try {
  const page = await client.search.search({ query: "where are search requests parsed" });
  for (const result of page.results) if (result.kind === "file" && "path" in result) console.log(result.repository, result.path);
} finally {
  await client.close();
}
```

`query` uses one syntax: bare words are ranked by relevance, `"…"` matches an exact phrase, `/…/` is a regular
expression, and uppercase `AND`, `OR` and `NOT` combine them, as in the query `"RetryPolicy" OR /retr(y|ies)\b/`.
Single quotes do not delimit a phrase. Filters such as `repo:`, `file:` and `depends_on:` narrow the search.

A person can sign in through the browser instead, for local tools:

```ts
import { CorfedoAuthentication, CorfedoClient } from "@corfedo/client";

const credentials = await CorfedoAuthentication.signIn({ apiBaseUri: "https://corfedo.example.com/" });
const client = new CorfedoClient(credentials);
```

Without `renew`, a browser sign-in works until its access token expires. For a client that runs longer, pass a
`renew` callback that refreshes and stores the session (see [keeping a session](docs/authentication.md#keeping-a-session)).

## Give your model Corfedo's tools

Give the model your application already runs Corfedo's tools:

```ts
import { createCorfedoTools } from "@corfedo/ai-sdk";
import { generateText, isStepCount } from "ai";

const result = await generateText({ model, tools: createCorfedoTools(client), stopWhen: isStepCount(10), prompt });
```

`createCorfedoLangChainTools(client)` from `@corfedo/langchain` returns LangChain structured
tools for `createAgent`. Tools return JSON text; tool failures are `CorfedoToolError`s whose
messages are safe to show to the model. Other frameworks and provider SDKs use
`createCorfedoTools` from `@corfedo/client/tools` directly: pass its `definitions` to the model and
its tool calls to `execute`. See [`examples/`](examples) for OpenAI, Anthropic and AI SDK agents.

## Ask Corfedo AI

Ask Corfedo AI about your code through `client.ai`, or use it as the model in either framework. AI calls need an API
key with the **Search and read code** and **Ask Corfedo AI** permissions, or a browser sign-in with the
`corfedo:ai:invoke` and `corfedo:repositories:code:read` scopes. The conversation lives in Corfedo, so a call sends only the new user message or
the results of the agent's client tool calls:

```ts
import { createCorfedoLanguageModel } from "@corfedo/ai-sdk";
import { streamText } from "ai";

const result = streamText({ model: createCorfedoLanguageModel(client), prompt: "How are failed payments retried?" });
for await (const text of result.textStream) process.stdout.write(text);
```

`ChatCorfedo` from `@corfedo/langchain` is the LangChain chat model.
[`@corfedo/ai-sdk`](packages/ai-sdk) and [`@corfedo/langchain`](packages/langchain) list what each model accepts.

## Documentation

- [TypeScript SDK guide](https://docs.corfedo.ai/connect/sdks/typescript/), [Vercel AI SDK](https://docs.corfedo.ai/connect/frameworks/vercel-ai-sdk/) and [LangChain](https://docs.corfedo.ai/connect/frameworks/langchain/) on docs.corfedo.ai
- [API keys](docs/api-keys.md) and [authentication](docs/authentication.md)
- [Changelog](CHANGELOG.md)

## Related repositories

- [corfedo-dotnet-sdk](https://github.com/corfedo/corfedo-dotnet-sdk): .NET client with Microsoft.Extensions.AI integration
- [corfedo-python-sdk](https://github.com/corfedo/corfedo-python-sdk): Python client with LangChain and Pydantic AI integrations
- [corfedo-install](https://github.com/corfedo/corfedo-install): installer for self-hosted Corfedo on Docker or Kubernetes

## Development

```sh
pnpm install --frozen-lockfile
pnpm check-contract
node scripts/check-version.ts
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm run pack
pnpm test:package
```

`node scripts/prepare-preview-packages.ts` builds preview packages for testing before a release. Their version
comes from the sources, such as `0.0.1-preview.sa919f8ee023d1139`, so the same sources always give the same version.
The tarballs and `manifest.json` go to `artifacts/packages/<version>/`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). The bundled API contract has its own notice in
[contracts/NOTICE](contracts/NOTICE). Corfedo names, logos and brand assets are reserved and not covered by these
licenses.
