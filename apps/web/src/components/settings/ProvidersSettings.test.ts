import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderConfigView, ProviderView } from "@/api-client";
import type { ProviderAuthMethod } from "@pizza-bot/core";
import { availableModels } from "../../model-options.js";
import {
  deleteStoredSecrets,
  getProviderStatus,
  groupProviders,
  isActiveProvider,
  FieldInput,
  syncedMethodId,
  syncedValues,
  secretKeysWithStoredValue,
  secretReferenceValidationError,
  unavailableLocalSecretValidationError,
} from "./ProvidersSettings.js";

function provider(overrides: Partial<ProviderView>): ProviderView {
  return {
    id: "example",
    label: "Example",
    configurable: true,
    availableWithoutConfig: false,
    ...overrides,
  };
}

describe("getProviderStatus", () => {
  it("prioritizes an explicit saved configuration", () => {
    expect(
      getProviderStatus(
        provider({
          availableWithoutConfig: true,
          config: { method: "api-key", values: {} },
        }),
      ),
    ).toEqual({ label: "Configured", tone: "configured" });
  });

  it("identifies providers available through ambient configuration", () => {
    expect(getProviderStatus(provider({ availableWithoutConfig: true }))).toEqual({
      label: "Available",
      tone: "available",
    });
  });

  it("identifies providers that still need configuration", () => {
    expect(getProviderStatus(provider({}))).toEqual({
      label: "Not configured",
      tone: "unconfigured",
    });
  });

  it("prioritizes an unavailable saved secret", () => {
    expect(
      getProviderStatus(
        provider({
          authSchema: [{
            id: "api-key",
            label: "API key",
            fields: [{
              key: "apiKey",
              label: "API key",
              type: "password",
              required: true,
            }],
          }],
          config: {
            method: "api-key",
            values: { apiKey: { hasValue: true, available: false } },
          },
        }),
      ),
    ).toEqual({ label: "Needs attention", tone: "error" });
  });

  it("reports catalog failures for configured providers", () => {
    expect(
      getProviderStatus(
        provider({ config: { method: "api-key", values: {} } }),
        {
          provider: "example",
          status: "error",
          modelCount: 0,
          stale: false,
          code: "network",
          message: "Catalog endpoint is unreachable.",
          retryable: true,
        },
      ),
    ).toEqual({ label: "Unavailable", tone: "error" });
  });

  it("reports catalog failures neutrally for unconfigured ambient providers", () => {
    expect(
      getProviderStatus(
        provider({ id: "ollama", availableWithoutConfig: true }),
        {
          provider: "ollama",
          status: "error",
          modelCount: 0,
          stale: false,
          code: "network",
          message: "Ollama is not reachable.",
          retryable: true,
        },
      ),
    ).toEqual({ label: "Unavailable", tone: "unavailable" });
  });

  it("keeps a partially listed provider usable while surfacing the gap separately", () => {
    expect(
      getProviderStatus(
        provider({ id: "bedrock", config: { method: "aws-profile", values: {} } }),
        {
          provider: "bedrock",
          status: "degraded",
          modelCount: 55,
          stale: true,
          code: "unavailable",
          message: "Amazon Bedrock inference profiles could not be listed.",
          retryable: true,
        },
      ),
    ).toEqual({ label: "Configured", tone: "configured" });
  });

  it("uses live health before catalog status is available", () => {
    expect(
      getProviderStatus(
        provider({ id: "ollama", availableWithoutConfig: true }),
        undefined,
        { name: "ollama", label: "Ollama", status: "unavailable", modelCount: 0 },
      ),
    ).toEqual({ label: "Unavailable", tone: "unavailable" });
  });

  it("marks unconfigured providers as Not configured even when catalog reports missing credentials", () => {
    expect(
      getProviderStatus(
        provider({ id: "anthropic", label: "Anthropic" }),
        {
          provider: "anthropic",
          status: "error",
          modelCount: 0,
          stale: false,
          code: "credentials",
          message: "Anthropic credentials are not available to the server.",
          retryable: false,
        },
        { name: "anthropic", label: "Anthropic", status: "unconfigured", modelCount: 0 },
      ),
    ).toEqual({ label: "Not configured", tone: "unconfigured" });
  });

  it("does not mark unconfigured providers Unavailable when given a legacy unavailable health entry", () => {
    expect(
      getProviderStatus(
        provider({ id: "anthropic", label: "Anthropic" }),
        undefined,
        { name: "anthropic", label: "Anthropic", status: "unavailable", modelCount: 0 },
      ),
    ).toEqual({ label: "Not configured", tone: "unconfigured" });
  });

  it("marks ambient-env providers with live models as Available", () => {
    expect(
      getProviderStatus(
        provider({ id: "google", label: "Google" }),
        {
          provider: "google",
          status: "ready",
          modelCount: 19,
          stale: false,
        },
        { name: "google", label: "Google", status: "connected", modelCount: 19 },
      ),
    ).toEqual({ label: "Available", tone: "available" });
  });

  it("marks ambient-env providers whose credentials failed upstream as Unavailable", () => {
    expect(
      getProviderStatus(
        provider({ id: "google", label: "Google" }),
        {
          provider: "google",
          status: "error",
          modelCount: 0,
          stale: false,
          code: "authentication",
          message: "Google rejected the configured credentials.",
          retryable: false,
        },
        { name: "google", label: "Google", status: "unavailable", modelCount: 0 },
      ),
    ).toEqual({ label: "Unavailable", tone: "error" });
  });

  it("shows Unavailable for a stale listing error while connected health keeps cached models selectable", () => {
    const staleCatalog = {
      provider: "bedrock",
      status: "error" as const,
      modelCount: 1,
      stale: true,
      code: "network" as const,
      message: "Amazon Bedrock model discovery could not reach its endpoint.",
      retryable: true,
    };
    const health = {
      name: "bedrock",
      label: "Amazon Bedrock",
      status: "connected" as const,
      modelCount: 1,
    };

    expect(
      getProviderStatus(
        provider({
          id: "bedrock",
          label: "Amazon Bedrock",
          config: { method: "aws-profile", values: {} },
        }),
        staleCatalog,
        health,
      ),
    ).toEqual({ label: "Unavailable", tone: "error" });

    const selectable = availableModels(
      {
        default: "bedrock:sonnet",
        automatic: "bedrock:sonnet",
        models: [
          { id: "bedrock:sonnet", displayName: "Sonnet", provider: "bedrock" },
          { id: "ollama:qwen", displayName: "Qwen", provider: "ollama" },
        ],
        providers: [staleCatalog],
      },
      [health, { name: "ollama", label: "Ollama", status: "connected", modelCount: 1 }],
    );
    expect(selectable.models.map((model) => model.id)).toEqual([
      "bedrock:sonnet",
      "ollama:qwen",
    ]);
    expect(selectable.default).toBe("bedrock:sonnet");
  });
});

