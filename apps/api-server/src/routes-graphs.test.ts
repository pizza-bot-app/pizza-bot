import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GraphSpec, RunInput } from "@pizza-bot/core";
import { openAppDatabase, type AppDatabase } from "@pizza-bot/storage";
import { graphRoutes } from "./routes-graphs.js";
import { GraphRegistry } from "./graph-registry.js";
import { GraphCatalog } from "./graph-catalog.js";
import type { PluginGraphCatalog } from "@pizza-bot/plugin-sdk";
import type { AgentHost } from "./agent-host.js";
import type { StartRunOptions } from "./run-manager.js";

const dirs: string[] = [];
const dbs: AppDatabase[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const spec = {
  version: 1 as const,
  name: "Digest",
  nodes: [{ id: "greet", type: "transform", set: { text: "hi {{input.who}}" } }],
  edges: [{ from: "start", to: "greet" }, { from: "greet", to: "end" }],
};

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pizza-graphs-"));
  dirs.push(dir);
  const db = openAppDatabase(":memory:");
  dbs.push(db);
  const starts: Array<{ threadId: string; input: RunInput; opts?: StartRunOptions }> = [];
  const graphRegistry = new GraphRegistry(path.join(dir, "graphs"));
  const pluginGraphs: PluginGraphCatalog = new Map();
  const host = {
    graphRegistry,
    graphCatalog: new GraphCatalog(graphRegistry, async () => pluginGraphs),
    triggers: db.triggers,
    threadStore: db.threadStore,
    runs: {
      start(threadId: string, input: RunInput, opts?: StartRunOptions) {
        starts.push({ threadId, input, ...(opts ? { opts } : {}) });
        return { run_id: "run_1", thread_id: threadId };
      },
    },
  } as unknown as AgentHost;
  return { app: graphRoutes(host), host, starts, dir, pluginGraphs };
}

