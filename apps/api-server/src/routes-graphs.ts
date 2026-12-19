import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { parseGraphSpec } from "@pizza-bot/core";
import { redactDiagnosticText } from "@pizza-bot/logging";
import type { AgentHost } from "./agent-host.js";
import { readJsonObject } from "./request-body.js";

export function graphRoutes(host: AgentHost): Hono {
  const app = new Hono();

  app.get("/graphs", async (c) => c.json(await host.graphRegistry.list()));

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

  app.get("/graphs/:id", async (c) => {
    const spec = await host.graphRegistry.get(c.req.param("id"));
    return spec ? c.json(spec) : c.json({ error: "not_found" }, 404);
  });

  app.put("/graphs/:id", async (c) => {
    const id = c.req.param("id");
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
    const targetedBy = host.triggers.list().filter((t) => t.graphId === id).map((t) => t.id);
    if (targetedBy.length > 0) {
      return c.json({ error: "in_use", detail: `triggers ${targetedBy.join(", ")} run this graph` }, 409);
    }
    // A run that never pinned a spec resolves its state through this one.
    const runs = host.threadStore.listByGraph(id).length;
    if (runs > 0) {
      const detail = runs === 1
        ? "1 run of this graph still exists; delete it first"
        : `${runs} runs of this graph still exist; delete them first`;
      return c.json({ error: "in_use", detail }, 409);
    }
    const deleted = await host.graphRegistry.delete(id);
    return deleted
      ? c.json({ deleted: true })
      : c.json({ error: "not_found" }, 404);
  });

  app.get("/graphs/:id/runs", (c) => {
    const id = c.req.param("id");
    return c.json(host.threadStore.listByGraph(id));
  });

  app.get("/threads/:thread_id/graph", async (c) => {
    const spec = await host.threadGraphSpec(c.req.param("thread_id"));
    return spec ? c.json(spec) : c.json({ error: "not_found" }, 404);
  });

  app.post("/graphs/:id/runs", async (c) => {
    const id = c.req.param("id");
    if (!(await host.graphRegistry.get(id))) return c.json({ error: "not_found" }, 404);
    const body = (await readJsonObject(c)) as { input?: unknown };
    const input = body.input ?? {};
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return c.json({ error: "invalid", detail: ["input must be an object"] }, 400);
    }
    const threadId = `thread_graph_${randomUUID()}`;
    const { runId } = host.protocolRuns.start(
      threadId,
      { graphInput: input as Record<string, unknown> },
      { configurable: { graph_id: id } },
    );
    return c.json({ thread_id: threadId, run_id: runId }, 201);
  });

  return app;
}
