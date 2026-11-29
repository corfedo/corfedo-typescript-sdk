// Framework-neutral Corfedo tools: definitions, argument validation, dispatch and result mapping.
// The tools own no model, conversation or loop; framework adapters build native tools from
// `definitions` and call `execute`.
import type { CorfedoClient } from "../client.js";
import { CorfedoError } from "../errors.js";
import { bind } from "./arguments.js";
import { instructions, type JsonSchema, select, type ToolDefinition, ToolGroup } from "./catalog.js";
import { CorfedoToolError } from "./errors.js";
import { executors } from "./execute.js";
import { stringify } from "./json.js";

export { CorfedoToolError, type CorfedoToolErrorDetails } from "./errors.js";
export { instructions, type JsonSchema, type ToolDefinition, ToolGroup };

const minimumResultBytes = 1024;
const maximumResultBytes = 2 * 1024 * 1024;

export interface CorfedoToolsOptions {
  /** Tool groups; default search, code and catalog. Diagnostics is opt-in. */
  readonly groups?: Iterable<ToolGroup> | undefined;
  /** Exact tool names added to the groups; with empty `groups` only these are selected. */
  readonly tools?: Iterable<string> | undefined;
  /** Largest result in UTF-8 bytes, 1,024–2,097,152; default 524,288. */
  readonly maximumResultBytes?: number | undefined;
}

export interface ToolExecutionOptions {
  /** Cancels the call; the call rejects with the signal's reason. */
  readonly signal?: AbortSignal | undefined;
}

/** Read-only tools bound to a consumer-owned client. */
export interface CorfedoTools {
  /** The selected tools in catalog order. */
  readonly definitions: readonly ToolDefinition[];
  /**
   * Validates the arguments, calls the API and returns the result as compact JSON text with exact
   * integers. Failures reject with `CorfedoToolError`; cancellation rejects with the signal's reason.
   */
  execute(name: string, input: unknown, options?: ToolExecutionOptions): Promise<string>;
}

/** Creates the tools without I/O. Unknown tool names fail. */
export function createCorfedoTools(client: CorfedoClient, options: CorfedoToolsOptions = {}): CorfedoTools {
  const maximum = options.maximumResultBytes ?? 512 * 1024;
  if (!Number.isInteger(maximum) || maximum < minimumResultBytes || maximum > maximumResultBytes)
    throw new RangeError("maximumResultBytes must be 1024–2097152.");
  const selected = select(options.groups, options.tools ?? []);
  const schemas = new Map<string, JsonSchema>(selected.map((entry) => [entry.definition.name, entry.schema]));
  const definitions = Object.freeze(selected.map((entry) => entry.definition));

  async function execute(name: string, input: unknown, call: ToolExecutionOptions = {}): Promise<string> {
    const schema = schemas.get(name);
    const executor = executors[name];
    if (schema === undefined || executor === undefined) throw new TypeError("Unknown or unselected Corfedo tool.");
    const values = bind(name, schema, input);
    let result: Awaited<ReturnType<typeof executor>>;
    try {
      result = await executor(client, values, call.signal);
    } catch (error) {
      if (error instanceof CorfedoError) throw CorfedoToolError.fromError(error);
      throw error;
    }
    const text = stringify(result);
    if (Buffer.byteLength(text, "utf8") > maximum)
      throw new CorfedoToolError(
        "OutputTooLarge",
        "Narrow the query or lower limit/maxBytes. No page entries or continuation were delivered.",
      );
    return text;
  }

  return { definitions, execute };
}
