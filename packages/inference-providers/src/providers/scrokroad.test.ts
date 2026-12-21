import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScrokroadLangChainModelProvider } from "./scrokroad.js";

beforeEach(() => {
  vi.stubEnv("SCROKROAD_API_KEY", "");
  vi.stubEnv("SCROKROAD_BASE_URL", "");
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

describe("Scrokroad model discovery", () => {
  it("reads limits, tool support and image input and skips models that are not available", async () => {
    const fetchFn = catalogFetch({
      "https://scrokroad.example/v1/models": {
        object: "list",
        data: [
          {
            id: "deepseek-v4.1-flash",
            object: "model",
            type: "model",
            display_name: "DeepSeek V4.1 Flash",
            context_length: 1_048_576,
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
            scrokroad: {
              context_window: 1_048_576,
              max_output_tokens: 262_144,
              supports_tools: true,
              status: "available",
            },
          },
          {
            id: "glm-5.3-uncensored",
            object: "model",
            architecture: { input_modalities: ["text"], output_modalities: ["text"] },
            scrokroad: { context_window: 1_048_576, max_output_tokens: 131_072, supports_tools: true },
          },
          { id: "example/coming-soon", object: "model", scrokroad: { status: "coming_soon" } },
          { id: "example/top-level", object: "model", context_length: 65_536, supports_tools: false },
          { id: "" },
        ],
      },
    });
    const provider = new ScrokroadLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://scrokroad.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "deepseek-v4.1-flash",
        provider: "scrokroad",
        displayName: "deepseek-v4.1-flash (Scrokroad)",
        contextWindow: 1_048_576,
        maxOutputTokens: 262_144,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "glm-5.3-uncensored",
        provider: "scrokroad",
        displayName: "glm-5.3-uncensored (Scrokroad)",
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        supportsTools: true,
        supportsVision: false,
      },
      {
        id: "example/top-level",
        provider: "scrokroad",
        displayName: "example/top-level (Scrokroad)",
        contextWindow: 65_536,
        supportsTools: false,
      },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://scrokroad.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new ScrokroadLangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.scrokroad.com/v1/models",
      expect.any(Object),
    );
  });
});
