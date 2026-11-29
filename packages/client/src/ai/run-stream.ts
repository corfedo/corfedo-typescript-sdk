import { decode, WireError } from "../codec.js";
import { CorfedoError, CorfedoFailure } from "../errors.js";
import type {
  AiCitation,
  AiRunErrorEvent,
  AiRunEvent,
  AiRunOutcome,
  AiRunStatus,
  AiStepText,
  AiToolCall,
  AiToolResultStatus,
  AiUsage,
  JsonValue,
} from "../generated/models.js";
import { eventStreams, schemas } from "../generated/schemas.js";
import type { ApiTransport } from "../http/transport.js";
import { validate } from "../validation.js";
import { readEvents } from "./event-stream.js";
import { type AiTiming, backOff, retryable } from "./recovery.js";

export const Origin = { Message: "message", ToolResults: "toolResults", Reattach: "reattach" } as const;
export type Origin = (typeof Origin)[keyof typeof Origin];

export interface StreamContext {
  readonly transport: ApiTransport;
  readonly timing: AiTiming;
}

export interface StreamRequest {
  readonly origin: Origin;
  readonly body: Uint8Array | undefined;
  readonly conversation: string | undefined;
  readonly run: string | undefined;
  readonly after: bigint | undefined;
  readonly signal: AbortSignal | undefined;
}

const union = eventStreams.streamAiRunEvents as string;
const variants = (schemas[union] as { mapping: Readonly<Record<string, string>> }).mapping;
// Events of the run's journal; one with a sequence at or below the last received was delivered on an earlier connection.
const journaled = new Set([
  "text.delta",
  "text.discarded",
  "step.completed",
  "tool.started",
  "tool.completed",
  "tool.requested",
  "run.status",
]);

/**
 * One logical call that follows an AI run: a message, a tool-result submission or a reattach. Iterating
 * it sends the request once and yields the run's events until the run ends or waits for client tool
 * results. A dropped connection, an idle stream or an expired credential is recovered inside the call:
 * a message whose `run.started` never arrived is sent again with the same client message ID, and
 * otherwise the call reattaches after the last sequence it received. A `run.snapshot` replaces the
 * state the call holds. Ending the iteration, or aborting the call's signal, ends the subscription,
 * never the run.
 *
 * The properties hold the run's state as the events received so far state it. The answer comes from
 * `run.completed` or a terminal snapshot, never from streamed text, which is provisional. The client
 * tool calls of a message or tool-result call are its own (`requiredCalls`), across reconnects; a
 * reattach only observes open calls (`pendingCalls`).
 */
export class AiRunStream implements AsyncIterable<AiRunEvent> {
  readonly #context: StreamContext;
  readonly #request: StreamRequest;
  readonly #steps = new Map<number, { text: string; committed: boolean }>();
  #iterated = false;
  #lastFailure: CorfedoError | undefined;
  #recoveringSince = 0;

  runId: string | undefined;
  conversationId: string | undefined;
  /** The user message of a message call. */
  messageId: string | undefined;
  /** The profile a message call's run uses. */
  profileId: string | undefined;
  /** The last journal sequence received; a later reattach continues after it. */
  sequence: bigint | undefined;
  status: AiRunStatus | (string & {}) | undefined;
  outcome: AiRunOutcome | (string & {}) | undefined;
  failureCategory: string | null | undefined;
  /** The answer of an ended run: Markdown text, or the JSON value of an output schema; null when the outcome has none. */
  answer: JsonValue | null | undefined;
  citations: Readonly<Record<string, AiCitation>> | null | undefined;
  usage: AiUsage | null | undefined;
  /** The client tool calls this call returns to its caller to run, when the run waits for them. Empty for a reattach. */
  requiredCalls: readonly AiToolCall[] = [];
  /** The client tool calls open as last reported, whoever runs them. */
  pendingCalls: readonly AiToolCall[] = [];
  /** The per-call outcomes of a tool-result call. */
  toolResultOutcomes: readonly AiToolResultStatus[] | undefined;

