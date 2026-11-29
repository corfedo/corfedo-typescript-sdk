// AI runs against recorded event streams: recovery, snapshots, discarded text and client tool ownership.
import { type CorfedoClientOptions, type CorfedoError, CorfedoFailure, type SendAiMessage } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import { readEvents } from "../../packages/client/src/ai/event-stream.js";
import { AiOperations } from "../../packages/client/src/ai/operations.js";
import { type AiTiming, defaultTiming } from "../../packages/client/src/ai/recovery.js";
import type { AiRunStream } from "../../packages/client/src/ai/run-stream.js";
import type { Credential } from "../../packages/client/src/auth/binding.js";
import { ApiTransport } from "../../packages/client/src/http/transport.js";
import { resolveOptions } from "../../packages/client/src/options.js";
import { BASE, BINDING, CORRELATION, fixedCredential, rejection } from "./fixtures.js";

const RUN = "aaaaaaaa-0000-0000-0000-000000000001";
const CONVERSATION = "aaaaaaaa-0000-0000-0000-000000000002";
const MESSAGE = "aaaaaaaa-0000-0000-0000-000000000003";
const PROFILE = "aaaaaaaa-0000-0000-0000-000000000004";
const CALL = "aaaaaaaa-0000-0000-0000-000000000005";
const ASK: SendAiMessage = {
  clientMessageId: "aaaaaaaa-0000-0000-0000-000000000006",
  text: "How does shard selection work?",
};

