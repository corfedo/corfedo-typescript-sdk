// Scripted AI run streams for the chat model adapters: each request receives the next scripted response.
import type { CorfedoClient } from "@corfedo/client";
import { AiOperations } from "../../packages/client/src/ai/operations.js";
import { defaultTiming } from "../../packages/client/src/ai/recovery.js";
import { ApiTransport } from "../../packages/client/src/http/transport.js";
import { resolveOptions } from "../../packages/client/src/options.js";
import { BASE, fixedCredential } from "../client/fixtures.js";

export const RUN = "aaaaaaaa-0000-0000-0000-000000000001";
export const CONVERSATION = "aaaaaaaa-0000-0000-0000-000000000002";
export const PROFILE = "aaaaaaaa-0000-0000-0000-000000000004";
export const CALL = "aaaaaaaa-0000-0000-0000-000000000005";
export const CORE_CALL = "aaaaaaaa-0000-0000-0000-000000000007";
export const RUN_2 = "aaaaaaaa-0000-0000-0000-000000000008";

export const event = (type: string, data: object, id?: number) =>
  `event: ${type}\n${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify({ type, ...data })}\n\n`;
export const started = (run = RUN) =>
  event("run.started", {
    runId: run,
    conversationId: CONVERSATION,
    messageId: "aaaaaaaa-0000-0000-0000-000000000003",
    profileId: PROFILE,
  });
export const USAGE = {
  inputTokens: "10",
  outputTokens: "5",
  cachedInputTokens: "4",
  modelCalls: 1,
  cost: { amount: 0.25, currency: "USD", reported: 0.25, estimated: 0 },
};
export const completed = (sequence: number, answer: unknown, outcome = "completed") =>
  event(
    "run.completed",
    {
      sequence: String(sequence),
      outcome,
      failureCategory: answer === null ? "model" : null,
      answer,
      citations: {
        c1: { kind: "file", repository: { id: "9007199254740993", name: "github.com/a/b" }, revision: "r", path: "p" },
      },
      usage: USAGE,
    },
    sequence,
  );
export const delta = (sequence: number, step: number, text: string) =>
  event("text.delta", { sequence: String(sequence), step, text }, sequence);
export const discarded = (sequence: number, step: number) =>
  event("text.discarded", { sequence: String(sequence), step }, sequence);
export const stepCompleted = (sequence: number, step: number, finish = "toolCalls") =>
  event("step.completed", { sequence: String(sequence), step, finish }, sequence);
export const toolStarted = (sequence: number) =>
  event(
    "tool.started",
    { sequence: String(sequence), callId: CORE_CALL, name: "search_code", arguments: '{"query":"x"}', subagent: false },
    sequence,
  );
export const toolCompleted = (sequence: number) =>
  event(
    "tool.completed",
    { sequence: String(sequence), callId: CORE_CALL, subagent: false, errorCode: null, resultCount: 3 },
    sequence,
  );
export const TOOL_CALL = {
  callId: CALL,
  name: "read_local",
  arguments: { path: "a.txt" },
  deadline: "2026-10-27T12:00:00Z",
};
export const requiresAction = (sequence: number) =>
  event("run.requires_action", { sequence: String(sequence), calls: [TOOL_CALL] }, sequence);
export const outcomes = (run = RUN) =>
  event("tool_results.outcomes", { runId: run, outcomes: [{ callId: CALL, outcome: "accepted" }] });
export const snapshot = (sequence: number, status: string, steps: unknown[], extra: object = {}) =>
  event(
    "run.snapshot",
    { runId: RUN, sequence: String(sequence), status, steps, pendingCalls: [], ...extra },
    sequence,
  );

const encoder = new TextEncoder();

/** An event stream that ends, or fails as a dropped connection after its text. */
export function stream(text: string, end: "close" | "drop" = "close"): () => Response {
  return () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (text.length > 0) controller.enqueue(encoder.encode(text));
          if (end === "close") controller.close();
        },
        pull(controller) {
          if (end === "drop" && controller.desiredSize !== null && controller.desiredSize > 0)
            controller.error(new TypeError("terminated"));
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
}

export interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | undefined;
}

/** A client whose AI requests receive the scripted responses in order. */
export function aiClient(responses: (() => Response)[]): { client: CorfedoClient; requests: Sent[] } {
  const requests: Sent[] = [];
  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = init.body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(init.body)) : undefined;
    requests.push({ method: init.method ?? "GET", path: url.pathname + url.search, body });
    const next = responses[requests.length - 1];
    if (next === undefined) throw new Error(`Unexpected request ${url}`);
    return next();
  };
  const transport = new ApiTransport(BASE, fixedCredential(), resolveOptions({}), fetchImpl as typeof fetch);
  const ai = new AiOperations(transport, { ...defaultTiming, retryDelay: () => 0 });
  return { client: { ai } as unknown as CorfedoClient, requests };
}
