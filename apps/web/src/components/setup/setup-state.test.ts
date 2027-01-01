import { describe, expect, it } from "vitest";
import type { ModelsInfo, ProviderView, StatusInfo } from "@/api-client";
import { composerSetup, recommendedModel, setupProviders, shouldOpenSetup } from "./setup-state.js";

const provider = (id: string, configured = false) =>
  ({
    id,
    label: id,
    configurable: true,
    availableWithoutConfig: false,
    ...(configured ? { config: { method: "api-key", values: {} } } : {}),
  }) as unknown as ProviderView;
const inference = (setupRequired: boolean, modelChosen: boolean) =>
  ({ available: !setupRequired, setupRequired, modelChosen }) as StatusInfo["inference"];
const catalog = (...ids: string[]): ModelsInfo => ({
  default: "",
  automatic: null,
  models: ids.map((id) => ({ id, displayName: id, provider: id.split(":")[0]! })),
});

describe("shouldOpenSetup", () => {
  const fresh = {
    inference: inference(true, false),
    providers: [provider("openai")],
    threadCount: 0,
    skipped: false,
  };

  it("opens on an unused install, with or without a model already found", () => {
    expect(shouldOpenSetup(fresh)).toBe(true);
    expect(shouldOpenSetup({ ...fresh, inference: inference(false, false) })).toBe(true);
  });

  it.each([
    ["skipped", { skipped: true }],
    ["conversations exist", { threadCount: 3 }],
    ["conversations are still loading", { threadCount: undefined }],
    ["status is unknown", { inference: undefined }],
    ["a model was chosen", { inference: inference(false, true) }],
    ["a provider is configured", { providers: [provider("openai", true)] }],
    ["the server predates setup", { inference: { available: false } as StatusInfo["inference"] }],
  ])("stays closed when %s", (_name, change) => {
    expect(shouldOpenSetup({ ...fresh, ...change })).toBe(false);
  });
});

describe("composerSetup", () => {
  it("blocks sending when nothing was configured", () => {
    expect(composerSetup(inference(true, false), [provider("openai")])).toEqual({ blocked: true });
  });

  it("only warns when a configured provider lists no models", () => {
    expect(composerSetup(inference(true, false), [provider("openai", true)])).toEqual({ blocked: false });
  });

  it("only warns when a provider without saved settings worked before", () => {
    const outage = { ...inference(true, false), modelSeen: true };
    expect(composerSetup(outage, [provider("ollama")])).toEqual({ blocked: false });
  });

  it("is absent when a model is available", () => {
    expect(composerSetup(inference(false, false), [provider("openai")])).toBeUndefined();
  });
});

it("lists ready providers first, then featured ones in order", () => {
  const providers = ["zeta", "ollama", "openai", "anthropic"].map((id) => provider(id));
  const choices = setupProviders(providers, catalog("ollama:small"));
  expect(choices.map((choice) => choice.provider.id)).toEqual(["ollama", "anthropic", "openai", "zeta"]);
  expect(choices[0]!.ready).toBe(true);
});

it("recommends the automatic model when this provider has it", () => {
  const all = { ...catalog("openai:a", "openai:b"), automatic: "openai:b" };
  expect(recommendedModel(all.models, all)).toBe("openai:b");
  expect(recommendedModel(all.models, { ...all, automatic: "other:x" })).toBe("openai:a");
});
