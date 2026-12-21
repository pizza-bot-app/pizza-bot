import { parseGraphRef, type GraphSpec, type TriggerDef } from "@pizza-bot/core";
import { describeCron } from "../../lib/cron.js";

/** Unnamed triggers fall back to describing what they do. */
export function triggerLabel(trigger: Pick<TriggerDef, "kind" | "name" | "cron">): string {
  if (trigger.name) return trigger.name;
  if (trigger.kind === "cron") return trigger.cron ? describeCron(trigger.cron) : "No expression";
  return "Inbound webhook";
}

/** A plugin graph names its plugin, since two plugins may ship graphs with the same name. */
export function graphOptionLabel(graph: Pick<GraphSpec, "id" | "name">): string {
  const ref = parseGraphRef(graph.id);
  return ref?.source === "plugin" ? `${graph.name} (${ref.pluginName} plugin)` : graph.name;
}

/** Why a trigger's saved graph is not in the loaded list. */
export function missingGraphReason(graphId: string): string {
  const ref = parseGraphRef(graphId);
  return ref?.source === "plugin"
    ? `the ${ref.pluginName} plugin that provided it is not installed or no longer ships it`
    : "it doesn’t exist";
}
