import { Hono } from "hono";
import { PROTOCOL_VERSION } from "@pizza-bot/core";
import type { AgentHost } from "./agent-host.js";
import { readJsonObject } from "./request-body.js";

interface McpServerStatus {
  name: string;
  status: "loading" | "retrying" | "loaded" | "error" | "crashed" | "disabled";
  toolCount: number;
  crashedAt?: string;
  detail?: string;
  stderrTail?: string[];
}

interface InferenceProviderStatus {
  name: string;
  label: string;
  status: "connected" | "unavailable";
  modelCount: number;
  decisionModelCount: number;
}

export function statusRoutes(host: AgentHost): Hono {
  const app = new Hono();

  app.get("/status", async (c) => {
    await host.whenReady();
    const [rows, providerRows, catalog, decisionModels] = await Promise.all([
      host.listMcpServers(),
      host.listProviders(),
      host.listModelCatalog(),
      host.listDecisionModels(),
    ]);
    const health = host.mcpHealthSnapshot();
    const servers: McpServerStatus[] = rows.map((row) => ({
      name: row.id,
      status: row.status === "connected" ? "loaded" : row.status,
      toolCount: row.toolCount,
      ...(row.crashedAt ? { crashedAt: row.crashedAt } : {}),
      ...(row.detail ? { detail: row.detail } : {}),
      ...(health[row.id]?.stderrTail ? { stderrTail: health[row.id]!.stderrTail } : {}),
    }));

    const loaded = servers.filter((s) => s.status === "loaded").length;
    const disabled = servers.filter((s) => s.status === "disabled").length;
    const total = servers.length - disabled;
    const modelCounts = countByProvider(catalog.models);
    const decisionModelCounts = countByProvider(decisionModels);
    const providers: InferenceProviderStatus[] = providerRows.map((provider) => {
      const modelCount = modelCounts.get(provider.id) ?? 0;
      const decisionModelCount = decisionModelCounts.get(provider.id) ?? 0;
      const configured =
        provider.availableWithoutConfig ||
        host.providerConfigs.getConfig(provider.id) !== undefined;
      return {
        name: provider.id,
        label: provider.label,
        // A server running only a decision model is reachable, though it cannot chat.
        status: configured && modelCount + decisionModelCount > 0 ? "connected" : "unavailable",
        modelCount,
        decisionModelCount,
      };
    });
    const connectedProviders = providers.filter(
      (provider) => provider.status === "connected",
    ).length;
    const chatAvailable = providers.some(
      (provider) => provider.status === "connected" && provider.modelCount > 0,
    );

    const contextWindow = await host.contextWindow();

    return c.json({
      protocolVersion: PROTOCOL_VERSION,
      model: host.modelId,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(contextWindow ? { contextWindow } : {}),
      inference: {
        available: chatAvailable,
        setupRequired: catalog.models.length === 0 && !host.modelPinned,
        modelChosen: host.modelPinned || host.providerConfigs.getDefaultModel() !== undefined,
        // The automatic model is recorded at startup, so one that appeared later shows only in its conversations.
        modelSeen:
          host.providerConfigs.getAutomaticModel() !== undefined || host.threadStore.list(1).length > 0,
        connected: connectedProviders,
        total: providers.length,
        providers,
      },
      mcp: {
        available: total > 0 && loaded === total,
        loaded,
        total,
        disabled,
        servers,
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/models", async (c) => {
    const refresh = c.req.query("refresh") === "true";
    const [catalog, providerRows] = await Promise.all([
      host.listModelCatalog(refresh),
      host.listProviders(),
    ]);
    return c.json({
      models: catalog.models,
      providers: catalog.providers,
      providerLabels: Object.fromEntries(providerRows.map((provider) => [provider.id, provider.label])),
      default: host.modelId,
      automatic: host.providerConfigs.getAutomaticModel() ?? null,
    });
  });

  app.post("/models/test", async (c) => {
    const { model } = (await readJsonObject(c)) as { model?: unknown };
    if (typeof model !== "string" || !model) {
      return c.json({ error: "Body must be { model: string }." }, 400);
    }
    return c.json(await host.testModel(model, c.req.raw.signal));
  });

  return app;
}

function countByProvider(models: readonly { provider: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
  return counts;
}
