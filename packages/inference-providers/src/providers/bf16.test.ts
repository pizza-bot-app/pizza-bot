import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bf16LangChainModelProvider } from "./bf16.js";

beforeEach(() => {
  vi.stubEnv("BF16_API_KEY", "");
  vi.stubEnv("BF16_BASE_URL", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function catalogFetch(catalogs: Record<string, unknown>) {
  return vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const body = catalogs[String(input)];
    return body === undefined
      ? new Response("not found", { status: 404 })
      : new Response(JSON.stringify(body), { status: 200 });
  });
}

describe("bf16.ai model discovery", () => {
  it("lists active chat models and smart routers, reads nested fallbacks, and drops inactive or non-text entries", async () => {
    const fetchFn = catalogFetch({
      "https://bf16.example/v1/models": {
        object: "list",
        data: [
          {
            id: "bf16/auto:coding",
            object: "model",
            owned_by: "bf16",
            context_length: 1_048_576,
            max_output_tokens: 131_072,
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
            supports_tools: true,
            supports_vision: true,
            bf16: { family: "router", modification_method: "smart_router" },
          },
          {
            id: "zai-org/glm-5.3-uncensored",
            object: "model",
            owned_by: "glm",
            context_length: 1_048_576,
            max_output_tokens: 131_072,
            input_modalities: ["text"],
            output_modalities: ["text"],
            supports_tools: true,
            supports_vision: false,
            bf16: { status: "active", supports_vision: true },
          },
          {
            id: "deepseek/deepseek-v4.1-flash-uncensored",
            object: "model",
            owned_by: "deepseek",
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
            supported_parameters: ["tools", "max_tokens"],
            bf16: {
              status: "active",
              context_window: 1_048_576,
              max_output_tokens: 131_072,
            },
          },
          {
            id: "example/retired-model",
            object: "model",
            output_modalities: ["text"],
            bf16: { status: "retired" },
          },
          {
            id: "example/image-only",
            object: "model",
            output_modalities: ["image"],
            bf16: { status: "active" },
          },
          { id: "example/no-details", object: "model" },
          { id: "" },
        ],
      },
    });
    const provider = new Bf16LangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://bf16.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "bf16/auto:coding",
        provider: "bf16",
        displayName: "bf16/auto:coding (bf16.ai)",
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "zai-org/glm-5.3-uncensored",
        provider: "bf16",
        displayName: "zai-org/glm-5.3-uncensored (bf16.ai)",
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        supportsTools: true,
        supportsVision: false,
      },
      {
        id: "deepseek/deepseek-v4.1-flash-uncensored",
        provider: "bf16",
        displayName: "deepseek/deepseek-v4.1-flash-uncensored (bf16.ai)",
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "example/no-details",
        provider: "bf16",
        displayName: "example/no-details (bf16.ai)",
      },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://bf16.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("needs its own key and never uses OPENAI_API_KEY", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new Bf16LangChainModelProvider({ fetch: fetchFn });

    await expect(provider.listModels()).rejects.toMatchObject({ code: "credentials" });
    await expect(provider.buildModel("bf16/auto")).rejects.toThrow("set BF16_API_KEY");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new Bf16LangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.bf16.ai/v1/models",
      expect.any(Object),
    );
  });
});
