import { CorfedoError, CorfedoFailure } from "../errors.js";
import type {
  AiConversation,
  AiConversationPage,
  AiProfileList,
  AiRunCancellation,
  AiRunResult,
  AiRunSnapshotEvent,
  SendAiMessage,
  SubmitAiToolResults,
} from "../generated/models.js";
import { type ApiTransport, type CallOptions, serialize } from "../http/transport.js";
import { type AiTiming, backOff, defaultTiming, retryable } from "./recovery.js";
import { AiRunStream, Origin } from "./run-stream.js";

// The server's request bounds: a message of up to 100,000 characters with client tools and an output schema; up to 64
// client tool results of at most 64 KiB each.
const maximumMessageBytes = 1024 * 1024;
const maximumToolResultsBytes = 64 * (64 * 1024 + 1024) + 4096;
const guidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const emptyGuid = "00000000-0000-0000-0000-000000000000";

/**
 * Corfedo's agent: messages, client tool results, runs, profiles and API conversations. Requires the
 * `corfedo:ai:invoke` scope; sending a message also requires the repository read scopes its tools use.
 * A credential without them fails with `AccessDenied`, server code `missing_scope` and the missing `scope`.
 */
export class AiOperations {
  readonly #transport: ApiTransport;
  readonly #timing: AiTiming;

  constructor(transport: ApiTransport, timing: AiTiming = defaultTiming) {
    this.#transport = transport;
    this.#timing = timing;
  }

  /**
   * Sends a message and waits until its run ends or waits for client tool results, at most until the
   * credential's admitted lifetime ends; a result with status `running` is then followed with `reattach`
   * after its sequence. A lost response is recovered by sending the same message again: its client
   * message ID returns the existing run.
   *
   * A message without a client message ID gets a new one for this call, so calling again sends a new
   * message. Set the ID to repeat a message across calls or processes.
   */
  async send(message: SendAiMessage, options: CallOptions = {}): Promise<AiRunResult> {
    const body = serialize("SendAiMessage", identified(message, null), maximumMessageBytes, "sendAiMessage");
    return this.#wait("api/v1/ai/messages", "sendAiMessage", body, options);
  }

  /**
   * Sends a message and streams its run; see `AiRunStream`. The request is sent when iteration starts.
   * A message without a client message ID gets a new one, as with `send`.
   */
  stream(message: SendAiMessage, options: CallOptions = {}): AiRunStream {
    const body = serialize("SendAiMessage", identified(message, true), maximumMessageBytes, "sendAiMessage");
    return this.#open(Origin.Message, body, undefined, undefined, undefined, options);
  }

  /**
   * Submits results of client tool calls of one run of the conversation and waits for its continuation,
   * as `send` does. A resubmission of identical results after a lost response reports them `alreadyResolved`.
   */
  async submitToolResults(
    conversationId: string,
    results: SubmitAiToolResults,
    options: CallOptions = {},
  ): Promise<AiRunResult> {
    const path = toolResultsPath(conversationId);
    const body = serialize(
      "SubmitAiToolResults",
      { ...results, stream: null },
      maximumToolResultsBytes,
      "submitAiToolResults",
    );
    return this.#wait(path, "submitAiToolResults", body, options);
  }

  /**
   * Submits client tool results and streams the run's continuation, starting with the per-call outcomes.
   * Without `after` the continuation starts with a `run.snapshot`.
   */
  streamToolResults(conversationId: string, results: SubmitAiToolResults, options: CallOptions = {}): AiRunStream {
    const conversation = id(conversationId);
    const body = serialize(
      "SubmitAiToolResults",
      { ...results, stream: true },
      maximumToolResultsBytes,
      "submitAiToolResults",
    );
    return this.#open(Origin.ToolResults, body, conversation, undefined, results.after ?? undefined, options);
  }

  /**
   * Follows a run as an observer: from after the given sequence while the server still holds those
   * events, otherwise and without it from a `run.snapshot`. Calls the run waits for are reported in
   * `pendingCalls`, not as the stream's own calls.
   */
  reattach(runId: string, after?: bigint, options: CallOptions = {}): AiRunStream {
    return this.#open(Origin.Reattach, undefined, undefined, id(runId), after, options);
  }