const put = (body: unknown) => ({
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("graph routes", () => {
  it("stores a valid spec under the URL id, lists it, and reports invalid files", async () => {
    const { app, dir } = setup();
    const saved = await app.request("/graphs/digest", put({ ...spec, id: "ignored" }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ id: "digest", name: "Digest" });
    fs.writeFileSync(path.join(dir, "graphs", "broken.json"), "{");

    const listing = (await (await app.request("/graphs")).json()) as {
      graphs: Array<{ id: string }>;
      invalid: Array<{ file: string }>;
    };
    expect(listing.graphs.map((g) => g.id)).toEqual(["digest"]);
    expect(listing.invalid.map((i) => i.file)).toEqual(["broken.json"]);
  });

  it("rejects invalid specs and ids that are not safe file names", async () => {
    const { app } = setup();
    const invalid = await app.request("/graphs/digest", put({ ...spec, edges: [] }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ detail: expect.arrayContaining(["no edge leaves start"]) });
    expect((await app.request("/graphs/..%2Fescape", put(spec))).status).toBe(400);
    expect((await app.request("/graphs/..%2Fescape")).status).toBe(404);
  });

  it("starts a manual run on a fresh thread and refuses to delete a graph a trigger still uses", async () => {
    const { app, host, starts } = setup();
    await app.request("/graphs/digest", put(spec));
    const run = await app.request("/graphs/digest/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { who: "ada" } }),
    });
    expect(run.status).toBe(201);
    expect(starts[0]).toMatchObject({
      input: { graphInput: { who: "ada" } },
      opts: { configurable: { graph_id: "digest" }, kwargs: { subgraphs: true } },
    });
    expect(starts[0]!.threadId).toMatch(/^thread_graph_/);
    expect(await run.json()).toEqual({ thread_id: starts[0]!.threadId, run_id: "run_1" });

    host.triggers.create({ id: "t", kind: "cron", cron: "0 9 * * *", graphId: "digest", enabled: true });
    expect((await app.request("/graphs/digest", { method: "DELETE" })).status).toBe(409);
    host.triggers.delete("t");

    expect((await app.request("/graphs/digest", { method: "DELETE" })).status).toBe(200);
    expect((await app.request("/graphs/digest")).status).toBe(404);
  });

  it("deletes a graph that still has runs, which keep their pinned spec", async () => {
    const { app, host } = setup();
    const saved = (await (await app.request("/graphs/digest", put(spec))).json()) as GraphSpec;
    host.threadStore.create({ threadId: "thread_graph_1", graphId: "digest" });
    host.threadStore.pinGraphSpec("thread_graph_1", saved);

    expect((await app.request("/graphs/digest", { method: "DELETE" })).status).toBe(200);
    expect((await app.request("/graphs/digest")).status).toBe(404);
    expect(await (await app.request("/graphs/digest/runs")).json()).toMatchObject([{ threadId: "thread_graph_1" }]);
    expect(host.threadStore.graphSpec("thread_graph_1")).toEqual(saved);
  });

  it.each([
    ["unparseable JSON", "broken", "{"],
    ["an invalid spec", "half-done", '{"name":"Half done"}'],
    ["a file name no graph id allows", "My Graph", "{}"],
  ])("deletes a listed file holding %s", async (_label, id, content) => {
    const { app, dir } = setup();
    const file = path.join(dir, "graphs", `${id}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);

    expect((await app.request(`/graphs/${encodeURIComponent(id)}`, { method: "DELETE" })).status).toBe(200);
    expect(fs.existsSync(file)).toBe(false);
    expect((await app.request(`/graphs/${encodeURIComponent(id)}`, { method: "DELETE" })).status).toBe(404);
  });

  it("never deletes a file outside the graphs directory", async () => {
    const { app, dir } = setup();
    await app.request("/graphs/digest", put(spec));
    const outside = path.join(dir, "escape.json");
    fs.writeFileSync(outside, "{}");
    expect((await app.request("/graphs/..%2Fescape", { method: "DELETE" })).status).toBe(404);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it("lists plugin graphs with their provenance and serves them read-only under /plugins", async () => {
    const { app, host, starts, pluginGraphs } = setup();
    await app.request("/graphs/digest", put(spec));
    pluginGraphs.set("mail-tools/triage", {
      pluginName: "mail-tools",
      localId: "triage",
      spec: { ...spec, id: "mail-tools/triage", name: "Triage" } as GraphSpec,
    });

    const listing = (await (await app.request("/graphs")).json()) as { graphs: Array<Record<string, unknown>> };
    expect(listing.graphs).toEqual([
      expect.objectContaining({ id: "digest", source: "user" }),
      expect.objectContaining({ id: "mail-tools/triage", source: "plugin", pluginName: "mail-tools" }),
    ]);

    expect(await (await app.request("/plugins/mail-tools/graphs/triage")).json()).toMatchObject({
      id: "mail-tools/triage",
      name: "Triage",
    });
    expect((await app.request("/plugins/mail-tools/graphs/nope")).status).toBe(404);
    expect((await app.request("/plugins/other/graphs/triage")).status).toBe(404);

    const run = await app.request("/plugins/mail-tools/graphs/triage/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { text: "hi" } }),
    });
    expect(run.status).toBe(201);
    expect(starts[0]).toMatchObject({ opts: { configurable: { graph_id: "mail-tools/triage" } } });
    host.threadStore.create({ threadId: starts[0]!.threadId, graphId: "mail-tools/triage" });
    expect(await (await app.request("/plugins/mail-tools/graphs/triage/runs")).json()).toMatchObject([
      { threadId: starts[0]!.threadId, graphId: "mail-tools/triage" },
    ]);
    expect((await app.request("/plugins/mail-tools/graphs/nope/runs", { method: "POST" })).status).toBe(404);
  });

  it("creates a graph with POST without replacing one that holds its id", async () => {
    const { app } = setup();
    const post = (body: unknown) => ({ ...put(body), method: "POST" });
    const created = await app.request("/graphs", post({ ...spec, id: "digest" }));
    expect(created.status).toBe(201);
    const again = await app.request("/graphs", post({ ...spec, id: "digest", name: "Replacement" }));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "exists" });
    expect(await (await app.request("/graphs/digest")).json()).toMatchObject({ name: "Digest" });
    expect((await app.request("/graphs", post({ ...spec, id: "mail-tools/triage" }))).status).toBe(400);
    expect((await app.request("/graphs", post({ ...spec, id: "../escape" }))).status).toBe(400);
  });

  it("runs a plugin graph only under its plugin prefix", async () => {
    const { app, pluginGraphs, starts } = setup();
    pluginGraphs.set("mail-tools/triage", {
      pluginName: "mail-tools",
      localId: "triage",
      spec: { ...spec, id: "mail-tools/triage" } as GraphSpec,
    });
    expect((await app.request("/graphs/mail-tools%2Ftriage/runs", { method: "POST" })).status).toBe(404);
    expect((await app.request("/graphs/mail-tools%2Ftriage/runs")).status).toBe(404);
    expect(starts).toEqual([]);
  });

  it("offers no way to change a plugin graph", async () => {
    const { app, pluginGraphs } = setup();
    pluginGraphs.set("mail-tools/triage", {
      pluginName: "mail-tools",
      localId: "triage",
      spec: { ...spec, id: "mail-tools/triage" } as GraphSpec,
    });
    for (const method of ["PUT", "DELETE"]) {
      expect((await app.request("/plugins/mail-tools/graphs/triage", { method })).status).toBe(404);
    }
    const viaEncoded = await app.request("/graphs/mail-tools%2Ftriage", put(spec));
    expect(viaEncoded.status).toBe(400);
    expect(await viaEncoded.json()).toMatchObject({ error: "read_only" });
    expect((await app.request("/graphs/mail-tools%2Ftriage", { method: "DELETE" })).status).toBe(400);
    expect(pluginGraphs.has("mail-tools/triage")).toBe(true);
  });

  it("serves the spec a thread's run uses, and 404 for a thread without one", async () => {
    const { app, host } = setup();
    Object.assign(host, {
      threadGraphSpec: async (id: string) => (id === "run" ? { ...spec, id: "digest" } : undefined),
    });
    expect(await (await app.request("/threads/run/graph")).json()).toMatchObject({ id: "digest" });
    expect((await app.request("/threads/chat/graph")).status).toBe(404);
  });

  it("returns a generated draft, rejects an empty prompt, and redacts failures", async () => {
    const { host } = setup();
    const draft = { spec: { ...spec, id: "digest" }, errors: [] };
    let fail = false;
    Object.assign(host, {
      generateGraphDraft: async (prompt: string) => {
        if (fail) throw new Error("upstream failed with Authorization: Bearer sk-secret-123");
        return { ...draft, prompt };
      },
    });
    const app = graphRoutes(host);
    const post = (body: unknown) => app.request("/graphs/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const ok = await post({ prompt: "  greet someone  " });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ...draft, prompt: "greet someone" });

    expect((await post({ prompt: " " })).status).toBe(400);

    fail = true;
    const failed = await post({ prompt: "greet" });
    expect(failed.status).toBe(500);
    const payload = (await failed.json()) as { error: string; detail: string };
    expect(payload.error).toBe("generate_failed");
    expect(payload.detail).not.toContain("sk-secret-123");
  });

  it("applies declared input defaults and rejects missing required inputs on manual runs", async () => {
    const { app, starts } = setup();
    await app.request(
      "/graphs/digest",
      put({
        ...spec,
        input: {
          who: { type: "string", required: true },
          limit: { type: "number", default: 10 },
        },
      }),
    );
    const missing = await app.request("/graphs/digest/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid", detail: ["input.who is required"] });

    const ok = await app.request("/graphs/digest/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { who: "ada" } }),
    });
    expect(ok.status).toBe(201);
    expect(starts[0]?.input).toEqual({ graphInput: { who: "ada", limit: 10 } });
  });
});
