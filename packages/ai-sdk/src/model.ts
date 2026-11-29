import type { AiClientTool, AiToolResult, CorfedoClient, JsonValue } from "@corfedo/client";
import {
  answerText,
  type ChatHistoryMessage,
  type ChatRequest,
  type ChatTurn,
  type ChatUpdate,
  callId,
  finishMetadata,
  followTurn,
  metadataConversation,
  openTurn,
  readChatOptions,
  readTurn,
  turnFinish,
  turnMetadata,
  turnUsage,
  unsupported,
} from "@corfedo/client/chat";
import type { LanguageModel } from "ai";

/** Corfedo's agent as an AI SDK language model (specification v4). */
export type CorfedoLanguageModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type CallOptions = Parameters<CorfedoLanguageModel["doStream"]>[0];
type Message = CallOptions["prompt"][number];
type StreamResult = Awaited<ReturnType<CorfedoLanguageModel["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type GenerateResult = Awaited<ReturnType<CorfedoLanguageModel["doGenerate"]>>;
type Content = GenerateResult["content"][number];
type Usage = GenerateResult["usage"];
type ToolResultOutput = Extract<Message, { role: "tool" }>["content"][number] & { type: "tool-result" };

/**
 * Creates Corfedo's agent as a stateful AI SDK language model for a consumer-owned client, without I/O. The
 * conversation lives in Corfedo: a call sends the prompt's new user message, or the results of the client tool
 * calls of the pending turn. The conversation is named by `providerOptions.corfedo.conversationId` or by the
 * Corfedo metadata of the prompt's latest assistant or tool message; without either the prompt must be one user
 * message, which starts a conversation. `providerOptions.corfedo` also takes `sources`,
 * `references`, `limits` and `tools`, which apply to calls that send a user message.
 *
 * Function tools become client tools the AI SDK runs; Corfedo's own tool calls are provider-executed dynamic
 * tool calls with their results. `responseFormat` with a JSON schema asks for a structured answer, which a
 * streaming call returns once after the run ends. Answers come from the run's completion; streamed text is
 * display output and includes the text of steps that end with tool calls. If text already streamed is discarded
 * the stream fails with `CorfedoOutputDiscardedError`; a run without an answer fails with `CorfedoRunError`.
 * Sampling settings, system messages and content other than text fail with `CorfedoUnsupportedInputError`
 * before anything is sent. Message parts carry `providerMetadata.corfedo` with the conversation and run IDs;
 * the finish adds the outcome and the citation map. Aborting a call ends its subscription, not the run.
 */
export function createCorfedoLanguageModel(client: CorfedoClient): CorfedoLanguageModel {
  return {
    specificationVersion: "v4",
    provider: "corfedo",
    modelId: "corfedo",
    supportedUrls: {},
    doGenerate: (options) => generate(client, options),
    doStream: async (options) => ({ stream: stream(client, options) }),
  };
}

async function generate(client: CorfedoClient, options: CallOptions): Promise<GenerateResult> {
  const request = read(options);
  const turn = readTurn(request);
  const run = openTurn(client, turn, request, options.abortSignal);
  const content: Content[] = [];
  for await (const update of followTurn(run, false, turn.results !== undefined)) {
    const part = toolPart(update, run);
    if (part !== undefined) content.push(part);
  }
  const metadata = { corfedo: turnMetadata(run) };
  if (run.status === "ended") content.push({ type: "text", text: answerText(run), providerMetadata: metadata });
  else for (const call of run.requiredCalls) content.push(clientCall(call, metadata));
  return {
    content,
    finishReason: finishReason(run),
    usage: usage(run),
    providerMetadata: { corfedo: finishMetadata(run) },
    response: { id: run.runId as string, ...(run.profileId === undefined ? {} : { modelId: run.profileId }) },
    warnings: [],
  };
}

// Input is read before the stream exists, so unsupported input rejects the call itself.
function stream(client: CorfedoClient, options: CallOptions): ReadableStream<StreamPart> {
  const request = read(options);
  const parts = streamParts(client, options, request, readTurn(request));
  return new ReadableStream<StreamPart>({
    async pull(controller) {
      try {
        const next = await parts.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await parts.return(undefined);
    },
  });
}

async function* streamParts(
  client: CorfedoClient,
  options: CallOptions,
  request: ChatRequest,
  turn: ChatTurn,
): AsyncGenerator<StreamPart> {
  const run = openTurn(client, turn, request, options.abortSignal);
  yield { type: "stream-start", warnings: [] };
  // Each step's text is one text part; text a snapshot adds to an earlier step opens another.
  let open: string | undefined;
  let parts = 0;
  for await (const update of followTurn(run, !turn.structured, turn.results !== undefined)) {
    const metadata = { corfedo: turnMetadata(run) };
    if (update.kind === "text") {
      const id = `${run.runId}:${update.step}`;
      if (open !== undefined && !open.startsWith(`${id}:`)) {
        yield { type: "text-end", id: open, providerMetadata: metadata };
        open = undefined;
      }
      if (open === undefined) {
        open = `${id}:${++parts}`;
        yield { type: "text-start", id: open, providerMetadata: metadata };
      }
      yield { type: "text-delta", id: open, delta: update.text, providerMetadata: metadata };
      continue;
    }
    if (open !== undefined) {
      yield { type: "text-end", id: open, providerMetadata: metadata };
      open = undefined;
    }
    if (update.kind === "calls") for (const call of update.calls) yield clientCall(call, metadata);
    else {
      const part = toolPart(update, run);
      if (part !== undefined) yield part;
    }
  }
  const metadata = { corfedo: turnMetadata(run) };
  if (open !== undefined) yield { type: "text-end", id: open, providerMetadata: metadata };
  if (run.status === "ended") {
    const answer = answerText(run);
    if (turn.structured) {
      const id = `${run.runId}:answer`;
      yield { type: "text-start", id, providerMetadata: metadata };
      yield { type: "text-delta", id, delta: answer, providerMetadata: metadata };
      yield { type: "text-end", id, providerMetadata: metadata };
    }
  }
  yield {
    type: "response-metadata",
    id: run.runId as string,
    ...(run.profileId === undefined ? {} : { modelId: run.profileId }),
  };
  yield {
    type: "finish",
    finishReason: finishReason(run),
    usage: usage(run),
    providerMetadata: { corfedo: finishMetadata(run) },
  };
}

// Corfedo's own tool calls run in Corfedo: provider-executed calls with their results, for tools the caller did not declare.
function toolPart(update: ChatUpdate, run: { runId: string | undefined; conversationId: string | undefined }) {
  const metadata = { corfedo: { conversationId: run.conversationId as string, runId: run.runId as string } };
  if (update.kind === "toolStarted")
    return {
      type: "tool-call",
      toolCallId: update.callId,
      toolName: update.name,
      input: update.arguments,
      providerExecuted: true,
      dynamic: true,
      providerMetadata: metadata,
    } satisfies Content;
  if (update.kind === "toolCompleted")
    return {
      type: "tool-result",
      toolCallId: update.callId,
      toolName: update.name,
      result: { errorCode: update.errorCode, resultCount: update.resultCount },
      ...(update.errorCode === null ? {} : { isError: true }),
      dynamic: true,
      providerMetadata: metadata,
    } satisfies Content;
  return undefined;
}

function clientCall(
  call: { callId: string; name: string; arguments: JsonValue },
  metadata: { corfedo: { conversationId: string; runId: string } },
) {
  return {
    type: "tool-call",
    toolCallId: call.callId,
    toolName: call.name,
    input: JSON.stringify(call.arguments),
    providerMetadata: metadata,
  } satisfies Content;
}

function finishReason(run: Parameters<typeof turnFinish>[0]): GenerateResult["finishReason"] {
  const finish = turnFinish(run);
  const unified = finish === "toolCalls" ? "tool-calls" : finish;
  return { unified, raw: run.outcome ?? run.status };
}

function usage(run: Parameters<typeof turnUsage>[0]): Usage {
  const tokens = turnUsage(run);
  return {
    inputTokens: {
      total: tokens?.inputTokens,
      noCache: tokens === undefined ? undefined : tokens.inputTokens - tokens.cachedInputTokens,
      cacheRead: tokens?.cachedInputTokens,
      cacheWrite: undefined,
    },
    outputTokens: { total: tokens?.outputTokens, text: undefined, reasoning: undefined },
  };
}

// Sampling and generation settings belong to the profile.
function read(options: CallOptions): ChatRequest {
  const settings: [string, boolean][] = [
    ["temperature", options.temperature !== undefined],
    ["topP", options.topP !== undefined],
    ["topK", options.topK !== undefined],
    ["presencePenalty", options.presencePenalty !== undefined],
    ["frequencyPenalty", options.frequencyPenalty !== undefined],
    ["seed", options.seed !== undefined],
    ["maxOutputTokens", options.maxOutputTokens !== undefined],
    ["stopSequences", (options.stopSequences?.length ?? 0) > 0],
    ["reasoning", options.reasoning !== undefined],
    ["toolChoice", options.toolChoice !== undefined && options.toolChoice.type !== "auto"],
  ];
  for (const [name, set] of settings) if (set) throw unsupported(name, "Generation settings are the profile's.");
  let outputSchema: JsonValue | undefined;
  const format = options.responseFormat;
  if (format?.type === "json") {
    if (format.schema === undefined) throw unsupported("responseFormat", "Structured answers need a JSON schema.");
    outputSchema = format.schema as JsonValue;
  }
  const clientTools: AiClientTool[] = [];
  for (const tool of options.tools ?? []) {
    if (tool.type !== "function")
      throw unsupported(`tool ${tool.name}`, "Only functions the caller runs can be declared.");
    clientTools.push({
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.inputSchema as JsonValue,
    });
  }
  return {
    messages: options.prompt.map(message),
    options: readChatOptions(options.providerOptions?.corfedo, "providerOptions.corfedo"),
    clientTools,
    outputSchema,
  };
}

function message(value: Message): ChatHistoryMessage {
  switch (value.role) {
    case "system":
      throw unsupported("system message", "Instructions are the profile's.");
    case "user": {
      let text: string | undefined = "";
      for (const part of value.content)
        text = part.type === "text" && text !== undefined ? text + part.text : undefined;
      return { role: "user", text };
    }
    case "assistant":
      return { role: "assistant", conversationId: conversation(value.content, value.providerOptions) };
    case "tool":
      return {
        role: "tool",
        conversationId: conversation(value.content, value.providerOptions),
        results: () =>
          value.content.map((part) => {
            if (part.type !== "tool-result") throw unsupported(part.type, "Only tool results can be sent.");
            return result(part);
          }),
      };
  }
}

function conversation(
  parts: readonly { providerOptions?: Record<string, unknown> | undefined }[],
  options: Record<string, unknown> | undefined,
): string | undefined {
  for (let index = parts.length - 1; index >= 0; index--) {
    const id = metadataConversation(parts[index]?.providerOptions?.corfedo);
    if (id !== undefined) return id;
  }
  return metadataConversation(options?.corfedo);
}

// A failed or denied tool's result is the error the model receives.
function result(part: ToolResultOutput): AiToolResult {
  const id = callId(part.toolCallId, "tool result toolCallId");
  const output = part.output;
  switch (output.type) {
    case "json":
    case "text":
      return { callId: id, output: output.value as JsonValue };
    case "error-json":
    case "error-text":
      return { callId: id, error: output.value as JsonValue };
    case "execution-denied":
      return { callId: id, error: output.reason ?? "The tool execution was denied." };
    default:
      throw unsupported(`tool result ${output.type}`, "A tool result is JSON or text.");
  }
}