  /** The run's current state as one snapshot, including the calls it waits for. */
  async getRun(runId: string, options?: CallOptions): Promise<AiRunSnapshotEvent> {
    return this.#transport.get(`api/v1/ai/runs/${id(runId)}`, "getAiRun", "AiRunSnapshotEvent", options);
  }

  /** Requests cancellation of the run. */
  async cancel(runId: string, options?: CallOptions): Promise<AiRunCancellation> {
    const path = `api/v1/ai/runs/${id(runId)}/cancel`;
    return this.#transport.postEmpty(path, "cancelAiRun", "AiRunCancellation", options);
  }

  /** The profile set for API access, which answers every message, marked as the default; empty while Corfedo AI is off for the API. */
  listProfiles(options?: CallOptions): Promise<AiProfileList> {
    return this.#transport.get("api/v1/ai/profiles", "listAiProfiles", "AiProfileList", options);
  }

  /** The conversations the caller started through the API, most recently active first. */
  async listConversations(
    request: { readonly limit?: number; readonly cursor?: string } = {},
    options?: CallOptions,
  ): Promise<AiConversationPage> {
    const limit = request.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || request.cursor === "")
      throw new CorfedoError(CorfedoFailure.InvalidRequest, "listAiConversations");
    let path = `api/v1/ai/conversations?limit=${limit}`;
    if (request.cursor !== undefined) path += `&cursor=${encodeURIComponent(request.cursor)}`;
    return this.#transport.get(path, "listAiConversations", "AiConversationPage", options);
  }

  /**
   * A conversation's latest messages with their runs, answers and citation maps; earlier messages are
   * read with `beforeOrdinal` set to the result's `earlierBeforeOrdinal`.
   */
  async getConversation(
    conversationId: string,
    request: { readonly limit?: number; readonly beforeOrdinal?: number } = {},
    options?: CallOptions,
  ): Promise<AiConversation> {
    const limit = request.limit ?? 20;
    const before = request.beforeOrdinal;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (before !== undefined && !(Number.isInteger(before) && before >= 2))
    )
      throw new CorfedoError(CorfedoFailure.InvalidRequest, "getAiConversation");
    let path = `api/v1/ai/conversations/${id(conversationId)}?limit=${limit}`;
    if (before !== undefined) path += `&beforeOrdinal=${before}`;
    return this.#transport.get(path, "getAiConversation", "AiConversation", options);
  }

  async deleteConversation(conversationId: string, options?: CallOptions): Promise<void> {
    await this.#transport.delete(`api/v1/ai/conversations/${id(conversationId)}`, "deleteAiConversation", options);
  }

  #open(
    origin: Origin,
    body: Uint8Array | undefined,
    conversation: string | undefined,
    run: string | undefined,
    after: bigint | undefined,
    options: CallOptions,
  ): AiRunStream {
    return new AiRunStream(
      { transport: this.#transport, timing: this.#timing },
      { origin, body, conversation, run, after, signal: options.signal },
    );
  }

  // A request whose response was lost is sent again; the client message ID or the call IDs make the repeat return the same run.
  async #wait(path: string, operation: string, body: Uint8Array, options: CallOptions): Promise<AiRunResult> {
    let since = 0;
    for (let failures = 1; ; failures++) {
      try {
        return await this.#transport.postAndWait(path, operation, body, "AiRunResult", options);
      } catch (error) {
        if (!(error instanceof CorfedoError) || !retryable(error)) throw error;
        if (failures === 1) since = performance.now();
        if (!(await backOff(this.#timing, error, failures, since, options.signal))) throw error;
      }
    }
  }
}

function toolResultsPath(conversationId: string): string {
  return `api/v1/ai/conversations/${id(conversationId)}/tool-results`;
}

function id(value: string): string {
  if (typeof value !== "string" || !guidPattern.test(value) || value === emptyGuid)
    throw new TypeError("A Corfedo ID is required.");
  return value.toLowerCase();
}

function identified(message: SendAiMessage, stream: boolean | null): SendAiMessage {
  // Only an omitted ID is generated; an explicit null still fails request validation.
  const clientMessageId = message.clientMessageId === undefined ? crypto.randomUUID() : message.clientMessageId;
  return { ...message, clientMessageId, stream };
}
