import type { AiRunStream } from "../ai/run-stream.js";
import type { CorfedoClient } from "../client.js";
import type {
  AiClientTool,
  AiReference,
  AiRunLimits,
  AiSources,
  AiToolCall,
  AiToolResult,
  JsonValue,
} from "../generated/models.js";
import { CorfedoOutputDiscardedError, CorfedoRunError, CorfedoUnsupportedInputError } from "./errors.js";

const guidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const emptyGuid = "00000000-0000-0000-0000-000000000000";
const optionKeys = new Set(["conversationId", "sources", "references", "limits", "tools"]);

/**
 * Per-call Corfedo inputs of a chat model call. `sources`, `references`, `limits` and `tools` apply to a call that
 * sends a user message; a call that sends tool results continues a run whose inputs are fixed. The profile an
 * administrator set for API access answers.
 */
export interface CorfedoChatOptions {
  /** The conversation to continue; absent continues the conversation named by the history, or starts one. */
  readonly conversationId?: string | undefined;
  /** The repositories and saved contexts the run reads; absent reads every authorized repository. */
  readonly sources?: AiSources | undefined;
  /** What the message is about: repositories, files (optionally lines) or directories. */
  readonly references?: readonly AiReference[] | undefined;
  /** Limits lowering the profile's. */
  readonly limits?: AiRunLimits | undefined;
  /** The core tools the run may use; absent allows the profile's tools. */
  readonly tools?: readonly string[] | undefined;
}

/** The Corfedo identity a chat model attaches to the messages it returns, as JSON. */
export interface CorfedoChatMetadata {
  readonly conversationId: string;
  readonly runId: string;
  readonly [key: string]: JsonValue;
}

/** A prompt message as a chat model adapter reads it; the adapter rejects messages it cannot represent here. */
export type ChatHistoryMessage =
  /** `text` is undefined when the content is not only text. */
  | { readonly role: "user"; readonly text: string | undefined }
  | { readonly role: "assistant"; readonly conversationId: string | undefined }
  /** `results` is read only for the tool results the call sends. */
  | { readonly role: "tool"; readonly conversationId: string | undefined; readonly results: () => AiToolResult[] };

export interface ChatRequest {
  readonly messages: readonly ChatHistoryMessage[];
  readonly options: CorfedoChatOptions | undefined;
  readonly clientTools: readonly AiClientTool[];
  readonly outputSchema: JsonValue | undefined;
}

/** What one chat model call sends: a new user message, or the tool results of the conversation's pending turn. */
export interface ChatTurn {
  readonly conversationId: string | undefined;
  readonly text?: string;
  readonly results?: AiToolResult[];
  readonly structured: boolean;
}

/** One update of a turn: streamed step text, Corfedo's own tool activity, or the client tool calls the run waits for. */
export type ChatUpdate =
  | { readonly kind: "text"; readonly step: number; readonly text: string }
  | { readonly kind: "toolStarted"; readonly callId: string; readonly name: string; readonly arguments: string }
  | {
      readonly kind: "toolCompleted";
      readonly callId: string;
      readonly name: string;
      readonly errorCode: string | null;
      readonly resultCount: number | null;
    }
  | { readonly kind: "calls"; readonly calls: readonly AiToolCall[] };

export function unsupported(input: string, reason: string): CorfedoUnsupportedInputError {
  return new CorfedoUnsupportedInputError(input, reason);
}

/** Reads per-call Corfedo options; unknown keys and malformed IDs are unsupported input. */
export function readChatOptions(value: unknown, name: string): CorfedoChatOptions | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw unsupported(name, "Corfedo options are an object.");
  for (const key of Object.keys(value))
    if (!optionKeys.has(key)) throw unsupported(`${name}.${key}`, "This option is not a Corfedo option.");
  const options = value as CorfedoChatOptions;
  if (options.conversationId !== undefined && !isId(options.conversationId))
    throw unsupported(`${name}.conversationId`, "A Corfedo ID is required.");
  return options;
}

/** The conversation ID in Corfedo metadata that a chat model attached to a message it returned. */
export function metadataConversation(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const id = (metadata as { conversationId?: unknown }).conversationId;
  return isId(id) ? id.toLowerCase() : undefined;
}

