import type { CorfedoClient } from "@corfedo/client";
import { type CorfedoToolsOptions, createCorfedoTools as createTools } from "@corfedo/client/tools";
import { type JSONSchema7, jsonSchema, type Tool, tool } from "ai";

/** Corfedo tools keyed by tool name. */
export type CorfedoToolSet = Record<string, Tool<unknown, string>>;

/**
 * Creates AI SDK tools for a consumer-owned client without I/O. Each tool returns the exact JSON
 * text of the Corfedo tool layer and passes it to the model unchanged. Failures throw
 * `CorfedoToolError`, which the AI SDK reports to the model as a tool error; the call's abort
 * signal cancels the request.
 */
export function createCorfedoTools(client: CorfedoClient, options?: CorfedoToolsOptions): CorfedoToolSet {
  const tools = createTools(client, options);
  const set: CorfedoToolSet = {};
  for (const definition of tools.definitions) {
    const name = definition.name;
    set[name] = tool({
      description: definition.description,
      inputSchema: jsonSchema<unknown>(definition.inputSchema as JSONSchema7),
      execute: (input, { abortSignal }) => tools.execute(name, input, { signal: abortSignal }),
      toModelOutput: ({ output }) => ({ type: "text", value: output }),
    });
  }
  return set;
}
