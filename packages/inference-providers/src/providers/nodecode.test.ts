import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodecodeLangChainModelProvider } from "./nodecode.js";

beforeEach(() => {
  vi.stubEnv("NODECODE_API_KEY", "");
  vi.stubEnv("NODECODE_BASE_URL", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const listing = {
  object: "list",
  data: [
    {
      id: "nodecode-cyber-v1",
      object: "model",
      name: "Cyber v1 (security model)",
      kind: "chat",
      context_length: 1_048_576,
      max_output_tokens: 131_072,
    },
    { id: "nodecode-decide-v1", object: "model", kind: "chat", context_length: 32_768, max_output_tokens: 8_192 },
    { id: "nodecode-image-v1", object: "model", kind: "image", context_length: null, max_output_tokens: null },
    { id: "" },
  ],
};

const modelsDev = {
  nodecode: {
    models: {
      "nodecode-cyber-v1": {
        tool_call: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1_048_576, output: 131_072 },
      },
    },
  },
};

describe("Nodecode model discovery", () => {
  it("lists the chat model with its limits and capabilities, without the image model and the classifier", async () => {
    const fetchFn = vi.fn(async () => Response.json(listing));
    const provider = new NodecodeLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://nodecode.example/v1/",
      fetch: fetchFn,
      modelsDevFetch: vi.fn(async () => Response.json(modelsDev)),
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "nodecode-cyber-v1",
        provider: "nodecode",
        displayName: "nodecode-cyber-v1 (Nodecode)",
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        supportsTools: true,
        supportsVision: true,
      },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://nodecode.example/v1/models",
      expect.objectContaining({ headers: { authorization: "Bearer test-key" } }),
    );
  });

  it("uses the default endpoint when no override is configured", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new NodecodeLangChainModelProvider({ apiKey: "test-key", fetch: fetchFn });

    provider.configure({ method: "api-key", values: { apiKey: "test-key" } });
    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith("https://api.nodecode.ai/v1/models", expect.any(Object));
  });
});
