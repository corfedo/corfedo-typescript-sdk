// Answers a question about code with the OpenAI Agents SDK and Corfedo tools, built from the
// framework-neutral tool layer. Strict mode stays off: Corfedo tools have optional arguments.
// Usage: CORFEDO_API_KEY_FILE=key.json OPENAI_API_KEY=... node index.ts "How are search requests parsed?"
import { CorfedoClient } from "@corfedo/client";
import { CorfedoToolError, createCorfedoTools } from "@corfedo/client/tools";
import { Agent, run, type ToolInputParameters, tool } from "@openai/agents";

// The SDK types non-strict schemas as open objects; Corfedo schemas are closed, which it accepts at runtime.
type NonStrictSchema = Extract<ToolInputParameters, { additionalProperties: true }>;

const file = process.env.CORFEDO_API_KEY_FILE;
if (!file) throw new Error("Set CORFEDO_API_KEY_FILE to an API-key file.");

const client = CorfedoClient.fromApiKeyFile(file);
try {
  const corfedo = createCorfedoTools(client);
  const tools = corfedo.definitions.map((definition) =>
    tool({
      name: definition.name,
      description: definition.description,
      parameters: definition.inputSchema as NonStrictSchema,
      strict: false,
      execute: (input, _context, details) => corfedo.execute(definition.name, input, { signal: details?.signal }),
      // Failures that need the application end the run; the model can work around the rest.
      errorFunction: (_context, error) => {
        if (error instanceof CorfedoToolError && !error.requiresConsumer) return error.message;
        throw error;
      },
    }),
  );
  const agent = new Agent({
    name: "Code search",
    instructions: "Answer questions about code. Search with the Corfedo tools and cite repository paths.",
    tools,
  });
  const result = await run(agent, process.argv[2] ?? "How are search requests parsed?");
  console.log(result.finalOutput);
} finally {
  await client.close();
}
