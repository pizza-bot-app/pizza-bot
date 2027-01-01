import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactDiagnosticText } from "@pizza-bot/logging";
import { buildApp } from "./index.js";
import { AgentHost } from "./agent-host.js";

interface ProviderView {
  id: string;
  label: string;
  configurable: boolean;
  availableWithoutConfig: boolean;
  authSchema?: Array<{
    id: string;
    fields: Array<{ key: string; type: string; options?: Array<{ value: string; label: string }> }>;
  }>;
  config?: {
    method: string;
    values: Record<string, { hasValue: boolean; available?: boolean } | string>;
  };
}

describe("provider routes", () => {
  let dataRoot: string;
  let pluginsDir: string;
  let host: AgentHost;
  let app: ReturnType<typeof buildApp>;

  beforeEach(async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("BEDROCK_AWS_ACCESS_KEY_ID", "");
    vi.stubEnv("BEDROCK_AWS_SECRET_ACCESS_KEY", "");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "");
    dataRoot = mkdtempSync(join(tmpdir(), "route-providers-data-"));
    const awsConfig = join(dataRoot, "aws-config");
    writeFileSync(awsConfig, "[default]\nregion = us-east-1\n\n[profile staging]\nregion = us-west-2\n");
    vi.stubEnv("AWS_CONFIG_FILE", awsConfig);
    pluginsDir = mkdtempSync(join(tmpdir(), "route-providers-plugins-"));
    host = await AgentHost.create({ dataRoot, pluginsDir });
    app = buildApp(host);
  });

  afterEach(async () => {
    await host.close();
    vi.unstubAllEnvs();
    for (const d of [dataRoot, pluginsDir]) rmSync(d, { recursive: true, force: true });
  });

  const put = (id: string, body: unknown, headers: Record<string, string> = {}, target = app) =>
    target.request(`/providers/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  const list = async () => ((await (await app.request("/providers")).json()) as { providers: ProviderView[] }).providers;
  it("lists the built-in providers with their label, availability, and authSchema", async () => {
    const providers = await list();
    expect(providers.map((p) => p.id)).toEqual(expect.arrayContaining(["anthropic", "bedrock", "ollama"]));
    const anthropic = providers.find((p) => p.id === "anthropic")!;
    expect(anthropic.label).toBe("Anthropic");
    expect(anthropic.configurable).toBe(true);
    expect(anthropic.availableWithoutConfig).toBe(false);
    expect(providers.find((p) => p.id === "ollama")!.availableWithoutConfig).toBe(true);
    const bedrock = providers.find((p) => p.id === "bedrock")!;
    expect(bedrock.label).toBe("Amazon Bedrock");
    expect(bedrock.configurable).toBe(true);
    expect(bedrock.availableWithoutConfig).toBe(false);
    expect(bedrock.authSchema?.[0]).toMatchObject({
      id: "aws-profile",
      fields: [
        { key: "profile", type: "select" },
        { key: "region", type: "text" },
      ],
    });
    expect(bedrock.authSchema?.map((method) => method.id)).toEqual([
      "aws-profile",
      "access-keys",
      "bedrock-api-key",
    ]);
  });

  it("keeps host AWS profile names out of the provider list", async () => {
    expect(JSON.stringify(await list())).not.toMatch(/staging/);

    const res = await app.request("/providers/bedrock/fields/profile/options");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      options: [
        { value: "default", label: "default" },
        { value: "staging", label: "staging" },
      ],
    });
  });

  it("serves dynamic options only for fields that declare them", async () => {
    for (const path of [
      "/providers/bedrock/fields/region/options",
      "/providers/anthropic/fields/apiKey/options",
      "/providers/missing/fields/profile/options",
    ]) {
      expect((await app.request(path)).status).toBe(404);
    }
  });

  it("allows configured cross-origin provider PUT requests", async () => {
    const res = await app.request("/providers/bedrock", {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "content-type",
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("PUT");
  });

  it("persists and displays the selected Bedrock profile", async () => {
    const reloadMcpServers = vi.spyOn(host, "reloadMcpServers");
    const res = await put("bedrock", {
      method: "aws-profile",
      values: { profile: "production" },
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toMatch(/production/);

    const bedrock = (await list()).find((p) => p.id === "bedrock")!;
    expect(bedrock.config).toEqual({
      method: "aws-profile",
      values: { profile: { hasValue: true } },
    });
    const options = await app.request("/providers/bedrock/fields/profile/options");
    expect(await options.json()).toEqual({
      options: [
        { value: "default", label: "default" },
        { value: "staging", label: "staging" },
        { value: "production", label: "production" },
      ],
      selected: "production",
    });
    expect(host.providerConfigs.getConfig("bedrock")).toEqual({
      method: "aws-profile",
      values: { profile: "production" },
    });
    expect(reloadMcpServers).toHaveBeenCalledOnce();
    expect(
      (
        host as unknown as {
          providerMcpEnv?: Record<string, string>;
        }
      ).providerMcpEnv?.AWS_PROFILE,
    ).toBe("production");
  });

  it("requires a Bedrock profile before saving configuration", async () => {
    const configureProvider = vi.spyOn(host, "configureProvider");
    const res = await put("bedrock", {
      method: "aws-profile",
      values: {},
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required field "Profile" is missing.' });
    expect(host.providerConfigs.getConfig("bedrock")).toBeUndefined();
    expect(configureProvider).not.toHaveBeenCalled();
  });

  it("persists Bedrock access-key references and redacts both keys", async () => {
    const res = await put("bedrock", {
      method: "access-keys",
      values: {
        accessKeyId: "${BEDROCK_AWS_ACCESS_KEY_ID}",
        secretAccessKey: "${BEDROCK_AWS_SECRET_ACCESS_KEY}",
        region: "eu-central-1",
      },
    });
    expect(res.status).toBe(200);

    const bedrock = (await list()).find((p) => p.id === "bedrock")!;
    expect(bedrock.config).toEqual({
      method: "access-keys",
      values: {
        accessKeyId: { hasValue: true, available: false },
        secretAccessKey: { hasValue: true, available: false },
        region: "eu-central-1",
      },
    });
    expect(host.providerConfigs.getConfig("bedrock")).toEqual({
      method: "access-keys",
      values: {
        accessKeyId: "${BEDROCK_AWS_ACCESS_KEY_ID}",
        secretAccessKey: "${BEDROCK_AWS_SECRET_ACCESS_KEY}",
        region: "eu-central-1",
      },
    });
  });

  it("persists and redacts a Bedrock API key reference", async () => {
    const res = await put("bedrock", {
      method: "bedrock-api-key",
      values: {
        apiKey: "${AWS_BEARER_TOKEN_BEDROCK}",
        region: "us-east-1",
      },
    });
    expect(res.status).toBe(200);

    const bedrock = (await list()).find((p) => p.id === "bedrock")!;
    expect(bedrock.config).toEqual({
      method: "bedrock-api-key",
      values: {
        apiKey: { hasValue: true, available: false },
        region: "us-east-1",
      },
    });
  });

  it("rejects literal Bedrock access keys", async () => {
    const res = await put("bedrock", {
      method: "access-keys",
      values: {
        accessKeyId: "literal-access-key",
        secretAccessKey: "${BEDROCK_AWS_SECRET_ACCESS_KEY}",
      },
    });

    expect(res.status).toBe(400);
    expect(host.providerConfigs.getConfig("bedrock")).toBeUndefined();
  });

  it("PUT stores an env-ref key and GET redacts it to hasValue", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const reloadMcpServers = vi.spyOn(host, "reloadMcpServers");
    const res = await put("anthropic", {
      method: "api-key",
      values: { apiKey: "${ANTHROPIC_API_KEY}" },
    });
    expect(res.status).toBe(200);

    const anthropic = (await list()).find((p) => p.id === "anthropic")!;
    expect(anthropic.config?.values.apiKey).toEqual({
      hasValue: true,
      available: true,
    });
    expect(JSON.stringify(anthropic.config)).not.toContain("ANTHROPIC_API_KEY");
    expect(reloadMcpServers).not.toHaveBeenCalled();
  });

  it("passes a non-secret field through unredacted", async () => {
    await put("openai", {
      method: "api-key",
      values: {
        apiKey: "${OPENAI_API_KEY}",
        baseUrl: "https://proxy.example.com/v1",
        apiMode: "responses",
      },
    });
    const openai = (await list()).find((p) => p.id === "openai")!;
    expect(openai.config?.values.baseUrl).toBe("https://proxy.example.com/v1");
    expect(openai.config?.values.apiMode).toBe("responses");
    expect(openai.config?.values.apiKey).toEqual({
      hasValue: true,
      available: false,
    });

    await put("anthropic", {
      method: "api-key",
      values: {
        apiKey: "${ANTHROPIC_API_KEY}",
        baseUrl: "https://proxy.example.com/anthropic",
        authMode: "api-key",
        catalogProvider: "anthropic-compatible",
      },
    });
    const anthropic = (await list()).find((p) => p.id === "anthropic")!;
    expect(anthropic.config?.values.baseUrl)
      .toBe("https://proxy.example.com/anthropic");
    expect(anthropic.config?.values.authMode).toBe("api-key");
    expect(anthropic.config?.values.catalogProvider).toBe("anthropic-compatible");
  });

  it("rejects a raw secret value with 400 and persists nothing", async () => {
    const configureProvider = vi.spyOn(host, "configureProvider");
    const res = await put("anthropic", {
      method: "api-key",
      values: { apiKey: "a-raw-plaintext-value" },
    });
    expect(res.status).toBe(400);
    expect(host.providerConfigs.getConfig("anthropic")).toBeUndefined();
    expect(configureProvider).not.toHaveBeenCalled();
  });

  describe("pasted keys", () => {
    const LOCAL = { origin: "http://localhost:5173" };
    const KEY = "synthetic-pasted-key";
    const NAME = "PIZZA_SECRET_ANTHROPIC_APIKEY";
    const paste = (values: Record<string, string>, headers: Record<string, string> = LOCAL) =>
      put("anthropic", { method: "api-key", values }, headers);
    const keyFile = () => readFileSync(join(dataRoot, "provider-keys.json"), "utf8");

    beforeEach(() => vi.stubEnv(NAME, undefined));

    it("works at once, stays out of SQLite and responses, and survives a restart", async () => {
      const configure = vi.spyOn(host, "configureProvider");
      const res = await paste({ apiKey: ` ${KEY}\n` });
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain(KEY);
      expect(configure).toHaveBeenCalledOnce();
      expect(process.env[NAME]).toBe(KEY);
      expect(host.providerConfigs.getConfig("anthropic")?.values.apiKey).toBe(`\${${NAME}}`);
      expect(JSON.stringify(await list())).not.toContain(KEY);
      expect(keyFile()).toContain(KEY);
      expect(redactDiagnosticText(`failed with ${KEY}`)).not.toContain(KEY);

      await host.close();
      vi.stubEnv(NAME, undefined);
      host = await AgentHost.create({ dataRoot, pluginsDir });
      app = buildApp(host);
      expect((await list()).find((p) => p.id === "anthropic")!.config?.values.apiKey).toEqual({
        hasValue: true,
        available: true,
      });
    });

    it("is deleted with the provider, or when a reference replaces it", async () => {
      await paste({ apiKey: KEY });
      await paste({ apiKey: "${ANTHROPIC_API_KEY}" });
      expect(keyFile()).not.toContain(KEY);
      expect(process.env[NAME]).toBeUndefined();

      await paste({ apiKey: KEY });
      await app.request("/providers/anthropic", { method: "DELETE" });
      expect(keyFile()).not.toContain(KEY);
      expect(process.env[NAME]).toBeUndefined();
    });

    it("is deleted when the provider switches to another sign-in method", async () => {
      vi.stubEnv("PIZZA_SECRET_BEDROCK_APIKEY", undefined);
      const saved = await put(
        "bedrock",
        { method: "bedrock-api-key", values: { apiKey: KEY, region: "us-east-1" } },
        LOCAL,
      );
      expect(saved.status).toBe(200);
      expect(keyFile()).toContain(KEY);
      const switched = await put("bedrock", { method: "aws-profile", values: { profile: "staging" } });
      expect(switched.status).toBe(200);
      expect(keyFile()).not.toContain(KEY);
    });

    it("restores the previous key when the new settings are refused", async () => {
      await paste({ apiKey: KEY });
      vi.spyOn(host, "configureProvider").mockRejectedValueOnce(new Error("refused second-synthetic-key"));
      const res = await paste({ apiKey: "second-synthetic-key" });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain("second-synthetic-key");
      expect(process.env[NAME]).toBe(KEY);
      expect(keyFile()).toContain(KEY);
      expect(keyFile()).not.toContain("second-synthetic-key");
    });

    it("must be entered again when the address it is sent to changes", async () => {
      for (const apiKey of [KEY, "${ANTHROPIC_API_KEY}"]) {
        expect((await paste({ apiKey, baseUrl: "https://one.example" })).status).toBe(200);
        expect((await paste({ apiKey: "__unchanged__", baseUrl: "https://one.example" })).status).toBe(200);
        for (const baseUrl of ["https://two.example", ""]) {
          const res = await paste({ apiKey: "__unchanged__", baseUrl });
          expect(res.status).toBe(400);
          expect(await res.text()).toContain("Enter the key again");
        }
        expect(host.providerConfigs.getConfig("anthropic")?.values.baseUrl).toBe("https://one.example");
      }
    });

    it.each([
      ["openai", ""],
      ["openai", "${UNSET_KEY}"],
      ["anthropic", "${UNSET_KEY}"],
      ["requesty", "${UNSET_KEY}"],
    ])("is not reused by %s when saved with the key %j and a new address", async (id, apiKey) => {
      vi.stubEnv("UNSET_KEY", undefined);
      vi.stubEnv(`PIZZA_SECRET_${id.toUpperCase()}_APIKEY`, undefined);
      const sent: string[] = [];
      vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
        sent.push(`${String(url)} ${JSON.stringify([...new Headers(init?.headers)])}`);
        return Response.json({ data: [] });
      });
      try {
        // Providers keep the fetch they were created with.
        await host.close();
        host = await AgentHost.create({ dataRoot, pluginsDir });
        app = buildApp(host);
        const first = { method: "api-key", values: { apiKey: KEY, baseUrl: "https://one.example/v1" } };
        expect((await put(id, first, LOCAL)).status).toBe(200);
        await app.request("/models?refresh=true");
        expect(sent.some((request) => request.includes("one.example") && request.includes(KEY))).toBe(true);
        await put(id, { method: "api-key", values: { apiKey, baseUrl: "https://two.example/v1" } }, LOCAL);
        await app.request("/models?refresh=true");
        expect(sent.filter((request) => request.includes("two.example") && request.includes(KEY))).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("cannot be sent elsewhere by naming it", async () => {
      await paste({ apiKey: KEY });
      const attempts = [
        { apiKey: `\${${NAME}}`, baseUrl: "https://two.example" },
        { apiKey: "other-key", baseUrl: `https://two.example/\${${NAME}}` },
        { apiKey: `\${${NAME.toLowerCase()}}`, baseUrl: "https://two.example" },
        { apiKey: "other-key", baseUrl: `https://two.example/\${${NAME.toLowerCase()}}` },
      ];
      for (const values of attempts) expect((await paste(values)).status).toBe(400);
    });

    it("is accepted only over HTTPS or from this machine", async () => {
      const remote = buildApp(host, {
        allowedOrigins: ["http://pizza.example", "https://pizza.example", "app://pizza-bot", LOCAL.origin],
      });
      const send = async (headers: Record<string, string>, base = "http://localhost") =>
        (
          await remote.request(`${base}/providers/anthropic`, {
            method: "PUT",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({ method: "api-key", values: { apiKey: KEY } }),
          })
        ).status;
      expect(await send({ origin: "http://pizza.example" })).toBe(400);
      expect(await send(LOCAL, "http://192.0.2.10:8080")).toBe(400);
      expect(await send({})).toBe(400);
      expect(host.providerConfigs.getConfig("anthropic")).toBeUndefined();

      expect(await send({ origin: "https://pizza.example" }, "http://pizza.example")).toBe(200);
      expect(await send({ origin: "app://pizza-bot" }, "http://pizza.example")).toBe(200);
      expect(await send({ "x-forwarded-proto": "https" }, "http://pizza.example")).toBe(200);
      expect(await send(LOCAL)).toBe(200);
    });

    it.each(["desktop", "off"] as const)("is refused with key storage set to %s", async (keyStorage) => {
      const target = buildApp(host, { keyStorage });
      const res = await put("anthropic", { method: "api-key", values: { apiKey: KEY } }, LOCAL, target);
      expect(res.status).toBe(400);
      const listed = (await (await target.request("/providers")).json()) as {
        providers: Array<{ acceptsKeys: boolean }>;
      };
      expect(listed.providers.every((p) => !p.acceptsKeys)).toBe(true);
    });
  });

  it("accepts an env-reference secret value", async () => {
    const res = await put("anthropic", {
      method: "api-key",
      values: { apiKey: "${ANTHROPIC_API_KEY}" },
    });
    expect(res.status).toBe(200);
    expect(host.providerConfigs.getConfig("anthropic")?.values.apiKey).toBe("${ANTHROPIC_API_KEY}");
  });

  it("saves a blank key for a custom OpenAI endpoint", async () => {
    const res = await put("openai", {
      method: "api-key",
      values: { apiKey: "", baseUrl: "http://127.0.0.1:4599/v1" },
    });

    expect(res.status).toBe(200);
    const openai = (await list()).find((p) => p.id === "openai")!;
    expect(openai.config).toMatchObject({
      method: "api-key",
      values: { apiKey: { hasValue: false }, baseUrl: "http://127.0.0.1:4599/v1" },
    });
  });

  it("still refuses a blank key without a custom endpoint", async () => {
    const res = await put("openai", { method: "api-key", values: { apiKey: "", baseUrl: "" } });

    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain("Base URL");
    expect(host.providerConfigs.getConfig("openai")).toBeUndefined();
  });

  it("the unchanged sentinel keeps the stored secret", async () => {
    await put("anthropic", { method: "api-key", values: { apiKey: "${ANTHROPIC_API_KEY}" } });
    await put("anthropic", { method: "api-key", values: { apiKey: "__unchanged__" } });
    const anthropic = (await list()).find((p) => p.id === "anthropic")!;
    expect(anthropic.config?.values.apiKey).toEqual({
      hasValue: true,
      available: false,
    });
    expect(host.providerConfigs.getConfig("anthropic")?.values.apiKey).toBe("${ANTHROPIC_API_KEY}");
  });

  it("DELETE forgets a provider's config", async () => {
    await put("anthropic", { method: "api-key", values: { apiKey: "${ANTHROPIC_API_KEY}" } });
    const del = await app.request("/providers/anthropic", { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await list()).find((p) => p.id === "anthropic")!.config).toBeUndefined();
  });

  it("DELETE stops the live provider using its removed credentials", async () => {
    vi.stubEnv("PROBE_KEY", "sk-synthetic");
    await put("anthropic", { method: "api-key", values: { apiKey: "${PROBE_KEY}" } });
    await expect(host.agentFor("anthropic:claude-test")).resolves.toBeDefined();

    expect((await app.request("/providers/anthropic", { method: "DELETE" })).status).toBe(200);

    await expect(host.agentFor("anthropic:claude-test")).rejects.toThrow();
    expect(host.providerConfigs.getConfig("anthropic")).toBeUndefined();
  });

  it("DELETE of the default model's provider leaves the host usable", async () => {
    vi.stubEnv("PROBE_KEY", "sk-synthetic");
    await put("anthropic", { method: "api-key", values: { apiKey: "${PROBE_KEY}" } });
    const { graphs } = host as unknown as { graphs: { validateModel(id: string): Promise<unknown> } };
    vi.spyOn(graphs, "validateModel").mockResolvedValue({ available: true });
    await host.setDefaultModel("anthropic:claude-test");

    expect((await app.request("/providers/anthropic", { method: "DELETE" })).status).toBe(200);

    expect(host.providerConfigs.getDefaultModel()).toBe("anthropic:claude-test");
    await expect(host.reloadSettings()).resolves.toBeUndefined();
  });

  it("404s an unknown provider on PUT", async () => {
    const res = await put("nope", { method: "x", values: {} });
    expect(res.status).toBe(404);
  });

  it("400s a malformed body", async () => {
    const res = await put("anthropic", { method: 123 });
    expect(res.status).toBe(400);
  });

  it("gets and sets the default model", async () => {
    const before = await app.request("/providers/default");
    expect((await before.json()) as { default: null }).toEqual({ default: null });

    const set = await app.request("/providers/default", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ default: "anthropic:claude-sonnet-5" }),
    });
    expect(((await set.json()) as { default: string }).default).toBe("anthropic:claude-sonnet-5");

    const after = await app.request("/providers/default");
    expect(((await after.json()) as { default: string }).default).toBe("anthropic:claude-sonnet-5");
  });

  const setDefault = (model: string | null) =>
    app.request("/providers/default", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ default: model }),
    });

  it("re-points the live default without a restart", async () => {
    host.providerConfigs.setAutomaticModel("anthropic:claude-sonnet-5");
    const res = await setDefault("anthropic:claude-opus-5");
    expect(res.status).toBe(200);
    expect(host.modelId).toBe("anthropic:claude-opus-5");
    const status = (await (await app.request("/status")).json()) as { model: string };
    expect(status.model).toBe("anthropic:claude-opus-5");
    const models = (await (await app.request("/models")).json()) as {
      default: string;
      automatic: string | null;
    };
    expect(models.default).toBe("anthropic:claude-opus-5");
    expect(models.automatic).toBe("anthropic:claude-sonnet-5");
    const agent = await host.agentFor(undefined);
    expect(agent).toBe(await host.agentFor(undefined));
  });

  it("keeps rebuilding graphs while the default model's provider has no credentials", async () => {
    expect((await setDefault("anthropic:claude-opus-5")).status).toBe(200);

    await expect(host.reloadSettings()).resolves.toBeUndefined();
    expect((await put("ollama", { method: "local", values: {} })).status).toBe(200);
  });

  it("does not adopt a default whose graph fails to build", async () => {
    const priorModel = host.modelId;
    vi.spyOn(host.settings, "get").mockImplementation(() => {
      throw new Error("settings unreadable");
    });
    const res = await setDefault("anthropic:claude-opus-5");
    vi.mocked(host.settings.get).mockRestore();

    expect(res.status).toBe(400);
    expect(host.modelId).toBe(priorModel);
    expect(host.providerConfigs.getDefaultModel()).toBeUndefined();
  });

  it("rejects an unknown default and leaves the live default unchanged", async () => {
    const priorModel = host.modelId;
    const res = await setDefault("ghost:does-not-exist");
    expect(res.status).toBe(400);
    expect(host.modelId).toBe(priorModel);
    expect(host.providerConfigs.getDefaultModel()).toBeUndefined();
  });

  it("does not persist a provider config whose live apply fails", async () => {
    vi.spyOn(host, "configureProvider").mockRejectedValueOnce(new Error("cannot build model"));
    const res = await put("anthropic", { method: "api-key", values: { apiKey: "${ANTHROPIC_API_KEY}" } });
    expect(res.status).toBe(400);
    expect(host.providerConfigs.getConfig("anthropic")).toBeUndefined();
  });
});
