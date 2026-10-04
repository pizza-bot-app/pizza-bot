import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, MAX_FAVORITE_MODELS } from "@pizza-bot/core";
import { buildApp } from "./index.js";
import { AgentHost } from "./agent-host.js";

describe("settings routes: GET/PUT /settings", () => {
  let dataRoot: string;
  let pluginsDir: string;
  let host: AgentHost;
  let app: ReturnType<typeof buildApp>;

  beforeEach(async () => {
    dataRoot = mkdtempSync(join(tmpdir(), "route-settings-data-"));
    pluginsDir = mkdtempSync(join(tmpdir(), "route-settings-plugins-"));
    host = await AgentHost.create({ dataRoot, pluginsDir });
    app = buildApp(host);
  });

  afterEach(async () => {
    await host.close();
    for (const d of [dataRoot, pluginsDir]) rmSync(d, { recursive: true, force: true });
  });

  const put = (body: unknown) =>
    app.request("/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("returns the defaults before anything is written", async () => {
    const res = await app.request("/settings");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DEFAULT_SETTINGS);
  });

  it("PUT persists a theme and GET reflects it", async () => {
    const put1 = await put({ theme: "light" });
    expect(put1.status).toBe(200);
    expect(((await put1.json()) as { theme: string }).theme).toBe("light");

    const get = await app.request("/settings");
    expect(((await get.json()) as { theme: string }).theme).toBe("light");
  });

  it("ignores an invalid theme value (keeps the prior value)", async () => {
    await put({ theme: "light" });
    const res = await put({ theme: "neon" });
    expect(((await res.json()) as { theme: string }).theme).toBe("light");
  });

  it("PUT persists a valid palette or custom hex and ignores an invalid one", async () => {
    const put1 = await put({ palette: "parlor" });
    expect(put1.status).toBe(200);
    expect(((await put1.json()) as { palette: string }).palette).toBe("parlor");

    const custom = await put({ palette: "#E8741E" });
    expect(custom.status).toBe(200);
    expect(((await custom.json()) as { palette: string }).palette).toBe("#e8741e");

    const invalid = await put({ palette: "neon" });
    expect(((await invalid.json()) as { palette: string }).palette).toBe("#e8741e");
  });

  it("an empty body leaves settings untouched", async () => {
    await put({ theme: "system" });
    const res = await put({});
    expect(((await res.json()) as { theme: string }).theme).toBe("system");
  });

  it("PUT persists the persona addendum and GET reflects it", async () => {
    const res = await put({ customPromptAddendum: "Always answer in metric units." });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { customPromptAddendum: string }).customPromptAddendum).toBe(
      "Always answer in metric units.",
    );
    const get = await app.request("/settings");
    expect(((await get.json()) as { customPromptAddendum: string }).customPromptAddendum).toBe(
      "Always answer in metric units.",
    );
  });

  it("ignores an over-long persona addendum (keeps the prior value)", async () => {
    await put({ customPromptAddendum: "short" });
    const res = await put({ customPromptAddendum: "x".repeat(8001) });
    expect(((await res.json()) as { customPromptAddendum: string }).customPromptAddendum).toBe("short");
  });

  it("PUT persists the memories flag and ignores a non-boolean", async () => {
    expect(((await (await put({ enableMemories: "yes" })).json()) as { enableMemories: boolean }).enableMemories)
      .toBe(true);
    const firstAgent = host.agent;
    const res = await put({ enableMemories: false });
    const body = (await res.json()) as { enableMemories: boolean };
    expect(body.enableMemories).toBe(false);
    expect(host.agent).not.toBe(firstAgent);
    expect(await host.memoriesDirectory()).toBe(false);

    const disabledAgent = host.agent;
    await put({ enableMemories: true });
    expect(host.agent).not.toBe(disabledAgent);
    expect(await host.memoriesDirectory()).toBe(join(dataRoot, "memories"));
  });

  it("persists tool-call limits and rebuilds the warm graph", async () => {
    const firstAgent = host.agent;
    const res = await put({ maxToolCalls: -1, maxSubagentToolCalls: -1 });
    expect((await res.json()) as { maxToolCalls: number; maxSubagentToolCalls: number })
      .toMatchObject({ maxToolCalls: -1, maxSubagentToolCalls: -1 });
    expect(host.agent).not.toBe(firstAgent);

    const invalid = await put({ maxToolCalls: 0, maxSubagentToolCalls: 0 });
    expect((await invalid.json()) as { maxToolCalls: number; maxSubagentToolCalls: number })
      .toMatchObject({ maxToolCalls: -1, maxSubagentToolCalls: -1 });
  });

  it("persists the claim judge without rebuilding the warm graph", async () => {
    const firstAgent = host.agent;
    const res = await put({ groundingJudge: "auto" });
    expect(((await res.json()) as { groundingJudge: string }).groundingJudge).toBe("auto");
    expect(host.agent).toBe(firstAgent);

    const invalid = await put({ groundingJudge: "haiku" });
    expect(((await invalid.json()) as { groundingJudge: string }).groundingJudge).toBe("auto");
  });

  it("ignores an automations field and leaves the scheduler alone", async () => {
    const reload = vi.spyOn(host.triggerService, "reload");
    const res = await put({ enableAutomations: false });
    expect(await res.json()).not.toHaveProperty("enableAutomations");
    expect(reload).not.toHaveBeenCalled();
  });

  it("saves one favorite model at a time without rebuilding the agent", async () => {
    const favorite = (body: unknown) =>
      app.request("/settings/favorite-models", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const agent = host.agent;
    await favorite({ model: "bedrock:amazon.nova-pro-v1:0", favorite: true });
    const added = await favorite({ model: "openai:gpt-5", favorite: true });
    expect(await added.json()).toEqual({ favoriteModels: ["bedrock:amazon.nova-pro-v1:0", "openai:gpt-5"] });
    const removed = await favorite({ model: "bedrock:amazon.nova-pro-v1:0", favorite: false });
    expect(await removed.json()).toEqual({ favoriteModels: ["openai:gpt-5"] });

    for (const model of ["unqualified", " : ", "a:b\nc", "a:b\n"]) {
      expect((await favorite({ model, favorite: true })).status, JSON.stringify(model)).toBe(400);
    }
    expect((await favorite({ model: "openai:gpt-5" })).status).toBe(400);
    await put({ favoriteModels: [] });
    expect(host.settings.get().favoriteModels).toEqual(["openai:gpt-5"]);
    expect(host.agent).toBe(agent);
  });

  it("caps the favorites list but still allows removal at the cap", async () => {
    const full = Array.from({ length: MAX_FAVORITE_MODELS }, (_, i) => `stub:m${i}`);
    vi.spyOn(host.settings, "get").mockReturnValue({ ...DEFAULT_SETTINGS, favoriteModels: full });
    const favorite = async (model: string, on: boolean) =>
      (
        await app.request("/settings/favorite-models", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, favorite: on }),
        })
      ).status;
    expect(await favorite("stub:extra", true)).toBe(400);
    expect(await favorite("stub:m0", true)).toBe(200);
    expect(await favorite("stub:m0", false)).toBe(200);
  });
});