describe("groupProviders", () => {
  const providers: ProviderView[] = [
    provider({ id: "bedrock", label: "Amazon Bedrock" }),
    provider({ id: "anthropic", label: "Anthropic", config: { method: "api-key", values: {} } }),
    provider({ id: "google", label: "Google" }),
    provider({ id: "ollama", label: "Ollama", availableWithoutConfig: true }),
  ];

  it("places configured and env-available providers ahead of unconfigured and unreachable ones", () => {
    const grouped = groupProviders(
      providers,
      {
        default: "google:gemini",
        automatic: null,
        models: [
          { id: "anthropic:claude", displayName: "Claude", provider: "anthropic" },
          { id: "google:gemini", displayName: "Gemini", provider: "google" },
        ],
        providers: [
          { provider: "bedrock", status: "error", modelCount: 0, stale: false, code: "credentials", message: "No creds", retryable: false },
          { provider: "anthropic", status: "ready", modelCount: 1, stale: false },
          { provider: "google", status: "ready", modelCount: 1, stale: false },
          { provider: "ollama", status: "error", modelCount: 0, stale: false, code: "network", message: "Offline", retryable: true },
        ],
      },
      [
        { name: "bedrock", label: "Amazon Bedrock", status: "unconfigured", modelCount: 0 },
        { name: "anthropic", label: "Anthropic", status: "connected", modelCount: 1 },
        { name: "google", label: "Google", status: "connected", modelCount: 1 },
        { name: "ollama", label: "Ollama", status: "unavailable", modelCount: 0 },
      ],
    );

    expect(grouped.active.map((entry) => [entry.provider.id, entry.status.label])).toEqual([
      ["anthropic", "Configured"],
      ["google", "Available"],
    ]);
    expect(grouped.more.map((entry) => [entry.provider.id, entry.status.label])).toEqual([
      ["bedrock", "Not configured"],
      ["ollama", "Unavailable"],
    ]);
    expect(isActiveProvider(providers[1]!, grouped.active[0]!.status)).toBe(true);
    expect(isActiveProvider(providers[3]!, grouped.more[1]!.status)).toBe(false);
  });

  it("filters providers by label or id case-insensitively", () => {
    const grouped = groupProviders(
      providers,
      { default: "", automatic: null, models: [] },
      undefined,
      "BED",
    );

    expect(grouped.active).toEqual([]);
    expect(grouped.more.map((entry) => entry.provider.id)).toEqual(["bedrock"]);
  });
});

describe("secretKeysWithStoredValue", () => {
  const method: ProviderAuthMethod = {
    id: "api-key",
    label: "API key",
    fields: [{
      key: "apiKey",
      label: "API key",
      type: "password",
      required: true,
    }],
  };
  const config: ProviderConfigView = {
    method: "api-key",
    values: { apiKey: { hasValue: true, available: false } },
  };

  it("requires local desktop re-entry for an unavailable encrypted secret", () => {
    expect(secretKeysWithStoredValue(method, config, false)).toEqual([]);
  });

  it("preserves an unresolved server environment reference", () => {
    expect(secretKeysWithStoredValue(method, config, true)).toEqual(["apiKey"]);
  });
});

