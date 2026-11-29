// Answers a question about code with a LangChain agent and Corfedo tools.
// Usage: CORFEDO_API_KEY_FILE=key.json ANTHROPIC_API_KEY=... node index.ts "How are search requests parsed?"
import { CorfedoClient } from "@corfedo/client";
import { createCorfedoLangChainTools } from "@corfedo/langchain";
import { createAgent } from "langchain";

const file = process.env.CORFEDO_API_KEY_FILE;
if (!file) throw new Error("Set CORFEDO_API_KEY_FILE to an API-key file.");

const client = CorfedoClient.fromApiKeyFile(file);
try {
  const agent = createAgent({
    model: process.env.LANGCHAIN_MODEL ?? "anthropic:claude-sonnet-5-5",
    tools: createCorfedoLangChainTools(client),
    systemPrompt: "Answer questions about code. Search with the Corfedo tools and cite repository paths.",
  });
  const result = await agent.invoke({
    messages: [{ role: "user", content: process.argv[2] ?? "How are search requests parsed?" }],
  });
  console.log(result.messages.at(-1)?.content);
} finally {
  await client.close();
}
