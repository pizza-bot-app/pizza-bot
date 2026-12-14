import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AtlaraLangChainModelProvider } from "./atlara.js";

beforeEach(() => {
  vi.stubEnv("ATLARA_API_KEY", "");
  vi.stubEnv("ATLARA_BASE_URL", "");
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

const MODELS = {
  object: "list",
  data: [
    { id: "DeepSeek-V4.1-Flash", object: "model", owned_by: "atlara", type: "model" },
    { id: "GLM-5.3", object: "model", owned_by: "atlara", type: "model" },
    { id: "black-forest-labs/flux.2-klein-4b", object: "model", owned_by: "atlara", type: "model" },
    { id: "gemini-embedding-2", object: "model", owned_by: "atlara", type: "model" },
    { id: "new-model", object: "model", owned_by: "atlara", type: "model" },
    { id: "" },
  ],
};

describe("Atlara model discovery", () => {
  it("lists the key's chat models with limits and capabilities from the model catalogue", async () => {
    const fetchFn = catalogFetch({
      "https://atlara.example/v1/models": MODELS,
      "https://atlara.example/v1/model-catalogue": {
        object: "list",
        data: [
          {
            model_id: "DeepSeek-V4.1-Flash",
            type: "open",
            capabilities: ["chat", "vision", "tool_use", "code", "reasoning", "json_mode"],
            context_window: 1_000_000,
          },
          {
            model_id: "GLM-5.3",
            type: "open",
            capabilities: ["chat", "tool_use", "reasoning", "code", "json_mode"],
            context_window: 1_000_000,
          },
          { model_id: "black-forest-labs/flux.2-klein-4b", type: "image", capabilities: ["image_generation"] },
          { model_id: "gemini-embedding-2", type: "prop", capabilities: ["vision", "embedding"] },
          { model_id: "not-served-to-this-key", type: "open", capabilities: ["chat"] },
        ],
      },
    });
    const provider = new AtlaraLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://atlara.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "DeepSeek-V4.1-Flash",
        provider: "atlara",
        displayName: "DeepSeek-V4.1-Flash (Atlara)",
        contextWindow: 1_000_000,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "GLM-5.3",
        provider: "atlara",
        displayName: "GLM-5.3 (Atlara)",
        contextWindow: 1_000_000,
        supportsTools: true,
        supportsVision: false,
      },
      { id: "new-model", provider: "atlara", displayName: "new-model (Atlara)" },
    ]);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://atlara.example/v1/models",
      expect.objectContaining({ headers: { authorization: "Bearer test-key" } }),
    );
  });

  it("still lists every model when the catalogue cannot be read", async () => {
    const fetchFn = catalogFetch({ "https://atlara.example/v1/models": MODELS });
    const provider = new AtlaraLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://atlara.example/v1",
      fetch: fetchFn,
    });

    const models = await provider.listModels();
    expect(models.map((model) => model.id)).toEqual([
      "DeepSeek-V4.1-Flash",
      "GLM-5.3",
      "black-forest-labs/flux.2-klein-4b",
      "gemini-embedding-2",
      "new-model",
    ]);
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new AtlaraLangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith("https://api.atlara.ai/v1/models", expect.any(Object));
  });
});
