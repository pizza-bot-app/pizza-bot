import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiApiNetworkLangChainModelProvider } from "./wagent-aiapi-network.js";

beforeEach(() => {
  vi.stubEnv("AIAPI_NETWORK_API_KEY", "");
  vi.stubEnv("AIAPI_NETWORK_BASE_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("AI API model discovery", () => {
  it("lists text models with their limits, tool support and image input", async () => {
    const fetchFn = vi.fn(async () => Response.json({
      object: "list",
      data: [
        {
          id: "aiapi/example",
          object: "model",
          type: "text",
          context_length: 200_000,
          max_output_tokens: 32_000,
          runs_now: "example-text-vision",
        },
        {
          id: "example-text-vision",
          object: "model",
          type: "text",
          context_length: 1_000_000,
          max_output_tokens: 128_000,
          features: ["tools", "reasoning", "vision", "json_mode"],
        },
        { id: "example-text-only", object: "model", type: "text", context_length: 128_000, features: [] },
        { id: "example-image", object: "model", type: "image" },
        { id: "example-video", object: "model", type: "video" },
        { id: "example-audio", object: "model", type: "audio" },
        { id: "example-embedding", object: "model", type: "embeddings", context_length: 8_192 },
        { id: "", type: "text" },
      ],
    }));
    const provider = new AiApiNetworkLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://aiapi.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "aiapi/example",
        provider: "wagent-aiapi-network",
        displayName: "aiapi/example (aiapi.network)",
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
      {
        id: "example-text-vision",
        provider: "wagent-aiapi-network",
        displayName: "example-text-vision (aiapi.network)",
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "example-text-only",
        provider: "wagent-aiapi-network",
        displayName: "example-text-only (aiapi.network)",
        contextWindow: 128_000,
        supportsTools: false,
        supportsVision: false,
      },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://aiapi.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("uses the default endpoint and AIAPI_NETWORK_API_KEY when nothing else is configured", async () => {
    vi.stubEnv("AIAPI_NETWORK_API_KEY", "env-key");
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new AiApiNetworkLangChainModelProvider({ fetch: fetchFn });

    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.aiapi.network/v1/models",
      expect.objectContaining({ headers: { authorization: "Bearer env-key" } }),
    );
  });
});
