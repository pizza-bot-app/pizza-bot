import type { McpServerRow } from "@/api-client";
import { Bot, LockKeyhole, Plus } from "lucide-react";
import { ProvenanceBadge } from "../ProvenanceBadge.js";

export function McpDependents({
  agents,
  onCreateAgent,
}: {
  agents: McpServerRow["dependentAgents"];
  /** Opens a new agent with this server's tools granted. */
  onCreateAgent?: () => void;
}) {
  return (
    <section className="resource-card-section mcp-dependents">
      <h3 className="resource-card-section-title">
        <Bot size={14} /> Required by agents
      </h3>
      {agents.length === 0 ? (
        <>
          <p className="resource-card-empty">
            No agent uses this server’s tools yet. The assistant calls MCP tools only through an agent
            that lists them, so add one to put this server to work.
          </p>
          {onCreateAgent && (
            <button type="button" className="btn-secondary mcp-dependents-create" onClick={onCreateAgent}>
              <Plus size={14} /> Create an agent with these tools
            </button>
          )}
        </>
      ) : (
        <ul className="mcp-dependent-list">
          {agents.map((agent) => (
            <li key={agent.id} className="mcp-dependent-row">
              <span className="mcp-dependent-name">
                {agent.enabled && <LockKeyhole size={12} aria-label="Prevents disabling this server" />}
                {agent.name}
              </span>
              <span className="mcp-dependent-meta">
                <span>{agent.enabled ? "Enabled" : "Disabled"}</span>
                <ProvenanceBadge provenance={agent.source} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
