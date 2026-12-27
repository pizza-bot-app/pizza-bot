import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HaryAiLangChainModelProvider } from "./haryai.js";

beforeEach(() => {
  vi.stubEnv("HARYAI_API_KEY", "");
  vi.stubEnv("HARYAI_BASE_URL", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("HaryAI model discovery", () => {
  it("lists chat models with their context window and image input", async () => {
    const fetchFn = vi.fn(async () => Response.json({
      object: "list",
      data: [
        {
          id: "deepseek-flash",
          object: "model",
          model_type: "text",
          contextTokens: 1_048_576,
          readsImages: true,
          supported_endpoint_types: ["openai", "openai-response", "anthropic"],
        },
        {
          id: "deepseek-v4-pro",
          object: "model",
          model_type: "text",
          contextTokens: 1_048_576,
          readsImages: false,
          supported_endpoint_types: ["openai", "openai-response", "anthropic"],
        },
        { id: "deepseek-v4-flash", object: "model", supported_endpoint_types: ["openai", "openai-response", "anthropic"] },
        {
          id: "gemini-nano-banana-3",
          object: "model",
          model_type: "image",
          supported_endpoint_types: ["image-generation", "gemini", "openai"],
        },
        { id: "kling-4.5-preview", object: "model", model_type: "video", supported_endpoint_types: ["openai-video"] },
        { id: "" },
      ],
    }));
    const provider = new HaryAiLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://haryai.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "deepseek-flash",
        provider: "haryai",
        displayName: "deepseek-flash (HaryAI)",
        contextWindow: 1_048_576,
        supportsVision: true,
      },
      {
        id: "deepseek-v4-pro",
        provider: "haryai",
        displayName: "deepseek-v4-pro (HaryAI)",
        contextWindow: 1_048_576,
        supportsVision: false,
      },
      { id: "deepseek-v4-flash", provider: "haryai", displayName: "deepseek-v4-flash (HaryAI)" },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://haryai.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new HaryAiLangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.haryai.com/v1/models",
      expect.any(Object),
    );
  });
});
