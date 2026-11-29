import type { CorfedoClient } from "@corfedo/client";
import { createCorfedoLangChainTools } from "@corfedo/langchain";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, ToolMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { createAgent } from "langchain";
import { describe, expect, it } from "vitest";
import { failure, fixedClient, REPOSITORY, rejection, response, Script } from "../client/fixtures.js";

const PREFIX = "/api/v1/";

/** A chat model that answers with scripted messages and records what it receives. */
class ScriptedChatModel extends BaseChatModel {
  readonly received: BaseMessage[][] = [];
  bound: unknown[] = [];
  private readonly replies: AIMessage[];

  constructor(replies: AIMessage[]) {
    super({});
    this.replies = replies;
  }

  _llmType(): string {
    return "scripted";
  }

  override bindTools(tools: unknown[]) {
    this.bound = tools;
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.received.push(messages);
    const message = this.replies.shift();
    if (message === undefined) throw new Error("No scripted reply left.");
    return { generations: [{ text: typeof message.content === "string" ? message.content : "", message }] };
  }
}

function calls(...toolCalls: { id: string; name: string; args: Record<string, unknown> }[]) {
  return new AIMessage({ content: "", tool_calls: toolCalls.map((call) => ({ ...call, type: "tool_call" as const })) });
}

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

function toolMessages(model: ScriptedChatModel, index: number): ToolMessage[] {
  return (model.received[index] ?? []).filter((message): message is ToolMessage => ToolMessage.isInstance(message));
}

describe("LangChain tools", () => {
  it("define structured tools with the JSON Schemas", () => {
    const tools = createCorfedoLangChainTools(client(api()), { groups: [], tools: ["read_file", "connection_info"] });
    expect(tools.map((t) => t.name)).toEqual(["read_file", "connection_info"]);
    expect(tools[0]?.schema).toMatchObject({ type: "object", required: ["repo", "path"], additionalProperties: false });
  });

  it("run two calls in an agent and return exact JSON text", async () => {
    const script = api();
    const model = new ScriptedChatModel([
      calls(
        { id: "c1", name: "list_repositories", args: { limit: 5 } },
        { id: "c2", name: "search_code", args: { query: "retries" } },
      ),
      new AIMessage("done"),
    ]);
    const agent = createAgent({ model, tools: createCorfedoLangChainTools(client(script)) });
    const result = await agent.invoke({ messages: [{ role: "user", content: "q" }] });
    expect(result.messages.at(-1)?.content).toBe("done");
    expect((model.bound as { name: string }[]).map((t) => t.name)).toContain("search_code");
    const results = Object.fromEntries(toolMessages(model, 1).map((m) => [m.tool_call_id, m.content]));
    expect(results).toEqual({
      c1: `{"repos":[{"name":"${REPOSITORY}"}],"next":"9007199254740993"}`,
      c2: '{"status":"complete"}',
    });
  });

  it("return tool failures to the model and continue", async () => {
    const script = api();
    const model = new ScriptedChatModel([
      calls({ id: "c1", name: "search_code", args: { query: "x", limit: 99 } }),
      new AIMessage("done"),
    ]);
    const agent = createAgent({ model, tools: createCorfedoLangChainTools(client(script)) });
    const result = await agent.invoke({ messages: [{ role: "user", content: "q" }] });
    expect(result.messages.at(-1)?.content).toBe("done");
    expect(script.count("search")).toBe(0);
    const [message] = toolMessages(model, 1);
    expect(message?.status).toBe("error");
    // The agent's tool node formats the error with its name and a retry hint.
    expect(message?.content).toBe(
      "CorfedoToolError: InvalidArguments: limit must be between 1 and 50.\n Please fix your mistakes.",
    );
  });

  it("report failures that need the application to the model, since the tool node catches every error", async () => {
    const script = new Script();
    script.route("POST", "acme.corfedo.example", `${PREFIX}search`, () => failure("unauthenticated", 401));
    const model = new ScriptedChatModel([
      calls({ id: "c1", name: "search_code", args: { query: "x" } }),
      new AIMessage("done"),
    ]);
    const agent = createAgent({ model, tools: createCorfedoLangChainTools(client(script)) });
    const result = await agent.invoke({ messages: [{ role: "user", content: "q" }] });
    expect(result.messages.at(-1)?.content).toBe("done");
    expect(toolMessages(model, 1)[0]?.status).toBe("error");
  });

  it("cancel the request with the run's abort signal", async () => {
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
    const model = new ScriptedChatModel([calls({ id: "c1", name: "search_code", args: { query: "x" } })]);
    const agent = createAgent({ model, tools: createCorfedoLangChainTools(client(script)) });
    const controller = new AbortController();
    const pending = agent.invoke({ messages: [{ role: "user", content: "q" }] }, { signal: controller.signal });
    await reached;
    controller.abort(new Error("stopped"));
    await rejection(pending);
    expect(requestSignal?.aborted).toBe(true);
    expect(model.received).toHaveLength(1);
  });
});
