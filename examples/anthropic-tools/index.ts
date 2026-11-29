// Answers a question about code with Claude through the Anthropic SDK and Corfedo tools.
//
// The application owns the loop: Corfedo supplies the tool definitions and executes each tool call.
// Failures the model can work around return as error results; failures with `requiresConsumer`
// end the run. The request falls back to another model when Claude declines it.
// Usage: CORFEDO_API_KEY_FILE=key.json ANTHROPIC_API_KEY=... node index.ts "How are search requests parsed?"
import Anthropic from "@anthropic-ai/sdk";
import { CorfedoClient } from "@corfedo/client";
import { CorfedoToolError, type CorfedoTools, createCorfedoTools } from "@corfedo/client/tools";

async function call(
  tools: CorfedoTools,
  block: Anthropic.Beta.BetaToolUseBlock,
): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
  try {
    const output = await tools.execute(block.name, block.input);
    return { type: "tool_result", tool_use_id: block.id, content: output };
  } catch (error) {
    if (!(error instanceof CorfedoToolError) || error.requiresConsumer) throw error;
    return { type: "tool_result", tool_use_id: block.id, content: error.message, is_error: true };
  }
}

async function answer(tools: CorfedoTools, question: string): Promise<string> {
  const anthropic = new Anthropic();
  const declarations: Anthropic.Beta.BetaTool[] = tools.definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    input_schema: definition.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
  }));
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: question }];
  for (;;) {
    const response = await anthropic.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      system: "Answer questions about code. Search with the Corfedo tools and cite repository paths.",
      tools: declarations,
      messages,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (response.stop_reason === "refusal") throw new Error("The request was declined.");
    if (response.stop_reason !== "tool_use")
      return response.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    messages.push({ role: "assistant", content: response.content });
    const calls = response.content.filter((block) => block.type === "tool_use");
    messages.push({ role: "user", content: await Promise.all(calls.map((block) => call(tools, block))) });
  }
}

const file = process.env.CORFEDO_API_KEY_FILE;
if (!file) throw new Error("Set CORFEDO_API_KEY_FILE to an API-key file.");

const client = CorfedoClient.fromApiKeyFile(file);
try {
  console.log(await answer(createCorfedoTools(client), process.argv[2] ?? "How are search requests parsed?"));
} finally {
  await client.close();
}
