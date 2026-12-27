import { afterEach, describe, expect, it, vi } from "vitest";
import { AIMessage, HumanMessage, type AIMessageChunk } from "@langchain/core/messages";
import { AnthropicLangChainModelProvider, dropUnreplayableAssistantTurns, normalizeBaseUrl } from "./anthropic.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Anthropic model discovery", () => {
  it("lists models returned by Anthropic", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: "claude-sonnet-5", display_name: "Claude Sonnet 5" },
        { id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5" },
      ],
    }), { status: 200 }));
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://anthropic.example/",
      catalogProvider: "anthropic-compatible",
      fetch: fetchFn,
      modelsDevFetch: vi.fn(async () => new Response(JSON.stringify({
        "anthropic-compatible": {
          models: {
            "claude-sonnet-5": {
              limit: { context: 1_000_000, output: 128_000 },
            },
          },
        },
      }), { status: 200 })),
    });

    await expect(provider.listModels()).resolves.toEqual([
      expect.objectContaining({
        id: "claude-sonnet-5",
        displayName: "Claude Sonnet 5 (Anthropic)",
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
      }),
      expect.objectContaining({
        id: "claude-haiku-4-5",
        displayName: "Claude Haiku 4.5 (Anthropic)",
      }),
    ]);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://anthropic.example/v1/models?limit=1000",
      expect.objectContaining({
        headers: {
          "anthropic-version": "2023-06-01",
          "x-api-key": "test-key",
        },
      }),
    );
  });

  it("reports authentication failures", async () => {
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      fetch: vi.fn(async () => new Response(null, { status: 401 })),
    });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "ModelCatalogError",
      code: "authentication",
      retryable: false,
    });
  });

  it("replaces a cleared custom endpoint with the environment fallback", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://anthropic-fallback.example");
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://anthropic-custom.example",
      fetch: fetchFn,
    });

    provider.configure({
      method: "api-key",
      values: { apiKey: "test-key" },
    });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://anthropic-fallback.example/v1/models?limit=1000",
      expect.any(Object),
    );
  });
});

describe("Anthropic model construction", () => {
  it("discovers and projects catalog context while retaining native capabilities", async () => {
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      fetch: vi.fn(async () => new Response(JSON.stringify({
        data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }],
      }), { status: 200 })),
      modelsDevFetch: vi.fn(async () => new Response(JSON.stringify({
        anthropic: {
          models: {
            "claude-sonnet-5": {
              limit: { context: 750_000 },
            },
          },
        },
      }), { status: 200 })),
    });

    const model = await provider.buildModel("claude-sonnet-5");

    expect(model.profile).toMatchObject({
      maxInputTokens: 750_000,
      imageInputs: true,
      toolCalling: true,
    });
  });

  it("streams tool calls through a custom Messages endpoint", async () => {
    const requests: Array<{
      url: string;
      authorization: string | null;
      apiKey: string | null;
      hasTool: boolean;
    }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        authorization: headers.get("authorization"),
        apiKey: headers.get("x-api-key"),
        hasTool: String(init?.body).includes("lookup"),
      });
      return eventStream([
        {
          type: "message_start",
          message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "anthropic.claude-opus-5",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_1",
            name: "lookup",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{}" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      ]);
    }));
    const provider = new AnthropicLangChainModelProvider({
      models: [{
        id: "anthropic.claude-opus-5",
        provider: "anthropic",
        displayName: "Claude Opus 5",
      }],
    });
    provider.configure({
      method: "api-key",
      values: {
        apiKey: "test-key",
        baseUrl: "https://proxy.example/anthropic",
        authMode: "api-key",
      },
    });

    const model = await provider.buildModel("anthropic.claude-opus-5");
    const chunks = await collect(model.bindTools!([TEST_TOOL]).stream("hello"));
    const toolChunks = chunks.flatMap(
      (chunk) => (chunk as { tool_call_chunks?: Array<{ name?: string; args?: string }> })
        .tool_call_chunks ?? [],
    );

    expect(requests).toEqual([{
      url: "https://proxy.example/anthropic/v1/messages",
      authorization: null,
      apiKey: "test-key",
      hasTool: true,
    }]);
    expect(toolChunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "lookup" }),
      expect.objectContaining({ args: "{}" }),
    ]));
  });

  it("supports bearer authentication with a custom Messages URL", async () => {
    const requests: Array<{
      url: string;
      authorization: string | null;
      apiKey: string | null;
    }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        authorization: headers.get("authorization"),
        apiKey: headers.get("x-api-key"),
      });
      return anthropicError("stop");
    }));
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://proxy.example/anthropic/v1/messages",
      authMode: "bearer",
      models: [{
        id: "anthropic.claude-opus-5",
        provider: "anthropic",
        displayName: "Claude Opus 5",
      }],
    });

    const model = await provider.buildModel("anthropic.claude-opus-5");
    await expect(collect(model.stream("hello"))).rejects.toThrow("stop");

    expect(requests).toEqual([{
      url: "https://proxy.example/anthropic/v1/messages",
      authorization: "Bearer test-key",
      apiKey: null,
    }]);
  });

  it("exposes custom endpoint metadata and bearer authentication in provider settings", () => {
    const provider = new AnthropicLangChainModelProvider();
    const fields = provider.authSchema[0]?.fields;

    expect(fields?.find((field) => field.key === "baseUrl")).toMatchObject({
      type: "text",
      required: false,
    });
    expect(fields?.find((field) => field.key === "authMode")).toMatchObject({
      type: "select",
      default: "api-key",
      options: [
        { value: "api-key" },
        { value: "bearer" },
      ],
    });
    expect(fields?.find((field) => field.key === "catalogProvider")).toMatchObject({
      label: "models.dev provider",
      type: "text",
      required: false,
    });
  });
});

