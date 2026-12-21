import { GRAPH_ID_PATTERN, parseGraphRef, parseGraphSpec, type GraphSpec, type ListedGraph } from "@pizza-bot/core";

export interface GraphTextCheck {
  spec: GraphSpec | null;
  errors: string[];
}

/** Validates editor text as the server will, plus the id rules only the editor knows. */
export function checkGraphText(
  text: string,
  { fixedId, takenIds }: { fixedId?: string; takenIds: ReadonlySet<string> },
): GraphTextCheck {
  if (!text.trim()) return { spec: null, errors: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { spec: null, errors: [`Not valid JSON: ${(error as Error).message}`] };
  }
  const parsed = parseGraphSpec(raw);
  if (!parsed.ok) return { spec: null, errors: parsed.errors };
  const { spec } = parsed;
  // The id names the file, so changing it would save a copy instead of editing.
  if (fixedId !== undefined && spec.id !== fixedId) {
    return { spec: null, errors: [`id must stay "${fixedId}"`] };
  }
  if (fixedId === undefined && takenIds.has(spec.id)) {
    return { spec: null, errors: [`a graph with id "${spec.id}" already exists`] };
  }
  return { spec, errors: [] };
}

export function formatGraphJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The spec alone, without the provenance the listing adds, so the editor shows and saves only the file. */
export function graphSpecOf(graph: ListedGraph | GraphSpec): GraphSpec {
  const { source: _source, pluginName: _pluginName, ...spec } = graph as GraphSpec & {
    source?: unknown;
    pluginName?: unknown;
  };
  return spec;
}

/** An editable user copy of a graph under a free flat id. */
export function duplicateGraph(graph: ListedGraph, takenIds: ReadonlySet<string>): GraphSpec {
  const ref = parseGraphRef(graph.id);
  const base = (ref?.source === "plugin" ? ref.localId : graph.id).slice(0, 50);
  let id = base;
  for (let n = 1; takenIds.has(id) || !GRAPH_ID_PATTERN.test(id); n++) id = `${base}-copy${n > 1 ? `-${n}` : ""}`;
  return { ...graphSpecOf(graph), id, name: `${graph.name} (copy)`.slice(0, 120) };
}
