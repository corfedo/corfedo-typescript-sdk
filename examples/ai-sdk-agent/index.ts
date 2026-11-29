// Answers a question about code with the Vercel AI SDK and Corfedo tools.
// The model is an AI Gateway model ID (AI_GATEWAY_API_KEY); any AI SDK model works.
// Usage: CORFEDO_API_KEY_FILE=key.json node index.ts "How are search requests parsed?"
import { createCorfedoTools } from "@corfedo/ai-sdk";
import { CorfedoClient } from "@corfedo/client";
import { generateText, isStepCount } from "ai";

const file = process.env.CORFEDO_API_KEY_FILE;
if (!file) throw new Error("Set CORFEDO_API_KEY_FILE to an API-key file.");

const client = CorfedoClient.fromApiKeyFile(file);
try {
  const result = await generateText({
    model: process.env.AI_MODEL ?? "anthropic/claude-sonnet-5-5",
    tools: createCorfedoTools(client),
    stopWhen: isStepCount(10),
    system: "Answer questions about code. Search with the Corfedo tools and cite repository paths.",
    prompt: process.argv[2] ?? "How are search requests parsed?",
  });
  console.log(result.text);
} finally {
  await client.close();
}
