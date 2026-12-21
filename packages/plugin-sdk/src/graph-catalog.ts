/** Loads plugin-shipped graph specs, keyed by their qualified `<plugin>/<local-id>`. */
import { readFile } from "node:fs/promises";
import { GRAPH_ID_PATTERN, parseGraphRef, parseGraphSpec, type GraphSpec } from "@pizza-bot/core";
import type { ContributionRegistry } from "./registry.js";

export interface PluginGraphEntry {
  pluginName: string;
  localId: string;
  /** `spec.id` is the qualified id, so it names the graph the way triggers and threads do. */
  spec: GraphSpec;
}

export type PluginGraphCatalog = Map<string, PluginGraphEntry>;

/** Invalid plugin graphs are logged and skipped without blocking their siblings. */
export async function loadGraphCatalog(
  registry: ContributionRegistry,
  log: (msg: string) => void = () => {},
): Promise<PluginGraphCatalog> {
  const catalog: PluginGraphCatalog = new Map();
  for (const [id, contribution] of registry.graphs) {
    try {
      const localId = id.slice(contribution.pluginName.length + 1);
      if (!GRAPH_ID_PATTERN.test(localId)) {
        throw new Error("the file name must be lowercase letters, digits, - or _");
      }
      if (parseGraphRef(id)?.source !== "plugin") throw new Error("the qualified id is too long");
      const spec = parsePluginGraph(localId, await readFile(contribution.value, "utf8"));
      catalog.set(id, { pluginName: contribution.pluginName, localId, spec: { ...spec, id } });
      log(`graph "${id}" from plugin "${contribution.pluginName}"`);
    } catch (err) {
      log(`skipping graph "${id}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return catalog;
}

function parsePluginGraph(localId: string, text: string): GraphSpec {
  let raw: unknown;
  try {
    // Windows PowerShell 5.1 writes UTF-8 with a byte-order mark, which JSON.parse rejects.
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`invalid JSON: ${(error as Error).message}`, { cause: error });
  }
  const parsed = parseGraphSpec(raw && typeof raw === "object" && !Array.isArray(raw) ? { id: localId, ...raw } : raw);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  if (parsed.spec.id !== localId) throw new Error(`id "${parsed.spec.id}" does not match the file name`);
  return parsed.spec;
}
