import { describe, expect, it, vi } from "vitest";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ModelRegistry } from "@pizza-bot/core";
import { UnavailableChatModel } from "@pizza-bot/inference-providers";
import { GraphManager } from "./graph-manager.js";

describe("GraphManager default model", () => {
  function manager(build: (modelId: string) => Promise<BaseChatModel>, addendum = () => "") {
    const models = new ModelRegistry();
    models.register({
      id: "stub",
      label: "stub",
      listModels: async () => [],
      buildModel: build,
      configure: () => {},
    });
    models.register({
      id: "other",
      label: "other",
      listModels: async () => [],
      buildModel: build,
      configure: () => {},
    });
    return new GraphManager({
      modelId: "stub:a",
      models,
      dependencies: {},
      getPersonaAddendum: addendum,
      buildFallbackModel: (modelId) => new UnavailableChatModel(`${modelId} is unavailable`),
    });
  }
  const model = () => new UnavailableChatModel("test model");

  it("rebuilds with the fallback when the default model cannot be built", async () => {
    const registry = manager(async () => {
      throw new Error("no credentials");
    });
    await registry.initialize(model());
    const first = registry.agent;

    await registry.replaceCapabilities({ skills: new Map() });
    expect(registry.agent).not.toBe(first);

    await expect(registry.configureProvider("other", { method: "m", values: {} })).resolves
      .toBeUndefined();
  });

  it("rejects a provider configuration that breaks that provider's own default", async () => {
    const registry = manager(async () => {
      throw new Error("no credentials");
    });
    await registry.initialize(model());
    await expect(registry.configureProvider("stub", { method: "m", values: {} })).rejects.toThrow(
      "no credentials",
    );
  });

  it("applies overlapping default changes in call order", async () => {
    const registry = manager(async () => model());
    await registry.initialize(model());
    await Promise.all([
      registry.setDefaultModel("stub:b", model()),
      registry.setDefaultModel("stub:a", model()),
    ]);
    expect(registry.defaultModelId()).toBe("stub:a");
  });

  it("keeps the previous default when the new graph fails to build", async () => {
    let broken = false;
    const registry = manager(async () => model(), () => {
      if (broken) throw new Error("settings unreadable");
      return "";
    });
    await registry.initialize(model());
    broken = true;
    await expect(registry.setDefaultModel("stub:b", model())).rejects.toThrow("settings unreadable");
    expect(registry.defaultModelId()).toBe("stub:a");
  });

  it("does not evict a newer cached graph when an older build rejects", async () => {
    let rejectFirst!: (error: Error) => void;
    let builds = 0;
    const registry = manager((modelId) => {
      if (modelId !== "b") return Promise.resolve(model());
      builds += 1;
      return builds === 1
        ? new Promise((_, reject) => {
            rejectFirst = reject;
          })
        : Promise.resolve(model());
    });
    await registry.initialize(model());

    const stale = registry.agentFor("stub:b");
    await vi.waitFor(() => expect(builds).toBe(1));
    await registry.replaceCapabilities({ skills: new Map() });
    const fresh = await registry.agentFor("stub:b");

    rejectFirst(new Error("superseded"));
    await expect(stale).rejects.toThrow("superseded");
    expect(await registry.agentFor("stub:b")).toBe(fresh);
  });
});
