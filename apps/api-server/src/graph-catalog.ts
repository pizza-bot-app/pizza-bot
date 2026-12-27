/** Resolves a graph id to its spec: flat ids from the user registry, `<plugin>/<id>` from loaded plugins. */
import { parseGraphRef, type GraphSpec, type ListedGraph } from "@pizza-bot/core";
import type { PluginGraphCatalog } from "@pizza-bot/plugin-sdk";
import type { GraphListing, GraphRegistry } from "./graph-registry.js";

export interface GraphCatalogListing extends Omit<GraphListing, "graphs"> {
  graphs: ListedGraph[];
}

export class GraphCatalog {
  constructor(
    readonly user: GraphRegistry,
    /** Resolves once plugins have loaded, so a lookup during startup does not miss them. */
    private readonly pluginGraphs: () => Promise<PluginGraphCatalog | undefined>,
  ) {}

  async get(id: string): Promise<GraphSpec | undefined> {
    const ref = parseGraphRef(id);
    if (!ref) return undefined;
    if (ref.source === "user") return this.user.get(id);
    return (await this.pluginGraphs())?.get(id)?.spec;
  }

  async list(): Promise<GraphCatalogListing> {
    const listing = await this.user.list();
    const plugins = [...((await this.pluginGraphs())?.values() ?? [])]
      .sort((a, b) => a.spec.id.localeCompare(b.spec.id))
      .map(({ spec, pluginName }): ListedGraph => ({ ...spec, source: "plugin", pluginName }));
    return {
      graphs: [...listing.graphs.map((spec): ListedGraph => ({ ...spec, source: "user" })), ...plugins],
      invalid: listing.invalid,
    };
  }
}
