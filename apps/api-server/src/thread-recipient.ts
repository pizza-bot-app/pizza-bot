import type { AgentHost } from "./agent-host.js";

/** Why a new thread cannot be addressed to the agent; undefined when it can. */
export async function recipientProblem(
  host: AgentHost,
  agentId: string,
): Promise<{ error: string; status: 404 | 409 } | undefined> {
  if (!(await host.agentDefinition(agentId))) {
    return { error: "agent not found", status: 404 };
  }
  if ((await host.agentCatalog()).find((entry) => entry.id === agentId)?.enabled === false) {
    return { error: "that agent is turned off; turn it on in Agents first", status: 409 };
  }
  return undefined;
}