  /** @internal */
  constructor(context: StreamContext, request: StreamRequest) {
    this.#context = context;
    this.#request = request;
    this.runId = request.run;
    this.conversationId = request.conversation;
    this.sequence = request.after;
  }

  /** The provisional text of the root agent's steps as the events received so far state it. */
  get steps(): readonly AiStepText[] {
    return [...this.#steps.entries()]
      .sort(([a], [b]) => a - b)
      .map(([step, value]) => ({ step, text: value.text, committed: value.committed }));
  }

  [Symbol.asyncIterator](): AsyncIterator<AiRunEvent> {
    if (this.#iterated) throw new Error("An AI run stream is iterated once.");
    this.#iterated = true;
    return this.#events();
  }

  async *#events(): AsyncGenerator<AiRunEvent> {
    const signal = this.#request.signal;
    let failures = 0;
    for (;;) {
      const [operation, response] = await this.#openNext();
      if (response === undefined) {
        await this.#retry(++failures, undefined, operation);
        continue;
      }
      let dropped: CorfedoError | undefined;
      const body = response.body;
      if (body === null) dropped = new CorfedoError(CorfedoFailure.TransportFailure, operation);
      else {
        const events = readEvents(
          body,
          this.#context.transport.bounds.maximumResponseBytes,
          this.#context.timing.idleTimeout,
          operation,
          signal,
        );
        try {
          for (;;) {
            let next: IteratorResult<{ event: string; data: string }>;
            try {
              next = await events.next();
            } catch (error) {
              if (error instanceof CorfedoError && error.failure === CorfedoFailure.TransportFailure) {
                dropped = error;
                break;
              }
              throw error;
            }
            if (next.done) break;
            const item = parse(next.value.event, next.value.data, operation);
            if (item === undefined) continue;
            failures = 0;
            if (item.type === "error") {
              const failure = streamFailure(item, operation);
              if (!item.retryable) throw failure;
              dropped = failure;
              break;
            }
            if (!this.#apply(item, operation)) continue;
            yield item;
            if (
              item.type === "run.completed" ||
              item.type === "run.requires_action" ||
              (item.type === "run.snapshot" && item.status === "ended")
            )
              return;
          }
        } finally {
          await events.return(undefined);
        }
      }
      await this.#retry(++failures, dropped, operation);
    }
  }

  // Opens the call's next connection: the request itself until it was answered, then a reattach to its
  // run. A retryable failure to open returns no response.
  async #openNext(): Promise<[string, Response | undefined]> {
    const { origin, body } = this.#request;
    let method: "GET" | "POST" = "GET";
    let path: string;
    let operation: string;
    let content: Uint8Array | undefined;
    if (origin === Origin.Message && this.runId === undefined) {
      [method, path, operation, content] = ["POST", "api/v1/ai/messages", "sendAiMessage", body];
    } else if (origin === Origin.ToolResults && this.toolResultOutcomes === undefined) {
      path = `api/v1/ai/conversations/${this.#request.conversation}/tool-results`;
      [method, operation, content] = ["POST", "submitAiToolResults", body];
    } else {
      path = `api/v1/ai/runs/${this.runId}/events${this.sequence === undefined ? "" : `?after=${this.sequence}`}`;
      operation = "streamAiRunEvents";
    }
    try {
      return [
        operation,
        await this.#context.transport.openEvents(method, path, operation, content, this.#request.signal),
      ];
    } catch (error) {
      if (error instanceof CorfedoError && retryable(error)) {
        this.#lastFailure = error;
        return [operation, undefined];
      }
      throw error;
    }
  }

  async #retry(failures: number, dropped: CorfedoError | undefined, operation: string) {
    const failure = dropped ?? this.#lastFailure ?? new CorfedoError(CorfedoFailure.TransportFailure, operation);
    this.#lastFailure = undefined;
    if (failures === 1) this.#recoveringSince = performance.now();
    const { timing } = this.#context;
    if (!(await backOff(timing, failure, failures, this.#recoveringSince, this.#request.signal))) throw failure;
  }

  // Applies an event to the call's state; false for an event already received on an earlier connection.
  #apply(item: AiRunEvent, operation: string): boolean {
    if (this.runId === undefined && item.type !== "run.started" && item.type !== "tool_results.outcomes")
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
    if (
      journaled.has(item.type) &&
      this.sequence !== undefined &&
      (item as { sequence: bigint }).sequence <= this.sequence
    )
      return false;
    switch (item.type) {
      case "run.started":
        this.#same(item.runId, operation);
        this.conversationId = item.conversationId;
        this.messageId = item.messageId;
        this.profileId = item.profileId;
        break;
      case "tool_results.outcomes":
        this.#same(item.runId, operation);
        this.toolResultOutcomes = item.outcomes;
        break;
      case "run.snapshot":
        this.#same(item.runId, operation);
        this.sequence = item.sequence;
        this.status = item.status;
        this.pendingCalls = item.pendingCalls;
        this.#steps.clear();
        for (const step of item.steps) this.#steps.set(step.step, { text: step.text, committed: step.committed });
        if (item.status === "ended") {
          if (item.outcome === null) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
          this.#end(item.outcome, item.failureCategory, item.answer, item.citations, item.usage);
        }
        break;
      case "run.status":
        this.sequence = item.sequence;
        this.status = item.status;
        break;
      case "text.delta": {
        this.sequence = item.sequence;
        const known = this.#steps.get(item.step)?.text ?? "";
        this.#steps.set(item.step, { text: known + item.text, committed: false });
        break;
      }
      case "text.discarded":
        this.sequence = item.sequence;
        for (const step of [...this.#steps.keys()]) if (step >= item.step) this.#steps.delete(step);
        break;
      case "step.completed": {
        this.sequence = item.sequence;
        const done = this.#steps.get(item.step);
        if (done !== undefined) done.committed = true;
        break;
      }
      case "run.requires_action":
        this.sequence = item.sequence;
        this.status = "waitingForClient";
        this.pendingCalls = item.calls;
        if (this.#request.origin !== Origin.Reattach) this.requiredCalls = item.calls;
        break;
      case "run.completed":
        this.sequence = item.sequence;
        this.#end(item.outcome, item.failureCategory, item.answer, item.citations, item.usage);
        break;
      case "tool.started":
      case "tool.completed":
      case "tool.requested":
        this.sequence = item.sequence;
        break;
    }
    return true;
  }

  #same(run: string, operation: string) {
    if (this.runId !== undefined && this.runId !== run)
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
    this.runId = run;
  }

  #end(
    outcome: AiRunOutcome | (string & {}),
    failureCategory: string | null,
    answer: JsonValue | null,
    citations: Record<string, AiCitation> | null,
    usage: AiUsage | null,
  ) {
    this.status = "ended";
    this.outcome = outcome;
    this.failureCategory = failureCategory;
    this.answer = answer;
    this.citations = citations;
    this.usage = usage;
    this.pendingCalls = [];
  }
}

// An event whose name is unknown is skipped; a known event must be valid and carry its name as its type.
function parse(name: string, data: string, operation: string): AiRunEvent | undefined {
  if (!Object.hasOwn(variants, name)) return undefined;
  try {
    const item = decode(union, JSON.parse(data), "response") as AiRunEvent;
    validate(variants[name] as string, item);
    if (item.type === name) return item;
  } catch (error) {
    if (!(error instanceof WireError || error instanceof SyntaxError)) throw error;
  }
  throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
}

// Only the stream's public codes are exposed; its message text is never diagnostic output.
function streamFailure(error: AiRunErrorEvent, operation: string): CorfedoError {
  switch (error.code) {
    case "permission_denied":
      return new CorfedoError(CorfedoFailure.AccessDenied, operation, { serverCode: error.code });
    case "not_found":
      return new CorfedoError(CorfedoFailure.ReferenceUnavailable, operation, { serverCode: error.code });
    case "credential_expired":
    case "unavailable":
    case "internal":
      return new CorfedoError(CorfedoFailure.StreamFailed, operation, { serverCode: error.code });
    default:
      return new CorfedoError(CorfedoFailure.StreamFailed, operation);
  }
}
