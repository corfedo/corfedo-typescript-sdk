# @corfedo/ai-sdk

Give your [Vercel AI SDK](https://ai-sdk.dev) 7 model Corfedo's code search tools, or use Corfedo AI as the model.
Apache-2.0.

```sh
npm install @corfedo/ai-sdk @corfedo/client ai
```

```ts
import { CorfedoClient } from "@corfedo/client";
import { createCorfedoTools } from "@corfedo/ai-sdk";
import { generateText, isStepCount } from "ai";

const client = CorfedoClient.fromApiKeyFile(process.env.CORFEDO_API_KEY_FILE!);
const result = await generateText({ model, tools: createCorfedoTools(client), stopWhen: isStepCount(10), prompt });
```

Each tool returns JSON text. When a tool fails, the model gets the error and the loop continues. Failures your
application must handle have `CorfedoToolError.requiresConsumer` set. Find them in the `tool-error` parts of the
steps.

## Use Corfedo AI as the model

Calls need an API key with the **Search and read code** and **Ask Corfedo AI** permissions, or a browser sign-in
with the `corfedo:ai:invoke` and `corfedo:repositories:code:read` scopes.

```ts
import { createCorfedoLanguageModel } from "@corfedo/ai-sdk";
import { generateText, isStepCount } from "ai";

const model = createCorfedoLanguageModel(client);
const first = await generateText({
  model,
  prompt: "How are failed payments retried?",
  providerOptions: { corfedo: { sources: { mode: "only", repositories: [{ kind: "name", name: "acme/payments" }] } } },
});
const next = await generateText({
  model,
  messages: [{ role: "user", content: "How are failed payments retried?" }, ...first.response.messages, { role: "user", content: "And refunds?" }],
});
```

Corfedo keeps the conversation and answers with its own tools and the profile an administrator set for API access.
What it accepts:

- One new user message per call, as text. The conversation comes from
  `providerOptions.corfedo.conversationId` or from the `providerMetadata.corfedo` that the model
  attached to the previous response's messages; earlier messages are not sent. Without a
  conversation the prompt must be exactly one user message, which starts one.
- Function tools are client tools the AI SDK runs. When the agent calls them, the step ends with
  their tool calls; the next step sends only their results. JSON and text results are sent as
  output, error and denied results as errors. Corfedo's own tool calls appear as provider-executed
  dynamic tool calls with their results.
- `providerOptions.corfedo`: `conversationId`, `sources`, `references`, `limits` and `tools`
  (Corfedo's core tools). The last four apply to calls that send a user message. Other keys are
  rejected.
- `responseFormat` with a JSON schema (`Output.object`) asks for a structured answer. A stream then
  returns no step text, only the answer once the run ends.
- System messages, files, temperature, top-p, top-k, penalties, seed, maximum output tokens, stop
  sequences, reasoning and a tool choice other than `auto` fail with `CorfedoUnsupportedInputError`
  before anything is sent. Instructions and generation settings belong to the profile.

Use the final result as the answer. Streamed text is for display and includes the text
of steps that end with tool calls. If text already streamed is discarded, for example after the
run recovered from a crash, the stream fails with `CorfedoOutputDiscardedError`; the run continues
and its answer can be read with `client.ai.getRun(runId)`. A run that ends without an answer fails
with `CorfedoRunError` and its outcome. A dropped connection is recovered inside the call. Message
parts carry `providerMetadata.corfedo` with the conversation and run IDs; the finish adds the
outcome and the citation map of the answer's `cite:` links. Aborting a call ends its subscription,
not the run; `client.ai.cancel(runId)` cancels the run.

See the [repository README](https://github.com/corfedo/corfedo-typescript-sdk).

Guide: [docs.corfedo.ai](https://docs.corfedo.ai/connect/sdks/typescript/).
