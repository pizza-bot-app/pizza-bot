import { Hono } from "hono";
import type { StateHistoryOptions } from "@pizza-bot/core";
import type { AgentHost } from "./agent-host.js";
import { toProtocolState } from "./protocol-commands.js";
import { readJsonObject } from "./request-body.js";

let threadCounter = 0;
const newThreadId = () => `thread_${Date.now().toString(36)}_${threadCounter++}`;

export function langGraphRoutes(host: AgentHost): Hono {
  const app = new Hono();

  app.post("/threads", async (c) => {
    const body = (await readJsonObject(c)) as {
      thread_id?: string;
      metadata?: { folder_id?: unknown; agent_id?: unknown };
    };
    const threadId = body.thread_id ?? newThreadId();
    const folderId = body.metadata?.folder_id;
    const agentId = body.metadata?.agent_id;
    if (folderId !== undefined) {
      if (typeof folderId !== "string") {
        return c.json({ error: "metadata.folder_id must be a string" }, 400);
      }
      if (!host.folderStore.get(folderId)) {
        return c.json({ error: "folder not found" }, 404);
      }
    }
    if (agentId !== undefined) {
      if (typeof agentId !== "string") {
        return c.json({ error: "metadata.agent_id must be a string" }, 400);
      }
      if (!(await host.agentDefinition(agentId))) {
        return c.json({ error: "agent not found" }, 404);
      }
      if ((await host.agentCatalog()).find((entry) => entry.id === agentId)?.enabled === false) {
        return c.json({ error: "that agent is turned off; turn it on in Agents first" }, 409);
      }
      const existing = host.threadStore.get(threadId);
      if (existing && existing.agentId !== agentId) {
        return c.json({ error: "the thread already exists with a different agent" }, 409);
      }
    }
    if (folderId !== undefined || agentId !== undefined) {
      host.threadStore.ensure({
        threadId,
        ...(folderId !== undefined ? { folderId } : {}),
        ...(agentId !== undefined ? { agentId } : {}),
      });
    }
    const now = new Date().toISOString();
    return c.json({
      thread_id: threadId,
      status: "idle",
      metadata: {
        ...(folderId !== undefined ? { folder_id: folderId } : {}),
        ...(agentId !== undefined ? { agent_id: agentId } : {}),
      },
      created_at: now,
      updated_at: now,
    });
  });

  app.post("/threads/:thread_id/state", async (c) => {
    await host.whenReady();
    const body = await readJsonObject(c);
    const { values, as_node } = body as { values?: unknown; as_node?: string };
    const threadId = c.req.param("thread_id");
    const cp = await (await host.threadGraph(threadId)).updateState(threadId, values, as_node);
    return c.json({ checkpoint_id: cp.checkpointId, thread_id: cp.threadId });
  });

  app.get("/threads/:thread_id/history", async (c) => {
    await host.whenReady();
    return c.json(
      await collectHistory(host, c.req.param("thread_id"), { limit: DEFAULT_HISTORY_LIMIT }),
    );
  });

  // The LangGraph SDK uses POST for paginated history queries.
  app.post("/threads/:thread_id/history", async (c) => {
    await host.whenReady();
    const body = (await readJsonObject(c)) as {
      limit?: number;
      before?: { configurable?: { checkpoint_id?: string } } | string;
      checkpoint?: { checkpoint_ns?: string };
    };
    const beforeCheckpointId =
      typeof body.before === "string" ? body.before : body.before?.configurable?.checkpoint_id;
    // A scoped `checkpoint_ns` narrows history to a subagent subgraph's own
    // transcript; without it the SDK's scoped projection would seed from the
    // root thread and mirror the whole conversation into the delegation card.
    const checkpointNs = body.checkpoint?.checkpoint_ns;
    return c.json(
      await collectHistory(host, c.req.param("thread_id"), {
        limit: resolveHistoryLimit(body.limit),
        ...(beforeCheckpointId != null ? { beforeCheckpointId } : {}),
        ...(checkpointNs ? { checkpointNs } : {}),
      }),
    );
  });

  return app;
}

const DEFAULT_HISTORY_LIMIT = 10;
const MAX_HISTORY_LIMIT = 100;

// The saver interpolates the limit into the SQL text and omits `LIMIT` entirely
// for a falsy one, so anything outside `[1, MAX]` recreates the unbounded scan:
// `0` drops the clause, `1e309` yields `LIMIT NaN`, and `1e21` stringifies
// through the saver's `parseInt` to `1`.
function resolveHistoryLimit(requested: unknown): number {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested < 1) {
    return DEFAULT_HISTORY_LIMIT;
  }
  return Math.min(Math.floor(requested), MAX_HISTORY_LIMIT);
}

async function collectHistory(
  host: AgentHost,
  threadId: string,
  options: StateHistoryOptions & { limit: number },
): Promise<unknown[]> {
  const out: unknown[] = [];
  const graph = await host.threadGraph(threadId);
  for await (const s of graph.getStateHistory(threadId, options)) {
    out.push(toProtocolState(s));
    if (out.length >= options.limit) break;
  }
  return out;
}
