import type { AgentCatalogEntryInfo } from "@/api-client";
import type { SkillRemovalPresentation } from "../skills/skill-actions.js";
import type { ResourceDetailArgs } from "../ResourceModule.js";

export function agentRemovalPresentation(
  agent: Pick<AgentCatalogEntryInfo, "overrides">,
): SkillRemovalPresentation {
  if (agent.overrides) {
    const source = agent.overrides === "builtin" ? "built-in" : "plugin";
    return {
      title: "Revert agent?",
      label: `Revert to ${source}`,
      confirmLabel: "Revert",
      confirmation: `Revert this agent to the ${source} version? Your customizations will be removed.`,
      mode: "revert",
    };
  }
  return {
    title: "Delete agent?",
    label: "Delete",
    confirmLabel: "Delete",
    confirmation: "Delete this agent? This can’t be undone.",
    mode: "delete",
  };
}

/** Only a linked user agent can be unlinked; the DELETE route removes just the link. */
export function agentUnlinkAction(
  agent: Pick<AgentCatalogEntryInfo, "id" | "name" | "source" | "linked" | "overrides">,
  confirmAction: ResourceDetailArgs<unknown>["confirmAction"],
  onDelete: (id: string) => Promise<boolean>,
): (() => void) | undefined {
  if (!agent.linked || agent.source !== "user") return undefined;
  return () =>
    void confirmAction(
      `Unlink “${agent.name}”? Only the link is removed; the linked file stays in place.`,
      () => onDelete(agent.id),
      {
        title: "Unlink agent?",
        confirmLabel: "Unlink",
        destructive: true,
        preserveSelection: Boolean(agent.overrides),
        successMessage: `${agent.name} unlinked`,
      },
    );
}
