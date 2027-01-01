import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoightLangChainModelProvider } from "./voight.js";

beforeEach(() => {
  vi.stubEnv("VOIGHT_API_KEY", "");
  vi.stubEnv("VOIGHT_BASE_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Voight model discovery", () => {
  it("lists models with their limits, tool support and image input", async () => {
    const fetchFn = vi.fn(async () => Response.json({
      data: [
        {
          id: "example/text-and-image",
          context_length: 131_072,
          max_output_tokens: 8_192,
          architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          supported_parameters: ["max_tokens", "tools", "tool_choice"],
        },
        {
          id: "example/text-only",
          context_length: 32_768,
          max_output_tokens: 8_192,
          architecture: { input_modalities: ["text"], output_modalities: ["text"] },
          supported_parameters: ["max_tokens"],
        },
        { id: "example/no-metadata" },
        { id: "" },
      ],
    }));
    const provider = new VoightLangChainModelProvider({
      apiKey: "test-key",
      baseUrl: "https://voight.example/v1/",
      fetch: fetchFn,
    });

    await expect(provider.listModels()).resolves.toEqual([
      {
        id: "example/text-and-image",
        provider: "voight",
        displayName: "example/text-and-image (Voight)",
        contextWindow: 131_072,
        maxOutputTokens: 8_192,
        supportsTools: true,
        supportsVision: true,
      },
      {
        id: "example/text-only",
        provider: "voight",
        displayName: "example/text-only (Voight)",
        contextWindow: 32_768,
        maxOutputTokens: 8_192,
        supportsTools: false,
        supportsVision: false,
      },
      {
        id: "example/no-metadata",
        provider: "voight",
        displayName: "example/no-metadata (Voight)",
      },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://voight.example/v1/models",
      expect.objectContaining({ headers: { authorization: "Bearer test-key" } }),
    );
  });

  it("uses the default endpoint and VOIGHT_API_KEY when nothing else is configured", async () => {
    vi.stubEnv("VOIGHT_API_KEY", "env-key");
    const fetchFn = vi.fn(async () => Response.json({ data: [] }));
    const provider = new VoightLangChainModelProvider({ fetch: fetchFn });

    await provider.listModels();

    expect(fetchFn).toHaveBeenCalledWith(
      "https://gateway.voight.xyz/v1/models",
      expect.objectContaining({ headers: { authorization: "Bearer env-key" } }),
    );
  });
});
