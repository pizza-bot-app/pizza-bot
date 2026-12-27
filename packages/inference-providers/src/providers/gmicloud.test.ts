import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GmiCloudLangChainModelProvider } from "./gmicloud.js";

beforeEach(() => {
  vi.stubEnv("GMICLOUD_API_KEY", "");
  vi.stubEnv("GMICLOUD_BASE_URL", "");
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

describe("GMI Cloud model discovery", () => {
  it("lists the key's models and fills limits and capabilities from models.dev", async () => {
    const fetchFn = catalogFetch({
      "https://gmicloud.example/v1/models": {
        object: "list",
        data: [
          { id: "deepseek-ai/DeepSeek-R1", object: "model", owned_by: "public" },
          { id: "example/not-in-catalog", object: "model" },
        ],
      },
    });
    const modelsDevFetch = catalogFetch({
      "https://models.dev/api.json": {
        gmicloud: {
          models: {
            "deepseek-ai/DeepSeek-R1": {
              limit: { context: 128_000, output: 32_000 },
              tool_call: true,
              modalities: { input: ["text"] },
            },
          },
        },
      },
    });
    const provider = new GmiCloudLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://gmicloud.example/v1/",
      fetch: fetchFn,
      modelsDevFetch,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "deepseek-ai/DeepSeek-R1",
        provider: "gmicloud",
        displayName: "deepseek-ai/DeepSeek-R1 (GMI Cloud)",
        contextWindow: 128_000,
        maxOutputTokens: 32_000,
        supportsTools: true,
        supportsVision: false,
      },
      {
        id: "example/not-in-catalog",
        provider: "gmicloud",
        displayName: "example/not-in-catalog (GMI Cloud)",
      },
    ]);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://gmicloud.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("uses the default endpoint and GMICLOUD_API_KEY when nothing else is configured", async () => {
    vi.stubEnv("GMICLOUD_API_KEY", "env-key");
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new GmiCloudLangChainModelProvider({ fetch: fetchFn });

    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.gmi-serving.com/v1/models",
      expect.objectContaining({ headers: { authorization: "Bearer env-key" } }),
    );
  });
});
