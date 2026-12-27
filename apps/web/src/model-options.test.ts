import { describe, expect, it } from "vitest";
import type { ModelsInfo, ProviderView } from "@/api-client";
import {
  availableModels,
  configuredModels,
  groupModelsByProvider,
  providerLabel,
  reconcileSelectedModel,
  sectionModels,
} from "./model-options.js";

const models: ModelsInfo = {
  default: "anthropic:sonnet",
  automatic: "bedrock:sonnet",
  models: [
    { id: "bedrock:sonnet", displayName: "Sonnet (Bedrock)", provider: "bedrock" },
    { id: "anthropic:sonnet", displayName: "Sonnet (Anthropic)", provider: "anthropic" },
    { id: "openai:gpt", displayName: "GPT (OpenAI)", provider: "openai" },
  ],
};

const provider = (
  id: string,
  options: {
    configurable?: boolean;
    configured?: boolean;
    availableWithoutConfig?: boolean;
  } = {},
): ProviderView => ({
  id,
  label: id,
  configurable: options.configurable ?? true,
  availableWithoutConfig:
    options.availableWithoutConfig ?? options.configurable === false,
  ...(options.configured
    ? { config: { method: "credentials", values: {} } }
    : {}),
});

describe("configuredModels", () => {
  it("includes only configurable providers saved in Settings", () => {
    const result = configuredModels(models, [
      provider("bedrock"),
      provider("anthropic", { configured: true }),
      provider("openai"),
    ]);

    expect(result.models.map((model) => model.id)).toEqual(["anthropic:sonnet"]);
    expect(result.default).toBe("anthropic:sonnet");
    expect(result.automatic).toBe("bedrock:sonnet");
  });

  it("includes providers that require no Settings configuration", () => {
    const result = configuredModels(models, [
      provider("bedrock", { availableWithoutConfig: true }),
      provider("anthropic"),
      provider("openai"),
    ]);

    expect(result.models.map((model) => model.id)).toEqual(["bedrock:sonnet"]);
  });

  it("replaces an unavailable catalog default with the first configured model", () => {
    const result = configuredModels(models, [
      provider("bedrock", { availableWithoutConfig: true }),
      provider("anthropic"),
      provider("openai", { configured: true }),
    ]);

    expect(result.default).toBe("bedrock:sonnet");
  });
});

describe("availableModels", () => {
  it("preserves configured models until provider status is known", () => {
    expect(availableModels(models, undefined)).toBe(models);
  });

  it("removes models from unavailable providers and replaces their default", () => {
    const result = availableModels(models, [
      { name: "bedrock", label: "Amazon Bedrock", status: "connected", modelCount: 1 },
      { name: "anthropic", label: "Anthropic", status: "unavailable", modelCount: 0 },
      { name: "openai", label: "OpenAI", status: "connected", modelCount: 1 },
    ]);

    expect(result.models.map((model) => model.id)).toEqual(["bedrock:sonnet", "openai:gpt"]);
    expect(result.default).toBe("bedrock:sonnet");
  });

  it("returns no selectable models when every provider is unavailable", () => {
    const result = availableModels(models, [
      { name: "bedrock", label: "Amazon Bedrock", status: "unavailable", modelCount: 0 },
      { name: "anthropic", label: "Anthropic", status: "unavailable", modelCount: 0 },
      { name: "openai", label: "OpenAI", status: "unavailable", modelCount: 0 },
    ]);

    expect(result).toEqual({ models: [], default: "", automatic: "bedrock:sonnet" });
  });
});

describe("model provider presentation", () => {
  it("groups models by provider while preserving catalog order", () => {
    const result = groupModelsByProvider(models.models);

    expect(result.map((group) => group.provider)).toEqual(["bedrock", "anthropic", "openai"]);
    expect(result[0]?.models.map(({ model, index }) => [model.id, index]))
      .toEqual([["bedrock:sonnet", 0]]);
  });

  it("lists favorites first, once, with indexes in render order", () => {
    const sections = sectionModels(models.models, ["openai:gpt", "gone:model"], { bedrock: "Amazon Bedrock" });

    expect(sections.map((s) => [s.label, s.models.map(({ model, index }) => [model.id, index])])).toEqual([
      ["Favorites", [["openai:gpt", 0]]],
      ["Amazon Bedrock", [["bedrock:sonnet", 1]]],
      ["Anthropic", [["anthropic:sonnet", 2]]],
    ]);
    expect(sectionModels(models.models, []).map((s) => s.key)).not.toContain("favorites");
  });

  it("prefers the server's label and title-cases an unlabeled id", () => {
    expect(providerLabel("bedrock", { bedrock: "Amazon Bedrock" })).toBe("Amazon Bedrock");
    expect(providerLabel("google-vertex_ai", { bedrock: "Amazon Bedrock" })).toBe("Google Vertex Ai");
    expect(providerLabel("requesty")).toBe("Requesty");
  });
});

describe("reconcileSelectedModel", () => {
  it("keeps a selected configured model", () => {
    expect(reconcileSelectedModel("openai:gpt", models)).toBe("openai:gpt");
  });

  it("falls back when a selected provider is removed", () => {
    const available = configuredModels(models, [
      provider("bedrock", { availableWithoutConfig: true }),
      provider("anthropic"),
      provider("openai"),
    ]);

    expect(reconcileSelectedModel("anthropic:sonnet", available)).toBe("bedrock:sonnet");
  });

  it("clears the selection when no providers are available", () => {
    expect(reconcileSelectedModel("anthropic:sonnet", { models: [], default: "", automatic: null })).toBe("");
  });
});
