import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { ContextOverflowError } from "@langchain/core/errors";
import {
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import {
  convertMessagesToCompletionsMessageParams,
  convertMessagesToResponsesInput,
} from "@langchain/openai";
import {
  createOpenAiChatModel,
  isChatModel,
  OpenAiLangChainModelProvider,
  retryOutputCap,
} from "./openai.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

class StreamingHandler extends BaseCallbackHandler {
  name = "streaming";
  lc_prefer_streaming = true;
}

function completionsStreamCutOffAtLimit(): Response {
  const chunk = (delta: unknown, finishReason: string | null = null) => ({
    id: "chunk-1",
    object: "chat.completion.chunk",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const body = [chunk({ role: "assistant", content: "Partial" }), chunk({}, "length"), "[DONE]"]
    .map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`)
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("OpenAI model discovery", () => {
  it("lists chat models returned by the configured endpoint", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: "gpt-5.6-terra" },
        { id: "text-embedding-3-large" },
        { id: "custom-chat-model" },
      ],
    }), { status: 200 }));
    const provider = new OpenAiLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://proxy.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      expect.objectContaining({ id: "gpt-5.6-terra", provider: "openai" }),
      expect.objectContaining({ id: "custom-chat-model", provider: "openai" }),
    ]);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://proxy.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("reports missing credentials without calling discovery", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "");
    const fetchFn = vi.fn();
    const provider = new OpenAiLangChainModelProvider({ apiKey: "", fetch: fetchFn });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "ModelCatalogError",
      code: "credentials",
      retryable: false,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("discovers models from a keyless endpoint without an authorization header", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const fetchFn = vi.fn(async () => Response.json({ data: [{ id: "local-chat-model" }] }));
    const provider = new OpenAiLangChainModelProvider({
      baseUrl: "http://localhost:8080/v1",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toMatchObject([{ id: "local-chat-model" }]);
    expect(fetchFn).toHaveBeenCalledWith(
      "http://localhost:8080/v1/models",
      expect.objectContaining({ headers: {} }),
    );
  });

  it("rejects a blank API key unless a custom endpoint is configured", () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OPENAI_BASE_URL", "");
    const provider = new OpenAiLangChainModelProvider({ fetch: vi.fn() });

    expect(() => provider.configure({ method: "api-key", values: { apiKey: "" } }))
      .toThrow(/Base URL/);
    expect(() =>
      provider.configure({
        method: "api-key",
        values: { apiKey: "", baseUrl: "http://localhost:8080/v1" },
      })
    ).not.toThrow();
  });

  it("keeps the live endpoint when a new configuration is rejected", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OPENAI_BASE_URL", "");
    const fetchFn = vi.fn(async () => Response.json({ data: [{ id: "local-chat-model" }] }));
    const provider = new OpenAiLangChainModelProvider({
      baseUrl: "http://localhost:8080/v1",
      fetch: fetchFn,
    });

    expect(() => provider.configure({ method: "api-key", values: {} })).toThrow(/Base URL/);

    await expect(provider.listModels()).resolves.toMatchObject([{ id: "local-chat-model" }]);
  });

  it("excludes known non-chat model families", () => {
    expect(isChatModel("gpt-5")).toBe(true);
    expect(isChatModel("gpt-4o-search-preview")).toBe(true);
    expect(isChatModel("text-embedding-3-large")).toBe(false);
    expect(isChatModel("gpt-image-1")).toBe(false);
    expect(isChatModel("whisper-1")).toBe(false);
  });

  it("enriches discovered models from a provider-scoped models.dev catalog", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "alibaba/qwen-3-14b" }],
    }), { status: 200 }));
    const modelsDevFetch = vi.fn(async () => new Response(JSON.stringify({
      vercel: {
        models: {
          "alibaba/qwen-3-14b": {
            limit: { context: 40_960, output: 16_384 },
            tool_call: true,
            modalities: { input: ["text"] },
          },
        },
      },
    }), { status: 200 }));
    const provider = new OpenAiLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      fetch: fetchFn,
      modelsDevFetch,
    });

    await expect(provider.listModels()).resolves.toEqual([
      expect.objectContaining({
        id: "alibaba/qwen-3-14b",
        contextWindow: 40_960,
        maxOutputTokens: 16_384,
        supportsTools: true,
        supportsVision: false,
      }),
    ]);
    expect(modelsDevFetch).toHaveBeenCalledOnce();
  });

  it("replaces a cleared custom endpoint with the environment fallback", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "https://openai-fallback.example/v1");
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new OpenAiLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://openai-custom.example/v1",
      fetch: fetchFn,
    });

    provider.configure({
      method: "api-key",
      values: { apiKey: "test-key" },
    });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://openai-fallback.example/v1/models",
      expect.any(Object),
    );
  });
});

describe("OpenAI output token cap recovery", () => {
  it("uses an endpoint-reported max_total_tokens cap", () => {
    expect(retryOutputCap(
      new Error("max_tokens (8192) is greater than max_total_tokens: 4096"),
      8_192,
    )).toBe(4_096);
  });

  it("ignores unrelated and non-reducing errors", () => {
    expect(retryOutputCap(new Error("rate limit"), 8_192)).toBeUndefined();
    expect(retryOutputCap(new Error("max_tokens exceeds max_total_tokens=8192"), 4_096))
      .toBeUndefined();
  });
});

describe("OpenAI streamed finish reason", () => {
  it("keeps an output-limit stop on a streamed Chat Completions reply", async () => {
    const model = await createOpenAiChatModel({
      modelId: "test-model",
      apiKey: "test-key",
      maxTokens: 10,
      apiMode: "chat-completions",
      fetch: vi.fn(async () => completionsStreamCutOffAtLimit()),
    });

    const reply = await model.withConfig({}).invoke([new HumanMessage("go")], {
      callbacks: [new StreamingHandler()],
    });

    expect(reply.response_metadata).toMatchObject({
      finish_reason: "length",
      normalized_finish_reason: "length",
    });
  });
});

describe("OpenAI model construction", () => {
  it("passes advanced request JSON through to the request body", async () => {
    const provider = new OpenAiLangChainModelProvider({ models: [] });
    provider.configure({
      method: "api-key",
      values: { apiKey: "test-key", requestOverrides: '{"service_tier":"flex"}' },
    });

    expect(await provider.buildModel("gpt-4o")).toMatchObject({
      modelKwargs: { service_tier: "flex" },
    });
  });

  it("does not require catalog discovery to succeed", async () => {
    const provider = new OpenAiLangChainModelProvider({
      apiKey: "test-key",
      fetch: vi.fn(async () => new Response(null, { status: 503 })),
    });

    await expect(provider.buildModel("private-deployment")).resolves.toBeDefined();
  });

  it("sends a placeholder bearer token to a keyless endpoint", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const authorizations: (string | null)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return openAiError("stop");
    }));
    const provider = new OpenAiLangChainModelProvider({
      baseUrl: "http://localhost:8080/v1",
      apiMode: "chat-completions",
      models: [{
        id: "local-chat-model",
        provider: "openai",
        displayName: "Local Chat Model",
      }],
    });

    const model = await provider.buildModel("local-chat-model");
    await expect(consume(model.stream("hello"))).rejects.toThrow();

    expect(authorizations).toEqual(["Bearer none"]);
  });

  it("keeps catalog context windows model-specific", async () => {
    const provider = new OpenAiLangChainModelProvider({
      apiKey: "test-key",
      models: [
        {
          id: "custom-chat-model",
          provider: "openai",
          displayName: "Custom Chat Model",
          contextWindow: 40_960,
        },
        {
          id: "small-chat-model",
          provider: "openai",
          displayName: "Small Chat Model",
          contextWindow: 16_384,
        },
      ],
    });

    const [custom, small] = await Promise.all([
      provider.buildModel("custom-chat-model"),
      provider.buildModel("small-chat-model"),
    ]);

    expect(custom.profile.maxInputTokens).toBe(40_960);
    expect(small.profile.maxInputTokens).toBe(16_384);
  });

  it("normalizes compatible endpoint context errors for summarization recovery", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      openAiError(
        "request (43448 tokens) exceeds the available context size (32768 tokens)",
      ),
    ));
    const provider = new OpenAiLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://proxy.example/v1",
      apiMode: "chat-completions",
      models: [{
        id: "custom-chat-model",
        provider: "openai",
        displayName: "Custom Chat Model",
      }],
    });

    const model = await provider.buildModel("custom-chat-model");
    const failure = consume(model.stream("hello")).catch((error: unknown) => error);

    await expect(failure).resolves.toSatisfy((error: unknown) =>
      ContextOverflowError.isInstance(error),
    );
  });

  it("uses Responses for the configured API mode, including output-cap retries", async () => {
    const requests: Array<{
      url: string;
      authorization: string | null;
      hasTool: boolean;
    }> = [];
    let requestCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        hasTool: String(init?.body).includes("lookup"),
      });
      requestCount += 1;
      const message = requestCount <= 2
        ? "max_tokens (8192) is greater than max_total_tokens: 4096"
        : "stop";
      return openAiError(message);
    }));
    const provider = new OpenAiLangChainModelProvider({
      models: [{
        id: "custom-responses-model",
        provider: "openai",
        displayName: "Custom Responses Model",
      }],
    });
    provider.configure({
      method: "api-key",
      values: {
        apiKey: "test-key",
        baseUrl: "https://proxy.example/openai/v1",
        apiMode: "responses",
      },
    });

    const model = await provider.buildModel("custom-responses-model");
    await expect(consume(model.bindTools!([TEST_TOOL]).stream("hello"))).rejects.toThrow("max_tokens");

    expect(requests).toEqual([
      {
        url: "https://proxy.example/openai/v1/responses",
        authorization: "Bearer test-key",
        hasTool: true,
      },
      {
        url: "https://proxy.example/openai/v1/responses",
        authorization: "Bearer test-key",
        hasTool: true,
      },
    ]);
  });

  it("sends DeepAgents image tool results as native Responses input", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return openAiError(
        bodies.length === 1
          ? "max_tokens (8192) is greater than max_total_tokens: 4096"
          : "stop",
      );
    }));
    const model = await createOpenAiChatModel({
      modelId: "custom-responses-model",
      apiKey: "test-key",
      maxTokens: 8_192,
      apiMode: "responses",
      baseUrl: "https://proxy.example/openai/v1",
    });
    const toolMessage = new ToolMessage({
      tool_call_id: "call_read",
      content: [{
        type: "image",
        mimeType: "image/png",
        data: "aW1hZ2U=",
      }],
    });

    await expect(consume(model.stream([toolMessage]))).rejects.toThrow("stop");

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject({
        input: [{
          type: "function_call_output",
          call_id: "call_read",
          output: [{
            type: "input_image",
            detail: "auto",
            image_url: "data:image/png;base64,aW1hZ2U=",
          }],
        }],
      });
      expect(JSON.stringify(body)).not.toContain("\\\"data\\\":\\\"aW1hZ2U=\\\"");
    }
    expect(toolMessage.content).toEqual([{
      type: "image",
      mimeType: "image/png",
      data: "aW1hZ2U=",
    }]);
  });

  it("can force Chat Completions for models LangChain would route to Responses", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      urls.push(String(input));
      return openAiError("stop");
    }));
    const provider = new OpenAiLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://proxy.example/v1",
      apiMode: "chat-completions",
      models: [{
        id: "gpt-5.5-pro",
        provider: "openai",
        displayName: "GPT-5.5 Pro",
      }],
    });

    const model = await provider.buildModel("gpt-5.5-pro");
    await expect(consume(model.bindTools!([TEST_TOOL]).stream("hello"))).rejects.toThrow("stop");

    expect(urls).toEqual(["https://proxy.example/v1/chat/completions"]);
  });

  it("exposes all supported API modes in provider settings", () => {
    const provider = new OpenAiLangChainModelProvider();
    const apiMode = provider.authSchema[0]?.fields.find((field) => field.key === "apiMode");

    expect(apiMode).toMatchObject({
      type: "select",
      default: "auto",
      options: [
        { value: "auto" },
        { value: "responses" },
        { value: "chat-completions" },
      ],
    });
  });
});

describe("OpenAI attachment conversion", () => {
  it.each([
    ["responses", "responses-vision-model"],
    ["auto", "gpt-5.5-pro"],
  ])("projects base64 images into native Responses input blocks in %s mode", async (apiMode, modelId) => {
    let requestBody: Record<string, unknown> | undefined;
    const provider = new OpenAiLangChainModelProvider({
      fetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return openAiError("stop");
      }),
      models: [{
        id: modelId,
        provider: "openai",
        displayName: "Responses Vision Model",
      }],
    });
    provider.configure({
      method: "api-key",
      values: {
        apiKey: "test-key",
        baseUrl: "https://proxy.example/openai/v1",
        apiMode,
      },
    });
    const message = new HumanMessage({
      content: [
        { type: "text", text: "what is this?" },
        {
          type: "image",
          source_type: "base64",
          mime_type: "image/png",
          data: "QUJD",
        },
      ] as unknown as string,
    });

    const model = await provider.buildModel(modelId);
    await expect(consume(model.stream([message]))).rejects.toThrow("stop");

    expect(requestBody?.input).toEqual([{
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "what is this?" },
        {
          type: "input_image",
          image_url: "data:image/png;base64,QUJD",
          detail: "auto",
        },
      ],
    }]);
  });

  it("preserves the original filename and extension in both request formats", () => {
    const filename = "✍️ Blogs Blog ideas.md";
    const message = new HumanMessage({
      content: [{
        type: "file",
        source_type: "base64",
        mime_type: "text/markdown",
        data: "IyBoaQ==",
        metadata: { name: filename },
      }] as unknown as string,
    });

    expect(convertMessagesToCompletionsMessageParams({
      messages: [message],
      model: "gpt-4o",
    })).toEqual([{
      role: "user",
      content: [{
        type: "file",
        file: {
          file_data: "data:text/markdown;base64,IyBoaQ==",
          filename,
        },
      }],
    }]);
    expect(convertMessagesToResponsesInput({
      messages: [message],
      model: "gpt-5",
      zdrEnabled: false,
    })).toEqual([{
      type: "message",
      role: "user",
      content: [{
        type: "input_file",
        file_data: "data:text/markdown;base64,IyBoaQ==",
        filename,
      }],
    }]);
  });
});

function openAiError(message: string): Response {
  return new Response(JSON.stringify({
    error: { message, type: "invalid_request_error" },
  }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });
}

const TEST_TOOL = {
  type: "function" as const,
  function: {
    name: "lookup",
    description: "Look up a value",
    parameters: { type: "object", properties: {} },
  },
};

async function consume(stream: Promise<AsyncIterable<unknown>>): Promise<void> {
  for await (const _chunk of await stream) {
    // The test responses fail before producing a chunk.
  }
}

describe("OpenAI decision models", () => {
  it("lists the Decisions model only for api.openai.com", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "");
    const direct = new OpenAiLangChainModelProvider({ apiKey: "sk-test" });
    await expect(direct.decisions.listModels()).resolves.toEqual([
      { id: "gpt-6-luna", provider: "openai", displayName: "gpt-6-luna (OpenAI)" },
    ]);

    const gateway = new OpenAiLangChainModelProvider({ apiKey: "sk-test", baseUrl: "http://localhost:4000/v1" });
    await expect(gateway.decisions.listModels()).resolves.toEqual([]);
  });

  it("calls POST /decisions and maps the answers", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "");
    const fetchFn = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
      Response.json({
        id: "dec_1",
        object: "decision",
        model: "gpt-6-luna",
        answers: [{ name: "urgent", type: "predicate", probability: 0.9 }],
        usage: {
          input_tokens: 10,
          input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 10,
        },
      })
    );
    const provider = new OpenAiLangChainModelProvider({ apiKey: "sk-test", fetch: fetchFn });

    const model = await provider.decisions.buildModel("gpt-6-luna");
    const result = await model.decide({ state: "Down!", questions: { urgent: { type: "noul", instructions: "Urgent?" } } });

    expect(result).toEqual({ model: "gpt-6-luna", answers: { urgent: { type: "noul", noul: 0.9 } } });
    expect(String(fetchFn.mock.calls[0]![0])).toBe("https://api.openai.com/v1/decisions");
  });

  it("reports missing credentials instead of an empty listing, and lists for an explicit default URL", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    await expect(new OpenAiLangChainModelProvider().decisions.listModels())
      .rejects.toMatchObject({ name: "ModelCatalogError", code: "credentials" });

    const explicit = new OpenAiLangChainModelProvider({ apiKey: "sk-test", baseUrl: "https://api.openai.com/v1" });
    await expect(explicit.decisions.listModels()).resolves.toEqual([
      { id: "gpt-6-luna", provider: "openai", displayName: "gpt-6-luna (OpenAI)" },
    ]);
  });
});
