import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentHost } from "./agent-host.js";
import { buildApp } from "./index.js";

describe("setup status", () => {
  let dataRoot: string;
  let pluginsDir: string;
  let host: AgentHost | undefined;

  beforeEach(() => {
    for (const name of [
      "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_API_KEY", "GEMINI_API_KEY",
      "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_PROFILE", "AWS_BEARER_TOKEN_BEDROCK", "PIZZA_MODEL",
    ]) vi.stubEnv(name, undefined);
    dataRoot = mkdtempSync(join(tmpdir(), "route-status-data-"));
    pluginsDir = mkdtempSync(join(tmpdir(), "route-status-plugins-"));
    vi.stubEnv("AWS_CONFIG_FILE", join(dataRoot, "no-aws-config"));
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(dataRoot, "no-aws-credentials"));
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:1");
  });

  afterEach(async () => {
    await host?.close();
    host = undefined;
    vi.unstubAllEnvs();
    for (const dir of [dataRoot, pluginsDir]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  const inference = async (modelId?: string) => {
    host = await AgentHost.create({ dataRoot, pluginsDir, ...(modelId ? { modelId } : {}) });
    const response = await buildApp(host).request("/status");
    return ((await response.json()) as { inference: Record<string, unknown> }).inference;
  };

  it("asks for setup when no provider has a model", async () => {
    expect(await inference()).toMatchObject({ available: false, setupRequired: true, modelChosen: false });
  });

  it("does not ask for setup when the model is pinned", async () => {
    expect(await inference("openai:pinned")).toMatchObject({ setupRequired: false, modelChosen: true });
  });

  it("remembers after a restart that a model was available", async () => {
    host = await AgentHost.create({ dataRoot, pluginsDir });
    await host.whenReady();
    host.providerConfigs.setAutomaticModel("ollama:small");
    await host.close();
    expect(await inference()).toMatchObject({ setupRequired: true, modelChosen: false, modelSeen: true });
  });

  it("counts a model that appeared after startup once a conversation has used it", async () => {
    expect(await inference()).toMatchObject({ modelSeen: false });
    host!.threadStore.ensure({ threadId: "chat-1" });
    await host!.close();
    expect(await inference()).toMatchObject({ setupRequired: true, modelChosen: false, modelSeen: true });
  });

  it("rejects a model test that names no model", async () => {
    host = await AgentHost.create({ dataRoot, pluginsDir });
    const response = await buildApp(host).request("/models/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(400);
  });
});
