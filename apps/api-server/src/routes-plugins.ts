import { Hono } from "hono";
import type { PluginLoadStatus } from "@pizza-bot/plugin-api";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import type { AgentHost } from "./agent-host.js";
import {
  MAX_PLUGIN_ARCHIVE_BYTES,
  PluginImportError,
  parsePluginArchive,
} from "./plugin-import.js";
import { limitMultipartBody } from "./request-limits.js";

export interface PluginsResponse {
  plugins: Array<{
    id: string;
    name: string;
    apiVersion: string;
    version?: string;
    displayName?: string;
    description?: string;
    author?: string;
    homepage?: string;
    status: PluginLoadStatus;
    detail?: string;
    engine?: string;
    capabilities?: {
      required: string[];
      optional: string[];
    };
    // True only for plugins installed into the writable install dir (deletable through this API).
    removable: boolean;
    // True when the plugin folder is a symlink; removing it drops only the link.
    linked: boolean;
    linkTarget?: string;
    contributions: {
      agents: number;
      skills: number;
      mcpServers: number;
      graphs: number;
    };
    materialization?: {
      state: "synced" | "stale" | "error";
      sourceRoots: string[];
      lastSyncedAt?: string;
      detail?: string;
    };
  }>;
}

async function pluginLink(root: string): Promise<{ linked: boolean; linkTarget?: string }> {
  const st = await lstat(root).catch(() => null);
  if (!st?.isSymbolicLink()) return { linked: false };
  const linkTarget = await realpath(root).catch(() => undefined);
  return linkTarget ? { linked: true, linkTarget } : { linked: true };
}

function pluginReportId(root: string): string {
  const digest = createHash("sha256")
    .update(root)
    .digest("base64url")
    .slice(0, 16);
  return `plugin_${digest}`;
}

export function pluginRoutes(host: AgentHost): Hono {
  const app = new Hono();

  app.post("/plugins/reload", async (c) => {
    await host.reloadPlugins("manual");
    return c.json({ reloaded: true });
  });

  app.post("/plugins/:name/refresh", async (c) => {
    const name = c.req.param("name");
    await host.reloadPlugins("manual");
    const materialization = host.plugins?.materializations[name];
    if (!materialization) return c.json({ error: "not_found" }, 404);
    return c.json({ name, materialization });
  });

  app.use("/plugins/import", limitMultipartBody(MAX_PLUGIN_ARCHIVE_BYTES));
  app.post("/plugins/import", async (c) => {
    if (!(await host.pluginsInstallDirectory())) {
      return c.json({ error: "plugins_disabled" }, 409);
    }

    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.json({ error: "invalid_multipart", detail: "Expected a ZIP file upload." }, 400);
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "missing_file", detail: "Select a ZIP file to import." }, 400);
    }
    if (file.size > MAX_PLUGIN_ARCHIVE_BYTES) {
      return c.json({ error: "archive_too_large", detail: "The selected ZIP file is too large." }, 413);
    }

    try {
      const plugin = await parsePluginArchive(new Uint8Array(await file.arrayBuffer()));
      if (await host.pluginIsInstalled(plugin.name)) {
        return c.json(
          { error: "already_exists", detail: `A plugin named "${plugin.name}" is already installed.` },
          409,
        );
      }
      await host.installPlugin(plugin);
      return c.json({ name: plugin.name }, 201);
    } catch (error) {
      if (error instanceof PluginImportError) {
        const status = error.code === "archive_too_large" ? 413 : 400;
        return c.json({ error: error.code, detail: error.message }, status);
      }
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        return c.json({ error: "already_exists", detail: "A plugin with that name is already installed." }, 409);
      }
      throw error;
    }
  });

  app.delete("/plugins/:name", async (c) => {
    const removed = await host.deletePlugin(c.req.param("name"));
    if (!removed) return c.json({ error: "not_found" }, 404);
    return c.json({ deleted: true });
  });

  app.get("/plugins", async (c) => {
    await host.whenReady();
    const loaded = host.plugins;

    const resp: PluginsResponse = { plugins: [] };
    if (!loaded) return c.json(resp);

    resp.plugins = await Promise.all(
      loaded.pluginReports.map(async (report) => {
        const m = report.manifest;
        const count = (entries: Iterable<{ pluginName: string }>) =>
          report.status === "loaded"
            ? [...entries].filter((entry) => entry.pluginName === report.name).length
            : 0;
        return {
          id: pluginReportId(report.root),
          name: report.name,
          apiVersion: report.apiVersion,
          status: report.status,
          ...(report.detail ? { detail: report.detail } : {}),
          ...(m?.version ? { version: m.version } : {}),
          ...(m?.displayName ? { displayName: m.displayName } : {}),
          ...(m?.description ? { description: m.description } : {}),
          ...(m?.author?.name ? { author: m.author.name } : {}),
          ...(m?.homepage ? { homepage: m.homepage } : {}),
          ...(m?.engines?.pizzaBot ? { engine: m.engines.pizzaBot } : {}),
          ...(m?.capabilities ? { capabilities: m.capabilities } : {}),
          removable: await host.pluginIsInstalled(report.name),
          ...(await pluginLink(report.root)),
          contributions: {
            agents: count(loaded.registry.agents.values()),
            skills: count(loaded.registry.skills.values()),
            mcpServers: count(loaded.registry.mcpServers.values()),
            graphs: count(loaded.graphs.values()),
          },
          ...(loaded.materializations[report.name]
            ? { materialization: loaded.materializations[report.name] }
            : {}),
        };
      }),
    );

    return c.json(resp);
  });

  return app;
}