const event = (type: string, data: unknown, id?: number) =>
  `event: ${type}\n${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
const STARTED = event("run.started", {
  runId: RUN,
  conversationId: CONVERSATION,
  messageId: MESSAGE,
  profileId: PROFILE,
});
const USAGE = {
  inputTokens: "10",
  outputTokens: "5",
  cachedInputTokens: "0",
  modelCalls: 1,
  cost: { amount: 0.25, currency: "USD", reported: 0.25, estimated: 0 },
};
const CITATIONS = {
  c1: {
    kind: "file",
    repository: { id: "7", name: "github.com/corfedo/corfedo-search" },
    revision: "abc1234",
    path: "src/lib.rs",
  },
};
const COMPLETED = event(
  "run.completed",
  {
    sequence: "9",
    outcome: "completed",
    answer: "Shards are chosen by [rank](cite:c1).",
    citations: CITATIONS,
    usage: USAGE,
  },
  9,
);
const TOOL_CALL = { callId: CALL, name: "read_local", arguments: { path: "a.txt" }, deadline: "2026-10-27T12:00:00Z" };
const REQUIRES = event("run.requires_action", { sequence: "6", calls: [TOOL_CALL] }, 6);
const delta = (sequence: number, step: number, text: string) =>
  event("text.delta", { sequence: String(sequence), step, text }, sequence);
const status = (sequence: number, value: string) =>
  event("run.status", { sequence: String(sequence), status: value }, sequence);
const snapshot = (
  sequence: number,
  value: string,
  steps: unknown[],
  extra: object = {},
  pendingCalls: unknown[] = [],
) =>
  event(
    "run.snapshot",
    { runId: RUN, sequence: String(sequence), status: value, steps, pendingCalls, ...extra },
    sequence,
  );
const streamError = (code: string, retryable: boolean) => event("error", { code, message: "secret detail", retryable });

const encoder = new TextEncoder();

/** An event stream that ends, fails as a dropped connection, or never sends anything more. */
function stream(text: string, end: "close" | "drop" | "hang" = "close"): () => Response {
  return () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (text.length > 0) controller.enqueue(encoder.encode(text));
          if (end === "close") controller.close();
        },
        // Erroring discards queued chunks, so a drop happens on the read after the text.
        pull(controller) {
          if (end === "drop" && controller.desiredSize !== null && controller.desiredSize > 0)
            controller.error(new TypeError("terminated"));
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
}

function json(body: unknown, statusCode = 200, headers: Record<string, string> = {}): () => Response {
  return () =>
    new Response(JSON.stringify(body), {
      status: statusCode,
      headers: { "content-type": "application/json", ...headers },
    });
}

function failure(code: string, statusCode: number, extra: object = {}): () => Response {
  return json({ code, message: "m", correlationId: CORRELATION, ...extra }, statusCode, {
    "x-correlation-id": CORRELATION,
  });
}

function page(statusCode: number, retryAfter?: number): () => Response {
  const headers: Record<string, string> = { "content-type": "text/html" };
  if (retryAfter !== undefined) headers["retry-after"] = String(retryAfter);
  return () => new Response("<html><body>502 Bad Gateway</body></html>", { status: statusCode, headers });
}

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly accept: string;
  readonly authorization: string;
  readonly body: string;
}

// Each request receives the next scripted response.
function client(
  responses: (() => Response)[],
  timing: Partial<AiTiming> = {},
  options: CorfedoClientOptions = {},
  credential: Credential = fixedCredential(),
) {
  const requests: Sent[] = [];
  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers as Record<string, string>);
    requests.push({
      method: init.method ?? "GET",
      path: url.pathname + url.search,
      accept: headers.get("accept") ?? "",
      authorization: headers.get("authorization") ?? "",
      body: init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "",
    });
    const next = responses[requests.length - 1];
    if (next === undefined) throw new Error(`Unexpected request ${url}`);
    return next();
  };
  const transport = new ApiTransport(BASE, credential, resolveOptions(options), fetchImpl as typeof fetch);
  const ai = new AiOperations(transport, { ...defaultTiming, retryDelay: () => 0, ...timing });
  return { ai, requests };
}

async function read(run: AiRunStream): Promise<string[]> {
  const types: string[] = [];
  for await (const item of run) types.push(item.type);
  return types;
}

describe("AI runs", () => {
  it("yields typed events of a streamed message and takes its answer from run.completed", async () => {
    const { ai, requests } = client([
      stream(
        `${STARTED}: heartbeat\n\n${status(1, "running")}${delta(2, 1, "Shards ")}${delta(3, 1, "are ranked")}` +
          `${event("step.future", {})}${event("step.completed", { sequence: "4", step: 1, finish: "stop" }, 4)}${COMPLETED}`,
      ),
    ]);
    const run = ai.stream(ASK);
    expect(await read(run)).toEqual([
      "run.started",
      "run.status",
      "text.delta",
      "text.delta",
      "step.completed",
      "run.completed",
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "POST", path: "/api/v1/ai/messages", accept: "text/event-stream" });
    const body = JSON.parse(requests[0]?.body ?? "");
    expect(body.stream).toBe(true);
    expect(body.clientMessageId).toBe(ASK.clientMessageId);
    expect([run.runId, run.conversationId, run.messageId, run.profileId]).toEqual([
      RUN,
      CONVERSATION,
      MESSAGE,
      PROFILE,
    ]);
    expect([run.status, run.outcome, run.sequence]).toEqual(["ended", "completed", 9n]);
    expect(run.answer).toBe("Shards are chosen by [rank](cite:c1).");
    expect(run.citations?.c1).toMatchObject({ kind: "file", repository: { id: 7n }, path: "src/lib.rs" });
    expect(run.usage?.cost).toMatchObject({ reported: 0.25, estimated: 0 });
    expect(run.steps).toEqual([{ step: 1, text: "Shards are ranked", committed: true }]);
    expect(() => run[Symbol.asyncIterator]()).toThrow(Error);
  });

  it("sends a lost start again and reattaches a dropped stream after its last sequence", async () => {
    const { ai, requests } = client([
      stream("", "drop"),
      stream(STARTED + delta(1, 1, "Shards "), "drop"),
      failure("unavailable", 503),
      stream(delta(1, 1, "Shards ") + delta(2, 1, "are ranked") + COMPLETED),
    ]);
    const run = ai.stream(ASK);
    expect(await read(run)).toEqual(["run.started", "text.delta", "text.delta", "run.completed"]);
    expect(requests.map((request) => request.path)).toEqual([
      "/api/v1/ai/messages",
      "/api/v1/ai/messages",
      `/api/v1/ai/runs/${RUN}/events?after=1`,
      `/api/v1/ai/runs/${RUN}/events?after=1`,
    ]);
    expect(requests[1]?.body).toBe(requests[0]?.body);
    expect(run.steps.map((step) => step.text)).toEqual(["Shards are ranked"]);
  });

  it("replaces the text with a snapshot after a reset, and a terminal snapshot ends the call", async () => {
    const { ai, requests } = client([
      stream(
        STARTED +
          delta(1, 1, "Shards ") +
          delta(2, 2, "draft") +
          event("text.discarded", { sequence: "3", step: 2 }, 3) +
          streamError("credential_expired", true),
      ),
      stream(
        snapshot(20, "ended", [{ step: 1, text: "Shards are", committed: true }], {
          outcome: "completedTruncated",
          answer: "Shards are",
          citations: {},
          usage: USAGE,
        }),
      ),
    ]);
    const run = ai.stream(ASK);
    expect(await read(run)).toEqual(["run.started", "text.delta", "text.delta", "text.discarded", "run.snapshot"]);
    expect(requests[1]?.path).toBe(`/api/v1/ai/runs/${RUN}/events?after=3`);
    expect([run.status, run.outcome, run.answer]).toEqual(["ended", "completedTruncated", "Shards are"]);
    expect(run.steps.map((step) => step.text)).toEqual(["Shards are"]);
  });

  it("voids the discarded step and later steps", async () => {
    const { ai } = client([
      stream(
        STARTED +
          delta(1, 1, "kept") +
          event("step.completed", { sequence: "2", step: 1, finish: "toolCalls" }, 2) +
          delta(3, 2, "draft") +
          delta(4, 3, "later") +
          event("text.discarded", { sequence: "5", step: 2 }, 5) +
          COMPLETED,
      ),
    ]);
    const run = ai.stream(ASK);
    await read(run);
    expect(run.steps).toEqual([{ step: 1, text: "kept", committed: true }]);
  });

  it("returns a message call's tool calls as its own, while a reattach only observes them", async () => {
    const { ai, requests } = client([
      stream(STARTED + status(5, "waitingForClient") + REQUIRES),
      stream(snapshot(6, "waitingForClient", [], {}, [TOOL_CALL]) + REQUIRES),
    ]);
    const send = ai.stream(ASK);
    await read(send);
    expect(send.requiredCalls).toHaveLength(1);
    expect(send.requiredCalls[0]).toMatchObject({ callId: CALL, name: "read_local", arguments: { path: "a.txt" } });
    expect(send.status).toBe("waitingForClient");

    const observer = ai.reattach(RUN);
    await read(observer);
    expect(observer.requiredCalls).toEqual([]);
    expect(observer.pendingCalls.map((call) => call.callId)).toEqual([CALL]);
    expect(requests[1]?.path).toBe(`/api/v1/ai/runs/${RUN}/events`);
  });

  it("returns the turn's calls once when the stream that delivers them is a reattach of the same call", async () => {
    const { ai, requests } = client([
      stream(STARTED + status(5, "waitingForClient"), "drop"),
      stream(event("tool.requested", { sequence: "5", ...TOOL_CALL }, 5) + REQUIRES),
    ]);
    const run = ai.stream(ASK);
    expect(await read(run)).toEqual(["run.started", "run.status", "run.requires_action"]);
    expect(requests[1]?.path).toBe(`/api/v1/ai/runs/${RUN}/events?after=5`);
    expect(run.requiredCalls.map((call) => call.callId)).toEqual([CALL]);
  });

  it("streams tool-result outcomes, then reattaches from a snapshot", async () => {
    const outcomes = event("tool_results.outcomes", { runId: RUN, outcomes: [{ callId: CALL, outcome: "accepted" }] });
    const { ai, requests } = client([
      stream(outcomes, "drop"),
      stream(snapshot(6, "running", [{ step: 1, text: "Reading", committed: true }]) + delta(7, 2, "Done") + COMPLETED),
    ]);
    const run = ai.streamToolResults(CONVERSATION, { results: [{ callId: CALL, output: { text: "hi" } }] });
    await read(run);
    expect(requests[0]?.path).toBe(`/api/v1/ai/conversations/${CONVERSATION}/tool-results`);
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
      results: [{ callId: CALL, output: { text: "hi" } }],
      stream: true,
    });
    expect(requests[1]?.path).toBe(`/api/v1/ai/runs/${RUN}/events`);
    expect(run.toolResultOutcomes).toEqual([{ callId: CALL, outcome: "accepted" }]);
    expect([run.runId, run.conversationId, run.outcome]).toEqual([RUN, CONVERSATION, "completed"]);
    expect(run.steps.map((step) => step.text)).toEqual(["Reading", "Done"]);
  });

  it("reconnects an idle stream, and failures without progress end the call after the recovery budget", async () => {
    let { ai, requests } = client([stream(STARTED + delta(1, 1, "a"), "hang"), stream(COMPLETED)], { idleTimeout: 50 });
    const run = ai.stream(ASK);
    await read(run);
    expect(requests[1]?.path).toBe(`/api/v1/ai/runs/${RUN}/events?after=1`);
    expect(run.outcome).toBe("completed");

    ({ ai, requests } = client(
      Array.from({ length: 100 }, () => stream("", "drop")),
      {
        retryDelay: () => 20,
        recoveryBudget: 150,
      },
    ));
    const started = performance.now();
    const error = (await rejection(read(ai.stream(ASK)))) as CorfedoError;
    expect(error.failure).toBe(CorfedoFailure.TransportFailure);
    expect(performance.now() - started).toBeGreaterThanOrEqual(140);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.length).toBeLessThan(100);
  });

  it("retries proxy error pages until the API answers, and a longer Retry-After ends the call", async () => {
    let { ai, requests } = client([
      stream(STARTED + delta(1, 1, "Shards "), "drop"),
      page(502),
      page(503),
      page(504),
      stream(delta(2, 1, "are ranked") + COMPLETED),
    ]);
    const run = ai.stream(ASK);
    await read(run);
    expect(run.outcome).toBe("completed");
    expect(requests).toHaveLength(5);

    ({ ai, requests } = client([page(502, 60)]));
    const error = (await rejection(ai.send(ASK))) as CorfedoError;
    expect([error.failure, error.serverCode, error.retryAfter]).toEqual([
      CorfedoFailure.ServiceUnavailable,
      undefined,
      60,
    ]);
    expect(requests).toHaveLength(1);
  });

  it("fails the call with typed failures for stream errors, oversized events and events before the start", async () => {
    let { ai } = client([stream(STARTED + streamError("permission_denied", false))]);
    const denied = (await rejection(read(ai.stream(ASK)))) as CorfedoError;
    expect([denied.failure, denied.serverCode]).toEqual([CorfedoFailure.AccessDenied, "permission_denied"]);
    expect(denied.message).not.toContain("secret");

    ({ ai } = client([stream(STARTED + delta(1, 1, "x".repeat(2048)))], {}, { maximumResponseBytes: 1024 }));
    expect(((await rejection(read(ai.stream(ASK)))) as CorfedoError).failure).toBe(CorfedoFailure.ResponseTooLarge);

    ({ ai } = client([stream(delta(1, 1, "x"))]));
    expect(((await rejection(read(ai.stream(ASK)))) as CorfedoError).failure).toBe(CorfedoFailure.ProtocolIncompatible);

    ({ ai } = client([stream(`${STARTED}event: text.delta\ndata: {"type":"run.status"}\n\n`)]));
    expect(((await rejection(read(ai.stream(ASK)))) as CorfedoError).failure).toBe(CorfedoFailure.ProtocolIncompatible);
  });

  it("keeps the code, scope and spending limit of start refusals", async () => {
    const { ai, requests } = client([
      failure("missing_scope", 403, { scope: "corfedo:ai:invoke" }),
      failure("conversation_busy", 409),
      failure("limit_exceeded", 409, { limit: { scope: "tenant", resetsAt: "2026-11-01T00:00:00Z" } }),
    ]);
    const scope = (await rejection(read(ai.stream(ASK)))) as CorfedoError;
    expect([scope.failure, scope.serverCode, scope.scope]).toEqual([
      CorfedoFailure.AccessDenied,
      "missing_scope",
      "corfedo:ai:invoke",
    ]);
    const busy = (await rejection(ai.send(ASK))) as CorfedoError;
    expect([busy.failure, busy.serverCode]).toEqual([CorfedoFailure.Conflict, "conversation_busy"]);
    const limit = (await rejection(ai.send(ASK))) as CorfedoError;
    expect([limit.failure, limit.spendingLimit?.scope]).toEqual([CorfedoFailure.SpendingLimitReached, "tenant"]);
    expect(requests).toHaveLength(3);
  });

  it("resends a lost waiting request and returns the run result", async () => {
    const result = {
      runId: RUN,
      conversationId: CONVERSATION,
      messageId: MESSAGE,
      status: "waitingForClient",
      requiredCalls: [TOOL_CALL],
      sequence: "6",
    };
    const { ai, requests } = client([failure("unavailable", 503), json(result)]);
    const waited = await ai.send({ ...ASK, stream: true });
    expect([waited.status, waited.requiredCalls[0]?.callId, waited.sequence]).toEqual(["waitingForClient", CALL, 6n]);
    expect(requests[1]?.body).toBe(requests[0]?.body);
    expect(requests[1]?.body).not.toContain("stream");
    expect(requests[1]?.accept).toBe("application/json");
  });

  it("gives a message without a client message ID a new one per call, which its resends keep", async () => {
    const result = {
      runId: RUN,
      conversationId: CONVERSATION,
      messageId: MESSAGE,
      status: "ended",
      outcome: "completed",
      answer: "a",
      requiredCalls: [],
      sequence: "9",
    };
    const { ai, requests } = client([
      stream("", "drop"),
      stream(STARTED + COMPLETED),
      failure("unavailable", 503),
      json(result),
    ]);
    const message: SendAiMessage = { text: "q" };
    await read(ai.stream(message));
    await ai.send(message);
    const ids = requests.map((request) => JSON.parse(request.body).clientMessageId as string);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect([ids[0], ids[2]]).toEqual([ids[1], ids[3]]);
    expect(ids[0]).not.toBe(ids[2]);
    expect(message.clientMessageId).toBeUndefined();
  });

  it("renews an expired credential and reattaches inside the same call", async () => {
    let token = 0;
    const credential: Credential = {
      acquire: async () => ({
        token: `token-${++token}`,
        binding: BINDING,
        expiresAt: new Date(Date.now() + 3_600_000),
        proofKey: undefined,
      }),
    };
    const { ai, requests } = client(
      [
        stream(STARTED + delta(1, 1, "a") + streamError("credential_expired", true)),
        stream(delta(2, 1, "b") + COMPLETED),
      ],
      {},
      {},
      credential,
    );
    const run = ai.stream(ASK);
    await read(run);
    expect(requests.map((request) => [request.path, request.authorization])).toEqual([
      ["/api/v1/ai/messages", "Bearer token-1"],
      [`/api/v1/ai/runs/${RUN}/events?after=1`, "Bearer token-2"],
    ]);
    expect(run.steps.map((step) => step.text)).toEqual(["ab"]);
  });

  it("uses the routes of run, profile and conversation operations", async () => {
    const conversation = {
      conversationId: CONVERSATION,
      title: "t",
      createdAt: "2026-10-27T10:00:00Z",
      lastActivityAt: "2026-10-27T10:00:00Z",
      running: false,
      messages: [],
    };
    const { ai, requests } = client([
      json({ type: "run.snapshot", runId: RUN, sequence: "6", status: "running", steps: [], pendingCalls: [] }),
      json({ outcome: "requested" }),
      json({
        profiles: [{ profileId: PROFILE, name: "Default", description: "", model: "m", default: true, usable: true }],
      }),
      json({ conversations: [], nextCursor: "n" }),
      json(conversation),
      () => new Response(null, { status: 204 }),
    ]);
    expect((await ai.getRun(RUN)).sequence).toBe(6n);
    expect((await ai.cancel(RUN)).outcome).toBe("requested");
    expect((await ai.listProfiles()).profiles[0]?.default).toBe(true);
    expect((await ai.listConversations({ limit: 10, cursor: "a b" })).nextCursor).toBe("n");
    expect((await ai.getConversation(CONVERSATION, { limit: 5, beforeOrdinal: 9 })).title).toBe("t");
    await ai.deleteConversation(CONVERSATION);
    expect(requests.map((request) => [request.method, request.path])).toEqual([
      ["GET", `/api/v1/ai/runs/${RUN}`],
      ["POST", `/api/v1/ai/runs/${RUN}/cancel`],
      ["GET", "/api/v1/ai/profiles"],
      ["GET", "/api/v1/ai/conversations?limit=10&cursor=a%20b"],
      ["GET", `/api/v1/ai/conversations/${CONVERSATION}?limit=5&beforeOrdinal=9`],
      ["DELETE", `/api/v1/ai/conversations/${CONVERSATION}`],
    ]);
    expect(requests[1]?.body).toBe("");
  });

  it("rejects requests outside the server bounds before sending", async () => {
    const { ai, requests } = client([]);
    const invalid = (action: () => unknown) => {
      try {
        action();
      } catch (error) {
        return (error as CorfedoError).failure;
      }
      return undefined;
    };
    const large = "x".repeat(64 * 1024);
    expect(invalid(() => ai.streamToolResults(CONVERSATION, { results: [{ callId: CALL, output: large }] }))).toBe(
      CorfedoFailure.InvalidRequest,
    );
    expect(invalid(() => ai.streamToolResults(CONVERSATION, { results: [{ callId: CALL }] }))).toBe(
      CorfedoFailure.InvalidRequest,
    );
    expect(invalid(() => ai.stream({ ...ASK, text: " " }))).toBe(CorfedoFailure.InvalidRequest);
    expect(invalid(() => ai.stream({ ...ASK, text: "x".repeat(100_001) }))).toBe(CorfedoFailure.InvalidRequest);
    expect(
      ((await rejection(ai.send({ ...ASK, clientMessageId: "00000000-0000-0000-0000-000000000000" }))) as CorfedoError)
        .failure,
    ).toBe(CorfedoFailure.InvalidRequest);
    const nullId = { ...ASK, clientMessageId: null } as unknown as SendAiMessage;
    expect(invalid(() => ai.stream(nullId))).toBe(CorfedoFailure.InvalidRequest);
    expect(((await rejection(ai.send(nullId))) as CorfedoError).failure).toBe(CorfedoFailure.InvalidRequest);
    expect(() => ai.reattach("run")).toThrow(TypeError);
    expect(requests).toEqual([]);
  });

  it("ends the subscription when the caller aborts", async () => {
    const { ai } = client([stream(STARTED + delta(1, 1, "a"), "hang")]);
    const controller = new AbortController();
    const run = ai.stream(ASK, { signal: controller.signal });
    const types: string[] = [];
    const reason = new Error("stopped");
    const reading = (async () => {
      for await (const item of run) {
        types.push(item.type);
        if (item.type === "text.delta") controller.abort(reason);
      }
    })();
    expect(await rejection(reading)).toBe(reason);
    expect(types).toEqual(["run.started", "text.delta"]);
  });

  it("reads events across chunk boundaries with any line ending", async () => {
    const text = "event: a\r\ndata: 1\r\ndata:2\r\n\r\n: comment\rid: 3\revent: b\rdata: ü\r\revent: c\n\ndata: x\n\n";
    const bytes = encoder.encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // One byte per chunk splits CRLF pairs and multi-byte characters.
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const events = [];
    for await (const item of readEvents(body, 1024, 1000, "test", undefined)) events.push(item);
    expect(events).toEqual([
      { event: "a", data: "1\n2" },
      { event: "b", data: "ü" },
      { event: "message", data: "x" },
    ]);
  });
});
