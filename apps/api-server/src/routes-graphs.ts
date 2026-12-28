import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { parseGraphRef, parseGraphSpec, pluginGraphId, prepareGraphInput } from "@pizza-bot/core";
import type { Context } from "hono";
import { redactDiagnosticText } from "@pizza-bot/logging";
import type { AgentHost } from "./agent-host.js";
import { readJsonObject } from "./request-body.js";

const READ_ONLY = {
  error: "read_only",
  detail: "Plugin graphs are read-only; duplicate one to edit it.",
};

export function graphRoutes(host: AgentHost): Hono {
  const app = new Hono();

  const startRun = async (c: Context, id: string) => {
    const spec = await host.graphCatalog.get(id);
    if (!spec) return c.json({ error: "not_found" }, 404);
    const body = (await readJsonObject(c)) as { input?: unknown };
    const input = body.input ?? {};
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return c.json({ error: "invalid", detail: ["input must be an object"] }, 400);
    }
    const prepared = prepareGraphInput(spec, input as Record<string, unknown>);
    if (!prepared.ok) {
      return c.json({ error: "invalid", detail: prepared.errors }, 400);
    }
    const threadId = `thread_graph_${randomUUID()}`;
    const { run_id } = host.runs.start(
      threadId,
      { graphInput: prepared.input },
      { configurable: { graph_id: id }, kwargs: { subgraphs: true } },
    );
    return c.json({ thread_id: threadId, run_id }, 201);
  };

  app.get("/graphs", async (c) => c.json(await host.graphCatalog.list()));

  app.post("/graphs/generate", async (c) => {
    const body = (await readJsonObject(c)) as { prompt?: unknown };
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (prompt.length === 0) return c.json({ error: "invalid", detail: "prompt is required" }, 400);
    try {
      return c.json(await host.generateGraphDraft(prompt));
    } catch (err) {
      const detail = redactDiagnosticText(err instanceof Error ? err.message : String(err));
      console.error("[graphs] generate failed:", detail);
      return c.json({ error: "generate_failed", detail }, 500);
    }
  });

  // Create-only, unlike PUT, so a copy made from a stale listing never replaces a graph.
  app.post("/graphs", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "invalid", detail: ["body must be a graph spec object"] }, 400);
    }
    const id = (body as { id?: unknown }).id;
    if (typeof id === "string" && parseGraphRef(id)?.source === "plugin") return c.json(READ_ONLY, 400);
    const parsed = parseGraphSpec(body);
    if (!parsed.ok) return c.json({ error: "invalid", detail: parsed.errors }, 400);
    if (!(await host.graphRegistry.create(parsed.spec))) {
      return c.json({ error: "exists", detail: `A graph named ${parsed.spec.id} already exists.` }, 409);
    }
    return c.json(parsed.spec, 201);
  });

  app.get("/graphs/:id", async (c) => {
    const spec = await host.graphRegistry.get(c.req.param("id"));
    return spec ? c.json(spec) : c.json({ error: "not_found" }, 404);
  });

  app.put("/graphs/:id", async (c) => {
    const id = c.req.param("id");
    if (parseGraphRef(id)?.source === "plugin") return c.json(READ_ONLY, 400);
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "invalid", detail: ["body must be a graph spec object"] }, 400);
    }
    const parsed = parseGraphSpec({ ...body, id });
    if (!parsed.ok) return c.json({ error: "invalid", detail: parsed.errors }, 400);
    await host.graphRegistry.put(parsed.spec);
    return c.json(parsed.spec);
  });

  app.delete("/graphs/:id", async (c) => {
    const id = c.req.param("id");
    if (parseGraphRef(id)?.source === "plugin") return c.json(READ_ONLY, 400);
    const targetedBy = host.triggers.list().filter((t) => t.graphId === id).map((t) => t.id);
    if (targetedBy.length > 0) {
      return c.json({ error: "in_use", detail: `triggers ${targetedBy.join(", ")} run this graph` }, 409);
    }
    // Runs keep their pinned spec, so deleting the file leaves them readable and resumable.
    const deleted = await host.graphRegistry.delete(id);
    return deleted
      ? c.json({ deleted: true })
      : c.json({ error: "not_found" }, 404);
  });

  // Plugin graphs answer only under /plugins/:plugin/graphs, so a flat route never takes a qualified id.
  const userGraph = (c: Context) => {
    const id = c.req.param("id")!;
    return parseGraphRef(id)?.source === "user" ? id : undefined;
  };

  app.get("/graphs/:id/runs", (c) => {
    const id = userGraph(c);
    return id ? c.json(host.threadStore.listByGraph(id)) : c.json({ error: "not_found" }, 404);
  });

  app.get("/threads/:thread_id/graph", async (c) => {
    const spec = await host.threadGraphSpec(c.req.param("thread_id"));
    return spec ? c.json(spec) : c.json({ error: "not_found" }, 404);
  });

  app.post("/graphs/:id/runs", (c) => {
    const id = userGraph(c);
    return id ? startRun(c, id) : c.json({ error: "not_found" }, 404);
  });

  // Plugin graphs get their own prefix so a qualified id never travels as `%2F`.
  const pluginGraph = (c: Context) => pluginGraphId(c.req.param("plugin")!, c.req.param("id")!);

  app.get("/plugins/:plugin/graphs/:id", async (c) => {
    const spec = await host.graphCatalog.get(pluginGraph(c));
    return spec ? c.json(spec) : c.json({ error: "not_found" }, 404);
  });

  app.get("/plugins/:plugin/graphs/:id/runs", (c) => c.json(host.threadStore.listByGraph(pluginGraph(c))));

  app.post("/plugins/:plugin/graphs/:id/runs", (c) => startRun(c, pluginGraph(c)));

  return app;
}