/** A client tool call ID from the history; anything else is unsupported input. */
export function callId(value: unknown, input: string): string {
  if (!isId(value)) throw unsupported(input, "The call ID must come from a Corfedo tool call.");
  return value;
}

/**
 * Decides what a call sends. Without a conversation identity the prompt must be exactly one user message. With
 * one, from the options or from the metadata of the history's latest message that carries it, the prompt ends
 * with the new user message or with the results of the pending turn's calls; earlier messages are the
 * conversation's history in Corfedo and are not sent.
 */
export function readTurn(request: ChatRequest): ChatTurn {
  const { messages, options } = request;
  const option = options?.conversationId?.toLowerCase();
  let history: string | undefined;
  for (let index = messages.length - 1; index >= 0 && history === undefined; index--) {
    const message = messages[index] as ChatHistoryMessage;
    if (message.role !== "user") history = message.conversationId;
  }
  if (option !== undefined && history !== undefined && option !== history)
    throw unsupported("conversationId", "The option names another conversation than the history.");
  const conversationId = option ?? history;
  const last = messages.at(-1);
  if (last === undefined) throw unsupported("messages", "Send the new user message.");
  const structured = request.outputSchema !== undefined;
  if (conversationId === undefined && (messages.length !== 1 || last.role !== "user"))
    throw unsupported(
      "messages",
      "Corfedo keeps the history. Send only the new user message or continue a conversation.",
    );
  if (last.role === "user") {
    if (last.text === undefined) throw unsupported("user message content", "A user message is text.");
    return { conversationId, text: last.text, structured };
  }
  if (last.role === "assistant")
    throw unsupported("assistant message", "The prompt ends with a user message or with tool results.");
  const results: AiToolResult[] = [];
  let first = messages.length - 1;
  while (first > 0 && messages[first - 1]?.role === "tool") first--;
  for (const message of messages.slice(first)) if (message.role === "tool") results.push(...message.results());
  if (results.length === 0) throw unsupported("tool message", "Tool results are required.");
  return { conversationId, results, structured };
}

/** Starts the call's stream: the message with its options, or the tool results without them. */
export function openTurn(
  client: CorfedoClient,
  turn: ChatTurn,
  request: ChatRequest,
  signal: AbortSignal | undefined,
): AiRunStream {
  if (turn.results !== undefined)
    return client.ai.streamToolResults(turn.conversationId as string, { results: turn.results }, { signal });
  const options = request.options;
  return client.ai.stream(
    {
      clientMessageId: crypto.randomUUID(),
      text: turn.text as string,
      conversationId: turn.conversationId ?? null,
      sources: options?.sources ?? null,
      references: options?.references === undefined ? null : [...options.references],
      limits: options?.limits ?? null,
      tools: options?.tools === undefined ? null : [...options.tools],
      clientTools: request.clientTools.length === 0 ? null : [...request.clientTools],
      outputSchema: request.outputSchema ?? null,
    },
    { signal },
  );
}

/**
 * Follows a turn's run. With `streamText` the update stream carries each step's text as it arrives and fails
 * with `CorfedoOutputDiscardedError` when text it already returned is discarded, by `text.discarded` or by a
 * snapshot without it, on any connection of the call. Without it, as for structured or non-streaming calls,
 * no text is returned and no discard affects the call. The first snapshot of a tool-result call holds the steps
 * earlier calls returned; their text is not returned again.
 */