describe("Anthropic endpoint normalization", () => {
  it("accepts either an API base URL or a full Messages URL", () => {
    expect(normalizeBaseUrl("https://api.anthropic.com/")).toBe("https://api.anthropic.com");
    expect(normalizeBaseUrl(
      "https://proxy.example/anthropic/v1/messages",
    )).toBe("https://proxy.example/anthropic");
  });

  it("removes long trailing slash runs without changing the endpoint", () => {
    expect(normalizeBaseUrl(`https://api.anthropic.com${"/".repeat(80_000)}`)).toBe(
      "https://api.anthropic.com",
    );
  });
});

const TEST_TOOL = {
  type: "function" as const,
  function: {
    name: "lookup",
    description: "Look up a value",
    parameters: { type: "object", properties: {} },
  },
};

function anthropicError(message: string): Response {
  return new Response(JSON.stringify({
    error: { message, type: "invalid_request_error" },
  }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });
}

describe("Anthropic replay", () => {
  it("drops an assistant turn left with neither content nor tool calls", async () => {
    // A turn whose only tool call was cut off at the output limit keeps nothing to
    // replay, and Anthropic rejects an assistant message with empty content.
    const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return eventStream([
        {
          type: "message_start",
          message: {
            id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5",
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]);
    }));
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      models: [{ id: "claude-opus-5", provider: "anthropic", displayName: "Claude Opus 5" }],
    });
    const model = await provider.buildModel("claude-opus-5");
    const cutOff = new AIMessage({
      content: [],
      invalid_tool_calls: [{ type: "invalid_tool_call", id: "toolu_1", name: "write_file", args: '{"content":"unfin', error: "cut off" }],
      response_metadata: { stop_reason: "max_tokens" },
    });

    for await (const _ of await model.stream([new HumanMessage("first"), cutOff, new HumanMessage("again")])) void _;

    expect(bodies[0]!.messages.map((m) => m.role)).not.toContain("assistant");
  });

  it("keeps assistant turns with text or tool calls", () => {
    const messages = [
      new HumanMessage("hi"),
      new AIMessage("hello"),
      new AIMessage({ content: "", tool_calls: [{ id: "a", name: "ls", args: {} }] }),
      new AIMessage({ content: [{ type: "text", text: " " }] }),
    ];
    expect(dropUnreplayableAssistantTurns(messages)).toEqual(messages.slice(0, 3));
    const replayable = messages.slice(0, 3);
    expect(dropUnreplayableAssistantTurns(replayable)).toBe(replayable);
  });
});

describe("Anthropic refusals", () => {
  async function streamedMessage(stopReason: string, stopDetails?: Record<string, unknown>) {
    vi.stubGlobal("fetch", vi.fn(async () => eventStream([
      {
        type: "message_start",
        message: {
          id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5",
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null, ...(stopDetails && { stop_details: stopDetails }) },
        usage: { output_tokens: 2 },
      },
      { type: "message_stop" },
    ])));
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      models: [{ id: "claude-opus-5", provider: "anthropic", displayName: "Claude Opus 5" }],
    });
    const model = await provider.buildModel("claude-opus-5");
    let message: AIMessageChunk | undefined;
    for await (const chunk of await model.stream("hello")) {
      message = message ? message.concat(chunk) : chunk;
    }
    if (!message) throw new Error("Expected a streamed message");
    return message;
  }

  it("keeps a streamed refusal as a refusal content block", async () => {
    // The agent's refusal middleware only recognizes the block, not the finish reason.
    const message = await streamedMessage("refusal", {
      type: "refusal",
      category: "cyber",
      explanation: "Declined by policy.",
    });

    expect(message.contentBlocks).toEqual([
      expect.objectContaining({ type: "text", text: "Partial" }),
      { type: "refusal", refusal: "Declined by policy.", extras: { category: "cyber" } },
    ]);
  });

  it("keeps a refusal that arrives without stop details", async () => {
    const message = await streamedMessage("refusal");

    expect(message.contentBlocks).toEqual([
      expect.objectContaining({ type: "text", text: "Partial" }),
      { type: "refusal", refusal: "" },
    ]);
  });

  it("adds no refusal block to an ordinary turn", async () => {
    const message = await streamedMessage("end_turn");

    expect(message.contentBlocks.map((block) => block.type)).toEqual(["text"]);
  });

  it("caps the output budget at the model's advertised limit", async () => {
    const provider = new AnthropicLangChainModelProvider({
      apiKey: "test-key",
      maxTokens: 8_192,
      models: [{
        id: "claude-small",
        provider: "anthropic",
        displayName: "Claude Small",
        maxOutputTokens: 4_096,
      }],
    });

    const model = await provider.buildModel("claude-small");

    expect((model as unknown as { maxTokens: number }).maxTokens).toBe(4_096);
  });
});

async function collect<T>(stream: Promise<AsyncIterable<T>>): Promise<T[]> {
  const chunks: T[] = [];
  for await (const chunk of await stream) chunks.push(chunk);
  return chunks;
}

function eventStream(events: Array<{ type: string } & Record<string, unknown>>): Response {
  const body = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}
