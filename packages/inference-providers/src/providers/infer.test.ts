import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InferLangChainModelProvider } from "./infer.js";

beforeEach(() => {
  vi.stubEnv("INFER_API_KEY", "");
  vi.stubEnv("INFER_BASE_URL", "");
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

const modelsDevCatalog = {
  infer: {
    models: {
      "infer/claude-sonnet-5-5:low-cost": {
        limit: { context: 1_000_000, output: 128_000 },
        tool_call: true,
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
        modalities: { input: ["text"], output: ["text"] },
      },
    },
  },
};

describe("Infer model discovery", () => {
  it("lists chat models, leaves out generation models and fills limits from models.dev", async () => {
    const fetchFn = catalogFetch({
      "https://infer.example/v1/models": {
        object: "list",
        data: [
          {
            id: "infer/claude-sonnet-5-5:low-cost",
            object: "model",
            owned_by: "infer",
            relay: { kind: "exact", tier: "low-cost" },
          },
          {
            id: "infer/gpt-6.2-sol:low-cost",
            object: "model",
            owned_by: "infer",
            relay: { kind: "exact", tier: "low-cost" },
          },
          {
            id: "infer/MiniMax-H3:stable",
            object: "model",
            owned_by: "infer",
            relay: { kind: "video_generation", tier: "stable" },
          },
          { id: "" },
        ],
      },
    });
    const provider = new InferLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://infer.example/v1/",
      fetch: fetchFn,
      modelsDevFetch: vi.fn(async () => Response.json(modelsDevCatalog)),
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "infer/claude-sonnet-5-5:low-cost",
        provider: "infer",
        displayName: "infer/claude-sonnet-5-5:low-cost (Infer)",
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        supportsTools: true,
        supportsVision: false,
        reasoningControls: ["effort"],
      },
      {
        id: "infer/gpt-6.2-sol:low-cost",
        provider: "infer",
        displayName: "infer/gpt-6.2-sol:low-cost (Infer)",
      },
    ]);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://infer.example/v1/models",
      expect.objectContaining({
        headers: { authorization: "Bearer test-key" },
      }),
    );
  });

  it("needs its own key and never uses OPENAI_API_KEY", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new InferLangChainModelProvider({ fetch: fetchFn });

    await expect(provider.listModels()).rejects.toMatchObject({ code: "credentials" });
    await expect(provider.buildModel("infer/claude-sonnet-5-5:low-cost")).rejects.toThrow(
      "set INFER_API_KEY",
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new InferLangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://infer.flow7.org/v1/models",
      expect.any(Object),
    );
  });
});
