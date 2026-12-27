import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { HumanMessage } from "@langchain/core/messages";
import { OpenRouterLangChainModelProvider } from "./openrouter.js";

afterEach(() => {
  vi.unstubAllGlobals();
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

describe("OpenRouter model discovery", () => {
  it("maps the native catalog to model descriptors", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      data: [
        {
          id: "anthropic/claude-sonnet-4.5",
          name: "Anthropic: Claude Sonnet 4.5",
          context_length: 200_000,
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
          },
          top_provider: { max_completion_tokens: 64_000 },
          supported_parameters: ["max_tokens", "tools"],
        },
        {
          id: "openai/image-model",
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["image"],
          },
        },
      ],
    }), { status: 200 }));
    const provider = new OpenRouterLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://openrouter.example/api/v1/",
      siteUrl: "https://pizza.example",
      siteName: "Pizza Bot Test",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "anthropic/claude-sonnet-4.5",
        provider: "openrouter",
        displayName: "Anthropic: Claude Sonnet 4.5 (OpenRouter)",
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
        supportsTools: true,
        supportsVision: true,
      },
    ]);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://openrouter.example/api/v1/models",
      expect.objectContaining({
        headers: {
          authorization: "Bearer test-key",
          "http-referer": "https://pizza.example",
          "x-title": "Pizza Bot Test",
        },
      }),
    );
  });

  it("reports missing credentials without calling discovery", async () => {
    const fetchFn = vi.fn();
    const provider = new OpenRouterLangChainModelProvider({ apiKey: "", fetch: fetchFn });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "ModelCatalogError",
      code: "credentials",
      retryable: false,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("fills missing native metadata from the OpenRouter models.dev catalog", async () => {
    const provider = new OpenRouterLangChainModelProvider({
      apiKey: "test-key",
      fetch: vi.fn(async () => new Response(JSON.stringify({
        data: [{
          id: "anthropic/claude-sonnet-5",
          name: "Claude Sonnet 5",
        }],
      }), { status: 200 })),
      modelsDevFetch: vi.fn(async () => new Response(JSON.stringify({
        openrouter: {
          models: {
            "anthropic/claude-sonnet-5": {
              limit: { context: 1_000_000, output: 128_000 },
              tool_call: true,
              modalities: { input: ["text", "image"], output: ["text"] },
            },
          },
        },
      }), { status: 200 })),
    });

    await expect(provider.listModels()).resolves.toEqual([
      expect.objectContaining({
        id: "anthropic/claude-sonnet-5",
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        supportsTools: true,
        supportsVision: true,
      }),
    ]);
  });
});

describe("OpenRouter model construction", () => {
  it("builds the native LangChain model with the configured output cap", async () => {
    const provider = new OpenRouterLangChainModelProvider({
      apiKey: "test-key",
      maxTokens: 32_000,
      siteName: "Pizza Bot Test",
      models: [{
        id: "anthropic/claude-sonnet-4.5",
        provider: "openrouter",
        displayName: "Claude Sonnet 4.5 (OpenRouter)",
        contextWindow: 200_000,
        maxOutputTokens: 16_000,
      }],
    });

    const model = await provider.buildModel("anthropic/claude-sonnet-4.5");

    expect(model).toMatchObject({
      model: "anthropic/claude-sonnet-4.5",
      apiKey: "test-key",
      maxTokens: 16_000,
      siteName: "Pizza Bot Test",
    });
    expect(model._llmType()).toBe("openrouter");
    expect(model.profile.maxInputTokens).toBe(200_000);
  });

  it("classifies a missing API key as expired authentication", async () => {
    const provider = new OpenRouterLangChainModelProvider({ apiKey: "" });

    await expect(provider.buildModel("openai/gpt-4o")).rejects.toMatchObject({
      code: "AUTH_EXPIRED",
    });
  });
});

describe("OpenRouter streamed finish reason", () => {
  it("keeps an output-limit stop on a streamed reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => completionsStreamCutOffAtLimit()));
    const provider = new OpenRouterLangChainModelProvider({
      apiKey: "test-key",
      models: [{ id: "vendor/test-model", provider: "openrouter", displayName: "Test" }],
    });
    const model = await provider.buildModel("vendor/test-model");

    const reply = await model.invoke([new HumanMessage("go")], {
      callbacks: [new StreamingHandler()],
    });

    expect(reply.response_metadata).toMatchObject({
      finish_reason: "length",
      normalized_finish_reason: "length",
    });
  });
});

