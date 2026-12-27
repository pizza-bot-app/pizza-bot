import { afterEach, describe, expect, it, vi } from "vitest";
import { OllamaLangChainModelProvider } from "./ollama.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Ollama model discovery", () => {
  it("reports an unavailable daemon as a retryable network failure", async () => {
    const cause = new TypeError("fetch failed");
    const provider = new OllamaLangChainModelProvider({
      fetch: vi.fn().mockRejectedValue(cause),
    });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "ModelCatalogError",
      code: "network",
      retryable: true,
      cause,
    });
  });

  it("reports daemon HTTP failures with endpoint retry semantics", async () => {
    const provider = new OllamaLangChainModelProvider({
      fetch: vi.fn().mockResolvedValue(new Response(null, { status: 503 })),
    });

    await expect(provider.listModels()).rejects.toMatchObject({
      name: "ModelCatalogError",
      code: "endpoint",
      retryable: true,
    });
  });

  it("reports the effective context limit used by the built model", async () => {
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).endsWith("/api/tags")) {
        return Response.json({ models: [{ name: "small:latest" }] });
      }
      return Response.json({
        capabilities: ["completion", "tools"],
        model_info: { "small.context_length": 8_192 },
      });
    });
    const provider = new OllamaLangChainModelProvider({
      contextLength: 32_768,
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([{
      id: "small:latest",
      provider: "ollama",
      displayName: "small:latest (Ollama)",
      contextWindow: 8_192,
      supportsTools: true,
      supportsVision: false,
    }]);

    const model = await provider.buildModel("small:latest");
    expect(model.profile.maxInputTokens).toBe(8_192);
  });

  it("replaces a cleared custom host with the environment fallback", async () => {
    vi.stubEnv("OLLAMA_HOST", "http://ollama-fallback.example");
    const fetchFn = vi.fn(async () => Response.json({ models: [] }));
    const provider = new OllamaLangChainModelProvider({
      host: "http://ollama-custom.example",
      fetch: fetchFn,
    });

    provider.configure({ method: "local", values: {} });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "http://ollama-fallback.example/api/tags",
      expect.any(Object),
    );
  });
});

describe("Ollama decision models", () => {
  const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen:4b" }, { name: "tev1:0.8b" }] });
    if (url.endsWith("/api/show")) {
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      return Response.json({ capabilities: model === "tev1:0.8b" ? ["decision"] : ["completion", "tools"] });
    }
    if (url.endsWith("/v1/systemone")) {
      return Response.json({ model: "tev1:0.8b", answers: { urgent: { type: "noul", noul: 0.6 } } });
    }
    return new Response(null, { status: 404 });
  });

  it("lists models with the decision capability apart from chat models", async () => {
    const provider = new OllamaLangChainModelProvider({ fetch: fetchFn });

    expect((await provider.listModels()).map((m) => m.id)).toEqual(["qwen:4b"]);
    await expect(provider.decisions.listModels()).resolves.toEqual([
      { id: "tev1:0.8b", provider: "ollama", displayName: "tev1:0.8b (Ollama)" },
    ]);
  });

  it("answers through the daemon's /v1/systemone endpoint", async () => {
    const provider = new OllamaLangChainModelProvider({ host: "http://127.0.0.1:11434/", fetch: fetchFn });

    const model = await provider.decisions.buildModel("tev1:0.8b");
    const result = await model.decide({ state: "Down!", questions: { urgent: { type: "noul", instructions: "Urgent?" } } });

    expect(result.answers.urgent).toEqual({ type: "noul", noul: 0.6 });
    expect(String(fetchFn.mock.calls.at(-1)![0])).toBe("http://127.0.0.1:11434/v1/systemone");
  });
});
