import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LlamaAppLangChainModelProvider, LlamaCppLangChainModelProvider } from "./llamacpp.js";

beforeEach(() => {
  for (const prefix of ["LLAMACPP", "LLAMA_APP"]) {
    vi.stubEnv(`${prefix}_BASE_URL`, "");
    vi.stubEnv(`${prefix}_API_KEY`, "");
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const MODELS = {
  data: [
    {
      id: "qwen3.5-4b",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      meta: { n_ctx: 65_536, n_ctx_train: 262_144 },
    },
    {
      id: "lev",
      architecture: { input_modalities: ["text"], output_modalities: ["decisions"] },
      meta: { n_ctx: 262_144 },
    },
  ],
};

function server(baseUrl: string) {
  return vi.fn(async (input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
    const url = String(input);
    if (url === `${baseUrl}/models`) return Response.json(MODELS);
    if (url === `${baseUrl}/systemone`) {
      return Response.json({ model: "lev", answers: { urgent: { type: "noul", noul: 0.9 } } });
    }
    return new Response("not found", { status: 404 });
  });
}

describe("llama.cpp provider", () => {
  it("keeps decision models out of the chat listing", async () => {
    const provider = new LlamaCppLangChainModelProvider({ fetch: server("http://localhost:8080/v1") });
    provider.configure({ method: "api-key", values: {} });

    await expect(provider.listModels()).resolves.toEqual([{
      id: "qwen3.5-4b",
      provider: "llamacpp",
      displayName: "qwen3.5-4b (llama.cpp)",
      contextWindow: 65_536,
      supportsVision: true,
    }]);
    await expect(provider.decisions!.listModels()).resolves.toEqual([
      { id: "lev", provider: "llamacpp", displayName: "lev (llama.cpp)" },
    ]);
  });

  it("answers decisions from /systemone under the configured base URL", async () => {
    const fetchFn = server("http://gpu-box:8081/v1");
    const provider = new LlamaCppLangChainModelProvider({ fetch: fetchFn });
    provider.configure({ method: "api-key", values: { baseUrl: "http://gpu-box:8081/v1/" } });

    const model = await provider.decisions!.buildModel("lev");
    const result = await model.decide({
      state: "Production is down",
      questions: { urgent: { type: "noul", instructions: "Urgent?" } },
    });

    expect(result.answers.urgent).toEqual({ type: "noul", noul: 0.9 });
    expect(String(fetchFn.mock.calls.at(-1)![0])).toBe("http://gpu-box:8081/v1/systemone");
  });

  it("does not probe the default port until it is set up", async () => {
    const fetchFn = server("http://localhost:8080/v1");
    const provider = new LlamaCppLangChainModelProvider({ fetch: fetchFn });

    await expect(provider.decisions!.listModels()).rejects.toMatchObject({ name: "ModelCatalogError", code: "credentials" });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("llama.app provider", () => {
  it("is llama-server on llama.app's default port", async () => {
    const provider = new LlamaAppLangChainModelProvider({ fetch: server("http://127.0.0.1:9931/v1") });
    provider.configure({ method: "api-key", values: {} });

    expect(provider.label).toBe("llama.app");
    await expect(provider.decisions!.listModels()).resolves.toEqual([
      { id: "lev", provider: "llama-app", displayName: "lev (llama.app)" },
    ]);
  });
});
