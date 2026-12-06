import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MorseLangChainModelProvider } from "./morse.js";

beforeEach(() => {
  vi.stubEnv("MORSE_API_KEY", "");
  vi.stubEnv("MORSE_BASE_URL", "");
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

describe("Morse model discovery", () => {
  it("lists chat models and reads limits from tiers, tools from supported_parameters and vision from input_modalities", async () => {
    const fetchFn = catalogFetch({
      "https://morse.example/v1/models": {
        object: "list",
        data: [
          {
            id: "z-ai/glm-5.3-flash-uncensored",
            type: "chat",
            label: "GLM 5.3 Flash Uncensored",
            input_modalities: ["text", "image"],
            supported_parameters: ["tools", "max_tokens"],
            tiers: [
              { tier: "private", context_tokens: 262_144, max_output_tokens: 65_536 },
              { tier: "private", context_tokens: 1_048_576, max_output_tokens: 131_072 },
            ],
          },
          {
            id: "z-ai/glm-5.3",
            type: "chat",
            supported_parameters: ["max_tokens"],
            tiers: [{ tier: "private", context_tokens: 1_048_576 }],
          },
          { id: "example/embedding-model", type: "embedding" },
          { id: "mistral/devstral-medium-latest" },
          { id: "" },
        ],
      },
    });
    const provider = new MorseLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://morse.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "z-ai/glm-5.3-flash-uncensored",
        provider: "morse",
        displayName: "z-ai/glm-5.3-flash-uncensored (Morse)",
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "z-ai/glm-5.3",
        provider: "morse",
        displayName: "z-ai/glm-5.3 (Morse)",
        contextWindow: 1_048_576,
        supportsTools: false,
      },
      {
        id: "mistral/devstral-medium-latest",
        provider: "morse",
        displayName: "mistral/devstral-medium-latest (Morse)",
      },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://morse.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new MorseLangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://inference.trymorse.ai/v1/models",
      expect.any(Object),
    );
  });
});