export async function* followTurn(
  run: AiRunStream,
  streamText: boolean,
  toolResults: boolean,
): AsyncGenerator<ChatUpdate> {
  const yielded = new Map<number, string>();
  const delivered = new Set<number>();
  const names = new Map<string, string>();
  let baseline = toolResults;
  for await (const item of run) {
    switch (item.type) {
      case "text.delta":
        if (!streamText) break;
        baseline = false;
        yielded.set(item.step, (yielded.get(item.step) ?? "") + item.text);
        yield { kind: "text", step: item.step, text: item.text };
        break;
      case "text.discarded":
        for (const [step, text] of yielded) if (step >= item.step && text.length > 0) throw discarded(run);
        for (const step of [...yielded.keys()]) if (step >= item.step) yielded.delete(step);
        break;
      case "run.snapshot": {
        if (baseline) for (const step of item.steps) if (step.committed) delivered.add(step.step);
        baseline = false;
        const steps = new Map(item.steps.map((step) => [step.step, step.text]));
        for (const [step, text] of yielded)
          if (text.length > 0 && !(steps.get(step) ?? "").startsWith(text)) throw discarded(run);
        for (const [step, text] of [...steps].sort(([a], [b]) => a - b)) {
          const known = yielded.get(step) ?? "";
          if (!streamText || delivered.has(step) || text.length === known.length) continue;
          yielded.set(step, text);
          yield { kind: "text", step, text: text.slice(known.length) };
        }
        break;
      }
      case "tool.started":
        baseline = false;
        names.set(item.callId, item.name);
        yield { kind: "toolStarted", callId: item.callId, name: item.name, arguments: item.arguments };
        break;
      case "tool.completed": {
        const name = names.get(item.callId);
        if (name !== undefined)
          yield {
            kind: "toolCompleted",
            callId: item.callId,
            name,
            errorCode: item.errorCode,
            resultCount: item.resultCount,
          };
        break;
      }
      case "run.requires_action":
        yield { kind: "calls", calls: run.requiredCalls };
        break;
    }
  }
}

/** The answer of an ended run as text: Markdown, or the JSON text of a structured answer. */
export function answerText(run: AiRunStream): string {
  const answer = run.answer;
  if (answer === null || answer === undefined)
    throw new CorfedoRunError(
      run.runId as string,
      run.conversationId as string,
      run.outcome ?? "failed",
      run.failureCategory ?? null,
    );
  return typeof answer === "string" ? answer : JSON.stringify(answer);
}

/** `toolCalls` when the run waits for the caller's tools, `length` for a truncated answer, otherwise `stop`. */
export function turnFinish(run: AiRunStream): "stop" | "length" | "toolCalls" {
  if (run.status !== "ended") return "toolCalls";
  return run.outcome === "completedTruncated" ? "length" : "stop";
}

/** The run's conversation and run IDs, attached to every message part a chat model returns. */
export function turnMetadata(run: AiRunStream): CorfedoChatMetadata {
  return { conversationId: run.conversationId as string, runId: run.runId as string };
}

/** The turn's metadata with the outcome and citation map of an ended run, as JSON (repository IDs as strings). */
export function finishMetadata(run: AiRunStream): CorfedoChatMetadata {
  const metadata: Record<string, JsonValue> = { ...turnMetadata(run) };
  if (run.outcome !== undefined) metadata.outcome = run.outcome;
  if (run.failureCategory !== undefined && run.failureCategory !== null) metadata.failureCategory = run.failureCategory;
  if (run.citations !== undefined && run.citations !== null) {
    const citations: Record<string, JsonValue> = {};
    for (const [key, citation] of Object.entries(run.citations))
      citations[key] = {
        kind: citation.kind,
        repository: citation.repository && { id: citation.repository.id.toString(), name: citation.repository.name },
        revision: citation.revision,
        path: citation.path,
        advisory: citation.advisory,
        finding: citation.finding,
      };
    metadata.citations = citations;
  }
  return metadata as CorfedoChatMetadata;
}

/** The run's token usage as numbers; undefined when the run reported none. */
export function turnUsage(
  run: AiRunStream,
): { inputTokens: number; outputTokens: number; cachedInputTokens: number } | undefined {
  const usage = run.usage;
  if (usage === null || usage === undefined) return undefined;
  return {
    inputTokens: Number(usage.inputTokens),
    outputTokens: Number(usage.outputTokens),
    cachedInputTokens: Number(usage.cachedInputTokens),
  };
}

function discarded(run: AiRunStream): CorfedoOutputDiscardedError {
  return new CorfedoOutputDiscardedError(run.runId as string, run.conversationId as string);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && guidPattern.test(value) && value !== emptyGuid;
}
