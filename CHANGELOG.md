# Changelog

All notable changes to `@corfedo/client`, `@corfedo/ai-sdk` and `@corfedo/langchain`, which are
released together with one version. Versions follow Semantic Versioning; each release is tagged
`v<version>`.

## Unreleased

- `@corfedo/client`: `SendAiMessage.clientMessageId` is optional. A message without one gets a new ID per call,
  which the SDK's resends inside that call keep; set it to repeat a message across calls or processes.

## 0.0.1

First public release.

- `@corfedo/client`: client for the public read API with the 10 code-search read operations (one search with the query syntax), bounded pagination,
  typed failures (`CorfedoError`, `CorfedoFailure`; unknown and ambiguous repository names carry candidate names) and models generated from the pinned API
  contract; API-key authentication with DPoP-bound tokens, connection pinning, renewal and
  quarantine, with the key file loaded synchronously (`CorfedoClient.fromApiKeyFile`); human sign-in through the system browser with the Corfedo SDK Client ID Metadata Document URL as the default client ID, refresh and verification; human-session clients renew through an optional consumer callback (`renew`).
- `@corfedo/client`: `client.ai` for Corfedo's agent: messages and client tool results, streamed
  or waited for, with recovery inside one call; reattach, runs, profiles and API conversations.
- `@corfedo/client`: `client.contexts` lists, reads, creates, changes and deletes saved contexts; sign-in can
  request `corfedo:tenant:contexts:read`, `corfedo:tenant:contexts:write` and
  `corfedo:tenant:workspace-contexts:write`.
- `@corfedo/client`: `client.dependencies`, `client.packages` and `client.security` for the dependency and security
  reads (a dependency row holds its uses by file, each use with its contexts; `packages.listUses` returns which repositories use a package, each with its files, their uses' contexts and their findings), with `…Text` methods for the record text the read tools return (with the coverage state for a dependency list
  and a finding) and cursor traversals in `client.pages`.
- `@corfedo/client/tools`: framework-neutral AI tools, 10 tools with exact JSON results and safe
  errors.
- `@corfedo/client/chat`: the framework-neutral parts of the chat models.
- `@corfedo/ai-sdk`: tools for the Vercel AI SDK 7 (7.0.32 or later) and Corfedo's agent as a
  language model (`createCorfedoLanguageModel`).
- `@corfedo/langchain`: tools for LangChain.js and Corfedo's agent as a chat model (`ChatCorfedo`).
- `@corfedo/client`: `client.scope.lookup` with `target: "owners"` suggests owners for `org:` filters: repository
  namespaces with their repository count. The `lookup_scope` tool accepts `owners`.
