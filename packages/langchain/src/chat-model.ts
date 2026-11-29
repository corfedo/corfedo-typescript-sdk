import type { AiClientTool, AiToolResult, CorfedoClient, JsonValue } from "@corfedo/client";
import {
  answerText,
  type ChatHistoryMessage,
  type ChatRequest,
  type CorfedoChatOptions,
  callId,
  finishMetadata,
  followTurn,
  metadataConversation,
  openTurn,
  readChatOptions,
  readTurn,
  turnFinish,
  turnUsage,
  unsupported,
} from "@corfedo/client/chat";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { BaseLanguageModelInput, StructuredOutputMethodOptions } from "@langchain/core/language_models/base";
import {
  BaseChatModel,
  type BaseChatModelCallOptions,
  type BaseChatModelParams,
  type BindToolsInput,
} from "@langchain/core/language_models/chat_models";
import {
  assembleStructuredOutputPipeline,
  createContentParser,
} from "@langchain/core/language_models/structured_output";
import {
  AIMessage,
  AIMessageChunk,
  type AIMessageChunkFields,
  type AIMessageFields,
  type BaseMessage,
  type UsageMetadata,
} from "@langchain/core/messages";
import { type ChatGeneration, ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import type { Runnable, RunnableConfig } from "@langchain/core/runnables";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { isSerializableSchema, type SerializableSchema } from "@langchain/core/utils/standard_schema";
import { type InteropZodType, isInteropZodSchema } from "@langchain/core/utils/types";

export interface ChatCorfedoCallOptions extends BaseChatModelCallOptions {
  /** Corfedo inputs of this call: conversation, profile, sources, references, limits and core tools. */
  corfedo?: CorfedoChatOptions;
  /** Client tools the caller runs; set by `bindTools`. */
  tools?: BindToolsInput[];
  /** The JSON Schema of a structured answer; set by `withStructuredOutput`. */
  outputSchema?: JsonValue;
}

export interface ChatCorfedoFields extends BaseChatModelParams {
  /** The consumer-owned client; closing it is the consumer's. */
  client: CorfedoClient;
}

/**
 * Corfedo's agent as a stateful LangChain chat model. The conversation lives in Corfedo: a call sends the new user
 * message, or the results of the client tool calls of the pending turn. The conversation is named by the
 * `corfedo.conversationId` call option or by the `response_metadata.corfedo` of the history's latest AI message;
 * without either the input must be one user message, which starts a conversation. The `corfedo` call option also
 * takes `sources`, `references`, `limits` and `tools`, which apply to calls that send a user message.
 *
 * `bindTools` declares client tools the caller runs. Corfedo's own tool calls run in Corfedo and are not
 * returned. `withStructuredOutput` asks for a structured answer, which a stream returns once after the run ends.
 * Answers come from the run's completion; streamed text is display output, and the message aggregated from a
 * stream includes the text of steps that end with tool calls. If text already streamed is discarded the stream
 * fails with `CorfedoOutputDiscardedError`; a run without an answer fails with `CorfedoRunError`. Sampling
 * settings, system messages and content other than text fail with `CorfedoUnsupportedInputError` before anything
 * is sent. Returned messages carry `response_metadata.corfedo` with the conversation and run IDs, the outcome and
 * the citation map. Aborting a call ends its subscription, not the run.
 */
export class ChatCorfedo extends BaseChatModel<ChatCorfedoCallOptions, AIMessageChunk> {
  readonly #client: CorfedoClient;

  static override lc_name(): string {
    return "ChatCorfedo";
  }

  constructor(fields: ChatCorfedoFields) {
    const { client, ...rest } = fields;
    super(rest);
    this.#client = client;
  }

  _llmType(): string {
    return "corfedo";
  }

  // Corfedo options of the run configuration (`configurable.corfedo`) reach calls made inside agents and graphs,
  // whose own call options do not; the call's `corfedo` option takes precedence per field.
  protected override _separateRunnableConfigFromCallOptionsCompat(
    options?: Partial<ChatCorfedoCallOptions>,
  ): [RunnableConfig, this["ParsedCallOptions"]] {
    const [config, callOptions] = super._separateRunnableConfigFromCallOptionsCompat(options);
    const configured = readChatOptions(config.configurable?.corfedo, "configurable.corfedo");
    const own = readChatOptions(callOptions.corfedo, "corfedo");
    if (configured !== undefined) callOptions.corfedo = { ...configured, ...own };
    return [config, callOptions];
  }

  override bindTools(
    tools: BindToolsInput[],
    kwargs?: Partial<ChatCorfedoCallOptions>,
  ): Runnable<BaseLanguageModelInput, AIMessageChunk, ChatCorfedoCallOptions> {
    return this.withConfig({ ...kwargs, tools });
  }

  override withStructuredOutput<RunOutput extends Record<string, unknown> = Record<string, unknown>>(
    outputSchema: InteropZodType<RunOutput> | SerializableSchema<RunOutput> | Record<string, unknown>,
    config?: StructuredOutputMethodOptions<false>,
  ): Runnable<BaseLanguageModelInput, RunOutput>;
  override withStructuredOutput<RunOutput extends Record<string, unknown> = Record<string, unknown>>(
    outputSchema: InteropZodType<RunOutput> | SerializableSchema<RunOutput> | Record<string, unknown>,
    config?: StructuredOutputMethodOptions<true>,
  ): Runnable<BaseLanguageModelInput, { raw: BaseMessage; parsed: RunOutput }>;
  override withStructuredOutput<RunOutput extends Record<string, unknown> = Record<string, unknown>>(
    outputSchema: InteropZodType<RunOutput> | SerializableSchema<RunOutput> | Record<string, unknown>,
    config?: StructuredOutputMethodOptions<boolean>,
  ):
    | Runnable<BaseLanguageModelInput, RunOutput>
    | Runnable<BaseLanguageModelInput, { raw: BaseMessage; parsed: RunOutput }> {
    if (config?.method !== undefined && config.method !== "jsonSchema")
      throw unsupported(`withStructuredOutput method ${config.method}`, "Structured answers use a JSON schema.");
    const schema =
      isInteropZodSchema(outputSchema) || isSerializableSchema(outputSchema)
        ? toJsonSchema(outputSchema)
        : outputSchema;
    const llm = this.withConfig({ outputSchema: schema as JsonValue });
    return assembleStructuredOutputPipeline(
      llm,
      createContentParser<RunOutput>(outputSchema as Record<string, unknown>),
      config?.includeRaw,
      config?.includeRaw === true ? "StructuredOutputRunnable" : "StructuredOutput",
    );
  }

  async _generate(messages: BaseMessage[], options: this["ParsedCallOptions"]): Promise<ChatResult> {
    const request = read(messages, options);
    const turn = readTurn(request);
    const run = openTurn(this.#client, turn, request, options.signal);
    for await (const _ of followTurn(run, false, turn.results !== undefined));
    const text = run.status === "ended" ? answerText(run) : "";
    const fields = {
      content: text,
      tool_calls: run.requiredCalls.map((call) => ({
        type: "tool_call" as const,
        id: call.callId,
        name: call.name,
        args: call.arguments as Record<string, unknown>,
      })),
      response_metadata: responseMetadata(run),
      ...usage(run),
    } as AIMessageFields;
    const message = new AIMessage(fields);
    const generation: ChatGeneration = { text, message };
    return { generations: [generation] };
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const request = read(messages, options);
    const turn = readTurn(request);
    const run = openTurn(this.#client, turn, request, options.signal);
    for await (const update of followTurn(run, !turn.structured, turn.results !== undefined)) {
      if (update.kind !== "text") continue;
      const chunk = new ChatGenerationChunk({ text: update.text, message: new AIMessageChunk(update.text) });
      yield chunk;
      await runManager?.handleLLMNewToken(update.text, undefined, undefined, undefined, undefined, { chunk });
    }
    // A run without an answer fails the call; a structured answer is the final chunk's text.
    let text = "";
    if (run.status === "ended") {
      const answer = answerText(run);
      if (turn.structured) text = answer;
    }
    // Metadata merges by concatenating strings, so only the final chunk carries it.
    const chunk = new ChatGenerationChunk({
      text,
      message: new AIMessageChunk({
        content: text,
        tool_call_chunks: run.requiredCalls.map((call, index) => ({
          type: "tool_call_chunk" as const,
          id: call.callId,
          name: call.name,
          args: JSON.stringify(call.arguments),
          index,
        })),
        response_metadata: responseMetadata(run),
        ...usage(run),
      } as AIMessageChunkFields),
    });
    yield chunk;
    if (text.length > 0)
      await runManager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, { chunk });
  }
}

function responseMetadata(run: Parameters<typeof finishMetadata>[0]): Record<string, unknown> {
  const finish = turnFinish(run);
  return { corfedo: finishMetadata(run), finish_reason: finish === "toolCalls" ? "tool_calls" : finish };
}

// The message field types of the default message structure omit `usage_metadata`, which the messages carry at run time.
function usage(run: Parameters<typeof turnUsage>[0]): { usage_metadata?: UsageMetadata } {
  const tokens = turnUsage(run);
  if (tokens === undefined) return {};
  return {
    usage_metadata: {
      input_tokens: tokens.inputTokens,
      output_tokens: tokens.outputTokens,
      total_tokens: tokens.inputTokens + tokens.outputTokens,
      input_token_details: { cache_read: tokens.cachedInputTokens },
    },
  };
}

// Sampling and generation settings belong to the profile.
function read(messages: BaseMessage[], options: ChatCorfedoCallOptions): ChatRequest {
  if ((options.stop?.length ?? 0) > 0) throw unsupported("stop", "Generation settings are the profile's.");
  if (options.tool_choice !== undefined && options.tool_choice !== "auto")
    throw unsupported("tool_choice", "Generation settings are the profile's.");
  const clientTools: AiClientTool[] = (options.tools ?? []).map((tool) => {
    const definition = convertToOpenAITool(tool);
    if (definition.type !== "function") throw unsupported("tool", "Only functions the caller runs can be declared.");
    return {
      name: definition.function.name,
      description: definition.function.description ?? "",
      parameters: (definition.function.parameters ?? { type: "object", properties: {} }) as JsonValue,
    };
  });
  return {
    messages: messages.map(message),
    options: readChatOptions(options.corfedo, "corfedo"),
    clientTools,
    outputSchema: options.outputSchema,
  };
}

function message(value: BaseMessage): ChatHistoryMessage {
  switch (value.type) {
    case "human":
      return { role: "user", text: text(value.content) };
    case "ai": {
      const metadata = (value as AIMessage).response_metadata as { corfedo?: unknown } | undefined;
      return { role: "assistant", conversationId: metadataConversation(metadata?.corfedo) };
    }
    case "tool":
      return { role: "tool", conversationId: undefined, results: () => [result(value)] };
    case "system":
      throw unsupported("system message", "Instructions are the profile's.");
    default:
      throw unsupported(`${value.type} message`, "Only user, AI and tool messages can be read.");
  }
}

function text(content: BaseMessage["content"]): string | undefined {
  if (typeof content === "string") return content;
  let joined = "";
  for (const block of content) {
    if (block.type !== "text" || typeof block.text !== "string") return undefined;
    joined += block.text;
  }
  return joined;
}

// A tool message with the error status is the error the model receives.
function result(value: BaseMessage): AiToolResult {
  const tool = value as BaseMessage & { tool_call_id: unknown; status?: string };
  const id = callId(tool.tool_call_id, "tool message tool_call_id");
  const content = text(tool.content);
  if (content === undefined) throw unsupported("tool message content", "A tool result is text.");
  return tool.status === "error" ? { callId: id, error: content } : { callId: id, output: content };
}