describe("OpenRouter attachment conversion", () => {
  it("preserves the original filename and extension in the request body", async () => {
    const fetchFn = vi.fn(async (
      _input: Parameters<typeof fetch>[0],
      _init?: Parameters<typeof fetch>[1],
    ) => new Response(JSON.stringify({
      id: "generation-1",
      model: "openai/gpt-4o",
      choices: [{
        index: 0,
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchFn);
    const provider = new OpenRouterLangChainModelProvider({
      apiKey: "test-key",
      models: [{
        id: "openai/gpt-4o",
        provider: "openrouter",
        displayName: "GPT-4o",
      }],
    });
    const model = await provider.buildModel("openai/gpt-4o");
    const filename = "✍️ Blogs Blog ideas.md";

    await model.invoke([new HumanMessage({
      content: [{
        type: "file",
        source_type: "base64",
        mime_type: "text/markdown",
        data: "IyBoaQ==",
        metadata: { name: filename },
      }] as unknown as string,
    })]);

    const init = fetchFn.mock.calls[0]?.[1];
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ content: unknown }>;
    };
    expect(body.messages).toEqual([{
      role: "user",
      content: [{
        type: "file",
        file: {
          file_data: "data:text/markdown;base64,IyBoaQ==",
          filename,
        },
      }],
    }]);
  });
});

describe("OpenRouter request overrides", () => {
  it("passes advanced request JSON through to the request body", async () => {
    const provider = new OpenRouterLangChainModelProvider({ models: [] });
    provider.configure({
      method: "api-key",
      values: { apiKey: "test-key", requestOverrides: '{"service_tier":"flex"}' },
    });

    expect(await provider.buildModel("openai/gpt-4o")).toMatchObject({
      modelKwargs: { service_tier: "flex" },
    });
  });

  it("rejects a reserved field when settings are saved", () => {
    const provider = new OpenRouterLangChainModelProvider({ models: [] });

    expect(() => provider.configure({
      method: "api-key",
      values: { apiKey: "test-key", requestOverrides: '{"messages":[]}' },
    })).toThrow('cannot set "messages"');
  });
});

describe("OpenRouter decision models", () => {
  const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/models?output_modalities=decisions")) {
      return Response.json({
        data: [
          { id: "typesafe/jev-1.14", name: "TypeSafe: Jev 1.14", context_length: 262_144, architecture: { output_modalities: ["decisions"] } },
        ],
      });
    }
    if (url.endsWith("/systemone")) {
      return Response.json({ model: "typesafe/jev-1.14", answers: { urgent: { type: "noul", noul: 0.2 } } });
    }
    return new Response(null, { status: 404 });
  });

  it("lists models by the decisions output modality", async () => {
    const provider = new OpenRouterLangChainModelProvider({ apiKey: "sk-or-test", fetch: fetchFn });
    await expect(provider.decisions.listModels()).resolves.toEqual([{
      id: "typesafe/jev-1.14",
      provider: "openrouter",
      displayName: "TypeSafe: Jev 1.14 (OpenRouter)",
      contextWindow: 262_144,
    }]);
  });

  it("answers through /systemone with the key and app attribution", async () => {
    const provider = new OpenRouterLangChainModelProvider({ apiKey: "sk-or-test", siteName: "Test App", fetch: fetchFn });
    const model = await provider.decisions.buildModel("typesafe/jev-1.14");

    const result = await model.decide({ state: "x", questions: { urgent: { type: "noul", instructions: "Urgent?" } } });

    expect(result.answers.urgent).toEqual({ type: "noul", noul: 0.2 });
    const [url, init] = fetchFn.mock.calls.at(-1)!;
    expect(String(url)).toBe("https://openrouter.ai/api/v1/systemone");
    const headers = new Headers(init!.headers);
    expect(headers.get("authorization")).toBe("Bearer sk-or-test");
    expect(headers.get("x-title")).toBe("Test App");
  });

  it("needs a key to list or build", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const provider = new OpenRouterLangChainModelProvider({ fetch: fetchFn });
    await expect(provider.decisions.listModels()).rejects.toMatchObject({ code: "credentials" });
    await expect(provider.decisions.buildModel("typesafe/jev-1.14")).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
  });
});
