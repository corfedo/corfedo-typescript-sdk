# @corfedo/langchain

Give your [LangChain.js](https://js.langchain.com) agent Corfedo's code search tools, or use Corfedo AI as its chat
model. Needs `@langchain/core` 1.x. Apache-2.0.

```sh
npm install @corfedo/langchain @corfedo/client @langchain/core langchain
```

```ts
import { CorfedoClient } from "@corfedo/client";
import { createCorfedoLangChainTools } from "@corfedo/langchain";
import { createAgent } from "langchain";

const client = CorfedoClient.fromApiKeyFile(process.env.CORFEDO_API_KEY_FILE!);
const agent = createAgent({ model, tools: createCorfedoLangChainTools(client) });
```

Each tool returns JSON text. `createAgent` returns tool failures to the
model as error messages and continues, including failures that need the application
(`CorfedoToolError.requiresConsumer`).

## Use Corfedo AI as the chat model

Calls need an API key with the **Search and read code** and **Ask Corfedo AI** permissions, or a browser sign-in
with the `corfedo:ai:invoke` and `corfedo:repositories:code:read` scopes.

```ts
import { ChatCorfedo } from "@corfedo/langchain";
import { createAgent } from "langchain";

const agent = createAgent({ model: new ChatCorfedo({ client }), tools: [readLocalFile] });
const state = await agent.invoke(
  { messages: [{ role: "user", content: "How are failed payments retried?" }] },
  { configurable: { corfedo: { sources: { mode: "only", repositories: [{ kind: "name", name: "acme/payments" }] } } } },
);
```

Corfedo keeps the conversation and answers with its own tools and the profile an administrator set for API access.
What it accepts:

- One new user message per call, as text. The conversation comes from the `corfedo` options or
  from the `response_metadata.corfedo` of the history's latest AI message; earlier messages are not
  sent. Without a conversation the input must be exactly one user message, which starts one.
- Tools bound with `bindTools` are client tools the caller runs. When the agent calls them, the AI
  message carries their tool calls; the next call sends only the trailing tool messages' results.
  A tool message with the `error` status is sent as an error. Corfedo's own tool calls run in
  Corfedo and are not returned.
- Corfedo options: `conversationId`, `sources`, `references`, `limits` and `tools` (Corfedo's
  core tools). The last four apply to calls that send a user message. Set them in the `corfedo` call option
  (`invoke`, `withConfig`) or in `configurable.corfedo` of the run configuration, which also reaches calls inside
  agents and graphs. Where both set a field, the call option applies. Other keys are rejected.
- `withStructuredOutput(schema)` asks for a structured answer (JSON Schema method only). A stream
  then returns no step text, only the answer once the run ends.
- System messages, content other than text, `stop` and a `tool_choice` other than `auto` fail
  with `CorfedoUnsupportedInputError` before anything is sent. Instructions and generation
  settings belong to the profile.

Use the final message as the answer. Streamed chunks are for display, and a message
aggregated from a stream includes the text of steps that end with tool calls. If text already
streamed is discarded, for example after the run recovered from a crash, the stream fails with
`CorfedoOutputDiscardedError`; the run continues and its answer can be read with
`client.ai.getRun(runId)`. A run that ends without an answer fails with `CorfedoRunError` and its
outcome. A dropped connection is recovered inside the call. AI messages carry
`response_metadata.corfedo` with the conversation and run IDs, the outcome and the citation map of
the answer's `cite:` links, and `usage_metadata`. Aborting a call ends its subscription, not the
run; `client.ai.cancel(runId)` cancels the run.

See the [repository README](https://github.com/corfedo/corfedo-typescript-sdk).

Guide: [docs.corfedo.ai](https://docs.corfedo.ai/connect/sdks/typescript/).
