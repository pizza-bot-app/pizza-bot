import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HopscotchLangChainModelProvider } from "./hopscotch.js";

beforeEach(() => {
  vi.stubEnv("HOPSCOTCH_API_KEY", "");
  vi.stubEnv("HOPSCOTCH_BASE_URL", "");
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

describe("Hopscotch model discovery", () => {
  it("lists chat models and reads limits and known capabilities from the uniblock object", async () => {
    const fetchFn = catalogFetch({
      "https://hopscotch.example/v1/models": {
        object: "list",
        data: [
          {
            id: "z-ai/glm-5.3",
            object: "model",
            owned_by: "Zhipu AI",
            uniblock: {
              context_window_tokens: 1_000_000,
              max_output_tokens: 128_000,
              endpoint_families: ["chat_completions"],
              capabilities: { streaming: "unknown", tools: "unknown", vision: "no" },
            },
          },
          {
            id: "anthropic/claude-sonnet-5-5",
            object: "model",
            uniblock: {
              context_window_tokens: 1_000_000,
              endpoint_families: ["chat_completions", "messages"],
              capabilities: { tools: "yes", vision: "yes" },
            },
          },
          {
            id: "openai/text-embedding-3-small",
            object: "model",
            uniblock: { endpoint_families: ["embeddings"], capabilities: {} },
          },
          {
            id: "google-aistudio/imagen-5",
            object: "model",
            uniblock: { endpoint_families: ["image_generations"] },
          },
          { id: "example/no-details", object: "model" },
          { id: "" },
        ],
      },
    });
    const provider = new HopscotchLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://hopscotch.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "z-ai/glm-5.3",
        provider: "hopscotch",
        displayName: "z-ai/glm-5.3 (Hopscotch)",
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        supportsVision: false,
      },
      {
        id: "anthropic/claude-sonnet-5-5",
        provider: "hopscotch",
        displayName: "anthropic/claude-sonnet-5-5 (Hopscotch)",
        contextWindow: 1_000_000,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "example/no-details",
        provider: "hopscotch",
        displayName: "example/no-details (Hopscotch)",
      },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://hopscotch.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new HopscotchLangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.hopscotchlabs.ai/v1/models",
      expect.any(Object),
    );
  });
});
