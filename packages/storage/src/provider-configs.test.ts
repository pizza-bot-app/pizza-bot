import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { ProviderConfigStore } from "./provider-configs.js";

describe("ProviderConfigStore defaults", () => {
  it("keeps the remembered automatic pick separate from the explicit default", () => {
    const db = new Database(":memory:");
    const store = new ProviderConfigStore(db);

    expect(store.getAutomaticModel()).toBeUndefined();

    store.setDefaultModel("bedrock:global.anthropic.claude-opus-5");
    store.setAutomaticModel("bedrock:global.anthropic.claude-sonnet-5");

    expect(store.getDefaultModel()).toBe("bedrock:global.anthropic.claude-opus-5");
    expect(store.getAutomaticModel()).toBe("bedrock:global.anthropic.claude-sonnet-5");

    store.setAutomaticModel(null);
    expect(store.getAutomaticModel()).toBeUndefined();
    expect(store.getDefaultModel()).toBe("bedrock:global.anthropic.claude-opus-5");
    db.close();
  });
});
