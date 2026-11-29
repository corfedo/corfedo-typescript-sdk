import { type CorfedoToolError, createCorfedoTools } from "@corfedo/ai-sdk";
import type { CorfedoClient } from "@corfedo/client";
import { generateText, isStepCount, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { failure, fixedClient, REPOSITORY, rejection, response, Script } from "../client/fixtures.js";

const PREFIX = "/api/v1/";
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function call(toolCallId: string, toolName: string, input: unknown) {
  return { type: "tool-call" as const, toolCallId, toolName, input: JSON.stringify(input) };
}

function step(...content: ReturnType<typeof call>[]) {
  return { content, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage, warnings: [] };
}

const answer = {
  content: [{ type: "text" as const, text: "done" }],
  finishReason: { unified: "stop" as const, raw: undefined },
  usage,
  warnings: [],
};

function api(): Script {
  const script = new Script();
  script.route("GET", "acme.corfedo.example", `${PREFIX}repositories`, () =>
    response({
      repositories: [{ repositoryId: "9007199254740993", name: REPOSITORY }],
      nextCursor: "9007199254740993",
    }),
  );
  script.route("POST", "acme.corfedo.example", `${PREFIX}search`, () => response({ status: "complete" }));
  return script;
}

function client(script: Script) {
  return fixedClient(script) as unknown as CorfedoClient;
}

/** Tool results the model received, by tool call ID. */
function toolResults(model: MockLanguageModelV4, index: number): Record<string, unknown> {
  const results: Record<string, unknown> = {};
  for (const message of model.doGenerateCalls[index]?.prompt ?? [])
    if (message.role === "tool")
      for (const part of message.content) if (part.type === "tool-result") results[part.toolCallId] = part.output;
  return results;
}

describe("AI SDK tools", () => {
  it("define the selected tools with their JSON Schemas", async () => {
    const tools = createCorfedoTools(client(api()), { groups: [], tools: ["read_file", "connection_info"] });
    expect(Object.keys(tools)).toEqual(["read_file", "connection_info"]);
    const model = new MockLanguageModelV4({ doGenerate: answer });
    await generateText({ model, tools, prompt: "q" });
    const declared = model.doGenerateCalls[0]?.tools ?? [];
    expect(declared.map((t) => t.name)).toEqual(["read_file", "connection_info"]);
    expect(declared[0]).toMatchObject({
      type: "function",
      inputSchema: { type: "object", required: ["repo", "path"], additionalProperties: false },
    });
  });

  it("run two parallel calls and pass exact JSON text to the model", async () => {
    const script = api();
    const model = new MockLanguageModelV4({
      doGenerate: [
        step(call("c1", "list_repositories", { limit: 5 }), call("c2", "search_code", { query: "retries" })),
        answer,
      ],
    });
    const result = await generateText({
      model,
      tools: createCorfedoTools(client(script)),
      prompt: "q",
      stopWhen: isStepCount(5),
    });
    expect(result.text).toBe("done");
    expect(script.count("repositories")).toBe(1);
    expect(script.count("search")).toBe(1);
    expect(toolResults(model, 1)).toEqual({
      c1: {
        type: "text",
        value: `{"repos":[{"name":"${REPOSITORY}"}],"next":"9007199254740993"}`,
      },
      c2: { type: "text", value: '{"status":"complete"}' },
    });
  });

  it("return tool failures to the model and continue the loop", async () => {
    const script = api();
    const model = new MockLanguageModelV4({
      doGenerate: [step(call("c1", "search_code", { query: "x", limit: 99 })), answer],
    });
    const result = await generateText({
      model,
      tools: createCorfedoTools(client(script)),
      prompt: "q",
      stopWhen: isStepCount(5),
    });
    expect(result.text).toBe("done");
    expect(script.count("search")).toBe(0);
    expect(toolResults(model, 1)).toEqual({
      // The AI SDK reports `error.toString()`, which prefixes the message with the error name.
      c1: { type: "error-text", value: "CorfedoToolError: InvalidArguments: limit must be between 1 and 50." },
    });
  });

  it("report failures that need the application to the model, since tools cannot end the loop", async () => {
    const script = new Script();
    script.route("POST", "acme.corfedo.example", `${PREFIX}search`, () => failure("unauthenticated", 401));
    const model = new MockLanguageModelV4({ doGenerate: [step(call("c1", "search_code", { query: "x" })), answer] });
    const result = await generateText({
      model,
      tools: createCorfedoTools(client(script)),
      prompt: "q",
      stopWhen: isStepCount(5),
    });
    expect(result.text).toBe("done");
    const [error] = result.steps[0]?.content.filter((part) => part.type === "tool-error") ?? [];
    expect((error as { error: CorfedoToolError } | undefined)?.error.requiresConsumer).toBe(true);
  });

  it("cancel the request with the call's abort signal", async () => {
    const script = new Script();
    let started!: () => void;
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    let requestSignal: AbortSignal | undefined;
    script.route("POST", "acme.corfedo.example", `${PREFIX}search`, (request) => {
      requestSignal = request.signal;
      started();
      return new Promise<Response>(() => {});
    });
    const controller = new AbortController();
    const model = new MockLanguageModelV4({ doGenerate: [step(call("c1", "search_code", { query: "x" })), answer] });
    const pending = generateText({
      model,
      tools: createCorfedoTools(client(script)),
      prompt: "q",
      stopWhen: isStepCount(5),
      abortSignal: controller.signal,
    });
    await reached;
    const reason = new Error("stopped");
    controller.abort(reason);
    await rejection(pending);
    expect(requestSignal?.aborted).toBe(true);
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("stream a tool loop", async () => {
    const script = api();
    const parts = (...chunks: unknown[]) =>
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
    const finish = (unified: "tool-calls" | "stop") => ({
      type: "finish",
      finishReason: { unified, raw: undefined },
      usage,
    });
    const model = new MockLanguageModelV4({
      doStream: [
        { stream: parts(call("c1", "list_repositories", {}), finish("tool-calls")) },
        {
          stream: parts(
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "done" },
            { type: "text-end", id: "t" },
            finish("stop"),
          ),
        },
      ] as never,
    });
    const result = streamText({
      model,
      tools: createCorfedoTools(client(script)),
      prompt: "q",
      stopWhen: isStepCount(5),
    });
    expect(await result.text).toBe("done");
    const second = model.doStreamCalls[1]?.prompt ?? [];
    const output = second.flatMap((m) => (m.role === "tool" ? m.content : []));
    expect(output).toMatchObject([
      {
        type: "tool-result",
        toolCallId: "c1",
        output: { type: "text", value: expect.stringContaining("9007199254740993") },
      },
    ]);
  });
});
