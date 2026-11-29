import type { CorfedoClient } from "@corfedo/client";
import { type CorfedoToolsOptions, createCorfedoTools } from "@corfedo/client/tools";
import { type DynamicStructuredTool, tool } from "@langchain/core/tools";
import type { JSONSchema } from "@langchain/core/utils/json_schema";

/**
 * Creates LangChain structured tools for a consumer-owned client without I/O. Each tool returns the
 * exact JSON text of the Corfedo tool layer as its content. Failures throw `CorfedoToolError`; an
 * agent's tool node turns it into an error message for the model. The run's abort signal cancels
 * the request.
 */
export function createCorfedoLangChainTools(
  client: CorfedoClient,
  options?: CorfedoToolsOptions,
): DynamicStructuredTool[] {
  const tools = createCorfedoTools(client, options);
  return tools.definitions.map((definition) => {
    const name = definition.name;
    return tool((input: unknown, config) => tools.execute(name, input, { signal: config?.signal }), {
      name,
      description: definition.description,
      schema: definition.inputSchema as JSONSchema,
      responseFormat: "content",
    }) as DynamicStructuredTool;
  });
}