describe("unavailableLocalSecretValidationError", () => {
  const method: ProviderAuthMethod = {
    id: "api-key",
    label: "API key",
    fields: [{
      key: "apiKey",
      label: "API key",
      type: "password",
      required: true,
    }],
  };
  const unavailable = new Set(["apiKey"]);

  it("requires an unreadable desktop credential before saving", () => {
    expect(
      unavailableLocalSecretValidationError(method, {}, unavailable, true),
    ).toBe("Re-enter API key before saving.");
  });

  it("accepts a re-entered desktop credential", () => {
    expect(
      unavailableLocalSecretValidationError(
        method,
        { apiKey: "replacement" },
        unavailable,
        true,
      ),
    ).toBeUndefined();
  });

  it("leaves unresolved server references to server-environment guidance", () => {
    expect(
      unavailableLocalSecretValidationError(method, {}, unavailable, false),
    ).toBeUndefined();
  });
});

describe("secretReferenceValidationError", () => {
  const method: ProviderAuthMethod = {
    id: "api-key",
    label: "API key",
    fields: [
      { key: "apiKey", label: "Google API key", type: "password", required: true },
      { key: "platform", label: "Platform", type: "text", required: false },
    ],
  };

  it("rejects a pasted credential before the server does", () => {
    expect(
      secretReferenceValidationError(method, { apiKey: "AQ.some-real-key" }, false),
    ).toBe(
      "Google API key must reference an environment variable, like ${MY_API_KEY} — not the value itself.",
    );
  });

  it("accepts an environment reference", () => {
    expect(
      secretReferenceValidationError(method, { apiKey: "${GOOGLE_API_KEY}" }, false),
    ).toBeUndefined();
  });

  it("leaves a blank field to the stored-secret path", () => {
    expect(secretReferenceValidationError(method, { apiKey: "  " }, false)).toBeUndefined();
  });

  it("stays out of the way when the desktop store takes raw values", () => {
    expect(
      secretReferenceValidationError(method, { apiKey: "AQ.some-real-key" }, true),
    ).toBeUndefined();
  });

  it("ignores non-secret fields", () => {
    expect(secretReferenceValidationError(method, { platform: "auto" }, false)).toBeUndefined();
  });
});

describe("FieldInput", () => {
  it("renders a field's hint beneath it", () => {
    const html = renderToStaticMarkup(
      createElement(FieldInput, {
        field: { key: "project", label: "Project", type: "text", required: false, hint: "Needed for Gemini 4." },
        options: [],
        value: "",
        hasStored: false,
        unavailable: false,
        localSecretStore: false,
        onChange: () => undefined,
      }),
    );

    expect(html).toContain('<span class="field-hint">Needed for Gemini 4.</span>');
  });
});

describe("syncedValues", () => {
  it("follows the server for fields the user has not edited", () => {
    expect(
      syncedValues(
        { project: "", location: "global" },
        { project: "", location: "global" },
        { project: "my-project", location: "us" },
      ),
    ).toEqual({ project: "my-project", location: "us" });
  });

  it("keeps the user's unsaved edits", () => {
    expect(
      syncedValues(
        { project: "draft", location: "global" },
        { project: "", location: "global" },
        { project: "my-project", location: "us" },
      ),
    ).toEqual({ project: "draft", location: "us" });
  });

  it("adds fields a newer schema introduces and drops removed ones", () => {
    expect(
      syncedValues(
        { platform: "auto", legacy: "x" },
        { platform: "auto", legacy: "x" },
        { platform: "auto", project: "" },
      ),
    ).toEqual({ platform: "auto", project: "" });
  });
});

describe("syncedMethodId", () => {
  it("follows an auth method changed on the server", () => {
    expect(syncedMethodId("api-key", "api-key", "profile")).toBe("profile");
  });

  it("keeps a method the user switched to locally", () => {
    expect(syncedMethodId("access-keys", "api-key", "profile")).toBe("access-keys");
  });
});

describe("deleteStoredSecrets", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("deletes the provider's stored keys for every sign-in method and nothing else", async () => {
    const deleted: string[] = [];
    vi.stubGlobal("window", {
      __PIZZA_SECRETS__: {
        list: async () => ["PIZZA_SECRET_BEDROCK_APIKEY", "PIZZA_SECRET_BEDROCK_SECRETACCESSKEY", "PIZZA_SECRET_OPENAI_APIKEY"],
        set: async () => {},
        delete: async (name: string) => void deleted.push(name),
      },
    });
    const field = (key: string, type: "password" | "text") => ({ key, label: key, type, required: false });
    const authSchema = [
      { id: "keys", label: "Keys", fields: [field("region", "text"), field("secretAccessKey", "password"), field("sessionToken", "password")] },
      { id: "api-key", label: "API key", fields: [field("apiKey", "password")] },
    ] as ProviderAuthMethod[];

    await deleteStoredSecrets({ id: "bedrock", authSchema });

    expect(deleted.sort()).toEqual(["PIZZA_SECRET_BEDROCK_APIKEY", "PIZZA_SECRET_BEDROCK_SECRETACCESSKEY"]);
  });

  it("does nothing in a browser, where no keys are stored", async () => {
    vi.stubGlobal("window", {});
    await expect(deleteStoredSecrets({ id: "openai", authSchema: [] })).resolves.toBeUndefined();
  });
});
