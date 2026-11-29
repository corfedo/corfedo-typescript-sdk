// The Corfedo language model through the AI SDK's own tool loops, against scripted run streams.
import {
  CorfedoOutputDiscardedError,
  CorfedoRunError,
  CorfedoUnsupportedInputError,
  createCorfedoLanguageModel,
} from "@corfedo/ai-sdk";
import { generateText, isStepCount, jsonSchema, Output, streamText, tool } from "ai";
import { describe, expect, it } from "vitest";
import {
  aiClient,
  CALL,
  CONVERSATION,
  CORE_CALL,
  completed,
  delta,
  discarded,
  outcomes,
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
  tool({
    description: "Reads a local file.",
    inputSchema: jsonSchema<{ path: string }>({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    }),
    execute: async (input) => {
      calls.push(input);
      return { text: "local content" };
    },
  });

const FIRST_TURN =
  started() +
  toolStarted(1) +
  toolCompleted(2) +
  delta(3, 1, "Reading ") +
  delta(4, 1, "the file.") +
  stepCompleted(5, 1) +
  requiresAction(6);

describe("AI SDK language model", () => {
  it("runs a client tool in generateText and sends only its result on the next step", async () => {
    const { client, requests } = aiClient([
      stream(FIRST_TURN),
      stream(
        outcomes() +
          snapshot(6, "running", [{ step: 1, text: "Reading the file.", committed: true }]) +
          completed(9, "It says [local content](cite:c1)."),
      ),
    ]);
    const calls: unknown[] = [];
    const result = await generateText({
      model: createCorfedoLanguageModel(client),
      tools: { read_local: readLocal(calls) },
      stopWhen: isStepCount(5),
      prompt: "What does a.txt say?",
      providerOptions: {
        corfedo: { sources: { mode: "only", repositories: [{ kind: "name", name: "corfedo-search" }] } },
      },
    });
    expect(result.text).toBe("It says [local content](cite:c1).");
    expect(calls).toEqual([{ path: "a.txt" }]);
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /api/v1/ai/messages",
      `POST /api/v1/ai/conversations/${CONVERSATION}/tool-results`,
    ]);
    expect(requests[0]?.body).toMatchObject({
      text: "What does a.txt say?",
      stream: true,
      sources: { mode: "only" },
      clientTools: [{ name: "read_local", description: "Reads a local file.", parameters: { type: "object" } }],
    });
    expect(requests[1]?.body).toEqual({
      results: [{ callId: CALL, output: { text: "local content" } }],
      stream: true,
    });
    const core = result.steps[0]?.content.filter((part) => part.type === "tool-call" && part.providerExecuted);
    expect(core).toMatchObject([{ toolCallId: CORE_CALL, toolName: "search_code", dynamic: true }]);
    expect(result.finishReason).toBe("stop");
    expect(result.providerMetadata?.corfedo).toMatchObject({
      conversationId: CONVERSATION,
      runId: RUN,
      outcome: "completed",
      citations: { c1: { repository: { id: "9007199254740993" } } },
    });
    expect(result.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      inputTokenDetails: { cacheReadTokens: 4, noCacheTokens: 6 },
    });
  });

  it("streams a tool loop, recovers a dropped connection and does not repeat earlier steps", async () => {
    const { client, requests } = aiClient([
      stream(FIRST_TURN.slice(0, FIRST_TURN.indexOf("event: text.delta")) + delta(3, 1, "Reading "), "drop"),
      stream(delta(3, 1, "Reading ") + delta(4, 1, "the file.") + stepCompleted(5, 1) + requiresAction(6)),
      stream(
        outcomes() +
          snapshot(6, "running", [{ step: 1, text: "Reading the file.", committed: true }]) +
          delta(7, 2, "It says ") +
          delta(8, 2, "hello.") +
          completed(9, "It says hello."),
      ),
    ]);
    const calls: unknown[] = [];
    const result = streamText({
      model: createCorfedoLanguageModel(client),
      tools: { read_local: readLocal(calls) },
      stopWhen: isStepCount(5),
      prompt: "What does a.txt say?",
    });
    const chunks: string[] = [];
    for await (const text of result.textStream) chunks.push(text);
    expect(chunks.join("")).toBe("Reading the file.It says hello.");
    expect(await result.text).toBe("It says hello.");
    expect(calls).toHaveLength(1);
    expect(requests.map((request) => request.path)).toEqual([
      "/api/v1/ai/messages",
      `/api/v1/ai/runs/${RUN}/events?after=3`,
      `/api/v1/ai/conversations/${CONVERSATION}/tool-results`,
    ]);
  });

  it("continues the conversation named by the metadata of the previous response", async () => {
    const { client, requests } = aiClient([
      stream(started() + completed(1, "First.")),
      stream(started() + completed(1, "Second.")),
    ]);
    const model = createCorfedoLanguageModel(client);
    const first = await generateText({ model, prompt: "One?" });
    const second = await generateText({
      model,
      messages: [{ role: "user", content: "One?" }, ...first.response.messages, { role: "user", content: "Two?" }],
    });
    expect(second.text).toBe("Second.");
    expect(requests[1]?.body).toMatchObject({ conversationId: CONVERSATION, text: "Two?" });
  });

  it("appends text a replacing snapshot adds, and fails when it no longer holds streamed text", async () => {
    const extended = aiClient([
      stream(started() + delta(1, 1, "Shar"), "drop"),
      stream(
        snapshot(3, "running", [{ step: 1, text: "Shards are ranked.", committed: true }]) + completed(4, "Ranked."),
      ),
    ]);
    const chunks: string[] = [];
    for await (const text of streamText({ model: createCorfedoLanguageModel(extended.client), prompt: "q" }).textStream)
      chunks.push(text);
    expect(chunks).toEqual(["Shar", "ds are ranked."]);

    const replaced = aiClient([
      stream(started() + delta(1, 1, "Draft"), "drop"),
      stream(snapshot(3, "running", [{ step: 1, text: "Other", committed: true }]) + completed(4, "Other.")),
    ]);
    const error = await consume(streamText({ model: createCorfedoLanguageModel(replaced.client), prompt: "q" }));
    expect(error).toBeInstanceOf(CorfedoOutputDiscardedError);
    expect(error).toMatchObject({ runId: RUN, conversationId: CONVERSATION });
  });

  it("fails a stream whose streamed text is discarded, and ignores a discard of text it never returned", async () => {
    const { client } = aiClient([stream(started() + delta(1, 1, "Draft") + discarded(2, 1) + completed(3, "A."))]);
    expect(await consume(streamText({ model: createCorfedoLanguageModel(client), prompt: "q" }))).toBeInstanceOf(
      CorfedoOutputDiscardedError,
    );

    const quiet = aiClient([stream(started() + discarded(2, 1) + delta(3, 1, "Answer.") + completed(4, "Answer."))]);
    const result = streamText({ model: createCorfedoLanguageModel(quiet.client), prompt: "q" });
    expect(await result.text).toBe("Answer.");
  });

  it("returns a structured answer once after the run ends", async () => {
    const answer = { files: ["a.rs"] };
    const { client, requests } = aiClient([
      stream(
        started() +
          delta(1, 1, '{"files":') +
          discarded(2, 1) +
          delta(3, 1, '{"files":["a.rs"]}') +
          completed(4, answer),
      ),
    ]);
    const schema = { type: "object", properties: { files: { type: "array", items: { type: "string" } } } } as const;
    const result = streamText({
      model: createCorfedoLanguageModel(client),
      output: Output.object({ schema: jsonSchema<{ files: string[] }>(schema) }),
      prompt: "Which files?",
    });
    const chunks: string[] = [];
    for await (const text of result.textStream) chunks.push(text);
    expect(chunks).toEqual(['{"files":["a.rs"]}']);
    expect(await result.output).toEqual(answer);
    expect(requests[0]?.body).toMatchObject({ outputSchema: schema });
  });

  it("fails a run that ends without an answer with its outcome", async () => {
    const { client } = aiClient([stream(started() + completed(1, null, "structuredOutputInvalid"))]);
    const error = await rejection(generateText({ model: createCorfedoLanguageModel(client), prompt: "q" }));
    expect(error).toBeInstanceOf(CorfedoRunError);
    expect(error).toMatchObject({ outcome: "structuredOutputInvalid", failureCategory: "model", runId: RUN });
  });

  it("rejects input it cannot send before sending anything", async () => {
    const { client, requests } = aiClient([]);
    const model = createCorfedoLanguageModel(client);
    const cases = [
      { input: "temperature", call: () => generateText({ model, prompt: "q", temperature: 0.2 }) },
      { input: "system message", call: () => generateText({ model, system: "Be brief.", prompt: "q" }) },
      {
        input: "messages",
        call: () =>
          generateText({
            model,
            messages: [
              { role: "user", content: "a" },
              { role: "user", content: "b" },
            ],
          }),
      },
      {
        input: "user message content",
        call: () =>
          generateText({
            model,
            messages: [
              { role: "user", content: [{ type: "file", data: new Uint8Array([1]), mediaType: "image/png" }] },
            ],
          }),
      },
      {
        input: "providerOptions.corfedo.model",
        call: () => generateText({ model, prompt: "q", providerOptions: { corfedo: { model: "x" } } }),
      },
      {
        input: "providerOptions.corfedo.profileId",
        call: async () => {
          throw await consume(
            streamText({ model, prompt: "q", providerOptions: { corfedo: { profileId: "default" } } }),
          );
        },
      },
    ];
    for (const { input, call } of cases) {
      const error = await rejection(call());
      expect(error, input).toBeInstanceOf(CorfedoUnsupportedInputError);
      expect(error).toMatchObject({ code: "unsupported_input", input });
    }
    expect(requests).toEqual([]);
  });

  it("sends the conversation from provider options and names no profile", async () => {
    const { client, requests } = aiClient([stream(started() + completed(1, "A."))]);
    await generateText({
      model: createCorfedoLanguageModel(client),
      prompt: "q",
      providerOptions: { corfedo: { conversationId: CONVERSATION, tools: ["search_code"] } },
    });
    expect(requests[0]?.body).toMatchObject({
      conversationId: CONVERSATION,
      tools: ["search_code"],
    });
    expect(requests[0]?.body).not.toHaveProperty("profileId");
  });
});

// The AI SDK reports a rejected model call as an error part and a failed model stream by failing the iteration.
async function consume(result: { fullStream: AsyncIterable<{ type: string; error?: unknown }> }): Promise<unknown> {
  try {
    for await (const part of result.fullStream) if (part.type === "error") return part.error;
  } catch (error) {
    return error;
  }
  return undefined;
}

async function rejection(promise: PromiseLike<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection.");
}
