// The Corfedo chat model through LangChain's agent loop and runnables, against scripted run streams.
import {
  ChatCorfedo,
  CorfedoOutputDiscardedError,
  CorfedoRunError,
  CorfedoUnsupportedInputError,
} from "@corfedo/langchain";
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { createAgent } from "langchain";
import { describe, expect, it } from "vitest";
import {
  aiClient,
  CALL,
  CONVERSATION,
  completed,
  delta,
  discarded,
  outcomes,
  PROFILE,
  RUN,
  requiresAction,
  snapshot,
  started,
  stepCompleted,
  stream,
  toolCompleted,
  toolStarted,
} from "./ai-fixtures.js";

const readLocal = (calls: unknown[]) =>
  tool(
    async (input: { path: string }) => {
      calls.push(input);
      return "local content";
    },
    {
      name: "read_local",
      description: "Reads a local file.",
      schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  );

const FIRST_TURN =
  started() +
  toolStarted(1) +
  toolCompleted(2) +
  delta(3, 1, "Reading ") +
  delta(4, 1, "the file.") +
  stepCompleted(5, 1) +
  requiresAction(6);
const SECOND_TURN =
  outcomes() +
  snapshot(6, "running", [{ step: 1, text: "Reading the file.", committed: true }]) +
  delta(7, 2, "It says ") +
  delta(8, 2, "hello.") +
  completed(9, "It says hello.");

describe("LangChain chat model", () => {
  it("runs a client tool in an agent and sends only its result on the next call", async () => {
    const { client, requests } = aiClient([stream(FIRST_TURN), stream(SECOND_TURN)]);
    const calls: unknown[] = [];
    const agent = createAgent({ model: new ChatCorfedo({ client }), tools: [readLocal(calls)] });
    const state = await agent.invoke(
      { messages: [{ role: "user", content: "What does a.txt say?" }] },
      { configurable: { corfedo: { references: [{ kind: "repository", repository: "corfedo-search" }] } } },
    );
    const last = state.messages.at(-1) as AIMessage;
    expect(last.content).toBe("It says hello.");
    expect(calls).toEqual([{ path: "a.txt" }]);
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /api/v1/ai/messages",
      `POST /api/v1/ai/conversations/${CONVERSATION}/tool-results`,
    ]);
    expect(requests[0]?.body).toMatchObject({
      text: "What does a.txt say?",
      references: [{ kind: "repository", repository: "corfedo-search" }],
      clientTools: [{ name: "read_local", description: "Reads a local file.", parameters: { type: "object" } }],
    });
    expect(requests[1]?.body).toEqual({ results: [{ callId: CALL, output: "local content" }], stream: true });
    expect(last.response_metadata).toMatchObject({
      corfedo: { conversationId: CONVERSATION, runId: RUN, outcome: "completed" },
      finish_reason: "stop",
    });
    expect(last.usage_metadata).toMatchObject({ input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  });

  it("streams an agent's tool loop and does not repeat the text of earlier calls", async () => {
    const { client, requests } = aiClient([
      stream(FIRST_TURN.slice(0, FIRST_TURN.indexOf("event: text.delta")) + delta(3, 1, "Reading "), "drop"),
      stream(delta(4, 1, "the file.") + stepCompleted(5, 1) + requiresAction(6)),
      stream(SECOND_TURN),
    ]);
    const calls: unknown[] = [];
    const agent = createAgent({ model: new ChatCorfedo({ client }), tools: [readLocal(calls)] });
    const text: string[] = [];
    for await (const [chunk] of await agent.stream(
      { messages: [{ role: "user", content: "What does a.txt say?" }] },
      { streamMode: "messages" },
    ))
      if (AIMessageChunk.isInstance(chunk) && typeof chunk.content === "string") text.push(chunk.content);
    expect(text.join("")).toBe("Reading the file.It says hello.");
    expect(calls).toHaveLength(1);
    expect(requests.map((request) => request.path)).toEqual([
      "/api/v1/ai/messages",
      `/api/v1/ai/runs/${RUN}/events?after=3`,
      `/api/v1/ai/conversations/${CONVERSATION}/tool-results`,
    ]);
  });

  it("continues the conversation of the history's latest AI message", async () => {
    const { client, requests } = aiClient([
      stream(started() + completed(1, "First.")),
      stream(started() + completed(1, "Second.")),
    ]);
    const model = new ChatCorfedo({ client });
    const first = await model.invoke([new HumanMessage("One?")]);
    const second = await model.invoke([new HumanMessage("One?"), first, new HumanMessage("Two?")]);
    expect(second.content).toBe("Second.");
    expect(requests[1]?.body).toMatchObject({ conversationId: CONVERSATION, text: "Two?" });
  });

  it("layers the call's Corfedo options over those of the run configuration", async () => {
    const { client, requests } = aiClient([stream(started() + completed(1, "A."))]);
    const model = new ChatCorfedo({ client }).withConfig({ corfedo: { tools: ["search_code"] } });
    await model.invoke("q", { configurable: { corfedo: { tools: ["read_file"], limits: { modelCallBudget: 3 } } } });
    expect(requests[0]?.body).toMatchObject({
      tools: ["search_code"],
      limits: { modelCallBudget: 3 },
    });
  });

  it("returns the client tool calls of a waiting run and submits tool messages", async () => {
    const { client, requests } = aiClient([stream(FIRST_TURN), stream(SECOND_TURN)]);
    const model = new ChatCorfedo({ client }).bindTools([readLocal([])]);
    const first = await model.invoke([new HumanMessage("What does a.txt say?")]);
    expect(first.tool_calls).toEqual([{ type: "tool_call", id: CALL, name: "read_local", args: { path: "a.txt" } }]);
    expect(first.response_metadata).toMatchObject({ finish_reason: "tool_calls" });
    const failed = new ToolMessage({ content: "not found", tool_call_id: CALL, status: "error" });
    const second = await model.invoke([new HumanMessage("What does a.txt say?"), first, failed]);
    expect(second.content).toBe("It says hello.");
    expect(requests[1]?.body).toEqual({ results: [{ callId: CALL, error: "not found" }], stream: true });
  });

  it("fails a stream whose streamed text is discarded", async () => {
    const { client } = aiClient([
      stream(started() + delta(1, 1, "Draft"), "drop"),
      stream(discarded(2, 1) + delta(3, 1, "Answer.") + completed(4, "Answer.")),
    ]);
    const error = await rejection(drain(new ChatCorfedo({ client }).stream([new HumanMessage("q")])));
    expect(error).toBeInstanceOf(CorfedoOutputDiscardedError);
    expect(error).toMatchObject({ runId: RUN, conversationId: CONVERSATION });
  });

  it("returns a structured answer once after the run ends", async () => {
    const answer = { files: ["a.rs"] };
    const { client, requests } = aiClient([
      stream(started() + delta(1, 1, '{"files":') + discarded(2, 1) + completed(3, answer)),
      stream(started() + delta(1, 1, '{"files":') + completed(3, answer)),
    ]);
    const schema = { type: "object", properties: { files: { type: "array", items: { type: "string" } } } };
    const model = new ChatCorfedo({ client }).withStructuredOutput<{ files: string[] }>(schema);
    expect(await model.invoke("Which files?")).toEqual(answer);
    expect(requests[0]?.body).toMatchObject({ outputSchema: schema });
    const parts: unknown[] = [];
    for await (const part of await model.stream("Which files?")) parts.push(part);
    expect(parts.at(-1)).toEqual(answer);
  });

  it("fails a run that ends without an answer with its outcome", async () => {
    const { client } = aiClient([stream(started() + completed(1, null, "costCapReached"))]);
    const error = await rejection(new ChatCorfedo({ client }).invoke("q"));
    expect(error).toBeInstanceOf(CorfedoRunError);
    expect(error).toMatchObject({ outcome: "costCapReached", runId: RUN });
  });

  it("rejects input it cannot send before sending anything", async () => {
    const { client, requests } = aiClient([]);
    const model = new ChatCorfedo({ client });
    const cases: [string, () => Promise<unknown>][] = [
      ["system message", () => model.invoke([new SystemMessage("Be brief."), new HumanMessage("q")])],
      ["messages", () => model.invoke([new HumanMessage("a"), new HumanMessage("b")])],
      ["messages", () => model.invoke([new HumanMessage("a"), new AIMessage("b"), new HumanMessage("c")])],
      [
        "user message content",
        () => model.invoke([new HumanMessage({ content: [{ type: "image_url", image_url: "https://x/y.png" }] })]),
      ],
      ["stop", () => model.invoke("q", { stop: ["\n"] })],
      ["tool_choice", () => model.invoke("q", { tool_choice: "any" })],
      ["corfedo.temperature", () => model.invoke("q", { corfedo: { temperature: 1 } as never })],
      [
        "conversationId",
        () =>
          model.invoke(
            [
              new HumanMessage("a"),
              new AIMessage({ content: "b", response_metadata: { corfedo: { conversationId: CONVERSATION } } }),
              new HumanMessage("c"),
            ],
            { corfedo: { conversationId: PROFILE } },
          ),
      ],
      [
        "withStructuredOutput method functionCalling",
        async () => model.withStructuredOutput({}, { method: "functionCalling" }),
      ],
    ];
    for (const [input, call] of cases) {
      const error = await rejection(call());
      expect(error, input).toBeInstanceOf(CorfedoUnsupportedInputError);
      expect(error).toMatchObject({ code: "unsupported_input", input });
    }
    expect(requests).toEqual([]);
  });
});

async function drain(stream: Promise<AsyncIterable<unknown>>): Promise<void> {
  for await (const _ of await stream);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection.");
}
