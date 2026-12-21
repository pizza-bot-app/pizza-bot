import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SkillCatalogEntryInfo } from "@/api-client";
import { AgentNamesContext } from "../agent-names.js";
import { IgnoredToolGrantsNotice, SkillView } from "./SkillView.js";
import { skillUnlinkAction } from "./skill-actions.js";

const skill: SkillCatalogEntryInfo = {
  id: "calendar",
  name: "Calendar",
  description: "Schedules.",
  source: "plugin",
  enabled: true,
};

function findButton(node: ReactNode): ReactElement<{ onClick: () => void }> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButton(child);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return undefined;
  if (node.type === "button") return node as ReactElement<{ onClick: () => void }>;
  return findButton(node.props.children);
}

function render(entry: SkillCatalogEntryInfo, onCreateAgent?: () => void): string {
  const onUnlink = skillUnlinkAction(entry, vi.fn(), vi.fn());
  return renderToStaticMarkup(
    <AgentNamesContext.Provider value={new Map([["google-workspace", "Google Workspace"]])}>
      <SkillView
        skill={entry}
        bundle={null}
        visualState="active"
        statusLabel="Enabled"
        onEdit={vi.fn()}
        onUnlink={onUnlink}
        {...(onCreateAgent ? { onCreateAgent } : {})}
      />
    </AgentNamesContext.Provider>,
  );
}

const custom: SkillCatalogEntryInfo = { ...skill, id: "shared", name: "Shared", source: "user" };
const linked: SkillCatalogEntryInfo = { ...custom, linked: true, linkTarget: "/repos/skills/shared" };

describe("SkillView", () => {
  it("names the agents that mount the skill", () => {
    expect(render({ ...skill, usedBy: ["google-workspace"] })).toContain(">Google Workspace<");
  });

  it("says Pizza Bot reads an unclaimed skill directly", () => {
    expect(render(skill)).toContain("Pizza Bot reads it directly");
  });

  it("offers Edit for an ordinary custom skill", () => {
    expect(render(custom)).toContain("Edit</button>");
  });

  it("offers Unlink instead of Edit for a linked user skill and names its source folder", () => {
    const html = render(linked);
    expect(html).not.toContain("Edit</button>");
    expect(html).toContain("Unlink</button>");
    expect(html).toContain("Linked from /repos/skills/shared; edit it at the source");
  });

  it("explains how to move tool grants a linked skill still declares", () => {
    const html = render({
      ...linked,
      ignoredToolGrants: {
        keys: ["tools", "interruptOn"],
        tools: ["mcp:gmail:*", "mcp:gmail:list_labels"],
        interruptOn: ["mcp:gmail:send_email"],
      },
    });
    expect(html).toContain("These tool grants are ignored.");
    expect(html).toContain("<code>tools</code></span><span> and <code>interruptOn</code>");
    expect(html).toContain("Add them to an agent that mounts “Shared”, then remove them from the source SKILL.md in /repos/skills/shared.");
    expect(html).toMatch(/<code>mcp:gmail:\*<\/code><\/span>/);
    expect(html).toMatch(/<code>mcp:gmail:list_labels<\/code><\/span>/);
    expect(html).toContain("<code>mcp:gmail:send_email</code><span class=\"skill-grant-asks\">asks first</span>");
  });

  it("offers to create an agent with the grants when the skill has refs to move", () => {
    const grants = { keys: ["tools" as const], tools: ["mcp:gmail:*"], interruptOn: [] };
    expect(render({ ...custom, ignoredToolGrants: grants }, vi.fn())).toContain("Create agent with these grants</button>");
    expect(render({ ...custom, ignoredToolGrants: grants })).not.toContain("Create agent with these grants");
    expect(
      render({ ...custom, ignoredToolGrants: { keys: ["mcp"], tools: [], interruptOn: [] } }, vi.fn()),
    ).not.toContain("Create agent with these grants");
  });

  it("seeds the new agent with the skill mounted, its grants declared, and its asking refs as approval rules", () => {
    const onCreateAgent = vi.fn();
    const button = findButton(
      IgnoredToolGrantsNotice({
        skill: { ...custom, description: "Shares files." },
        grants: {
          keys: ["tools", "interruptOn"],
          tools: ["mcp:gmail:*", "mcp:gmail:send_email"],
          interruptOn: ["mcp:gmail:send_email", "mcp:drive:delete"],
        },
        onCreateAgent,
      }),
    );
    button!.props.onClick();
    expect(onCreateAgent).toHaveBeenCalledWith({
      name: "Shared",
      description: "Shares files.",
      declaredTools: ["mcp:gmail:*", "mcp:gmail:send_email", "mcp:drive:delete"],
      interruptOn: {
        "mcp:gmail:send_email": { allowedDecisions: ["approve", "edit", "reject"] },
        "mcp:drive:delete": { allowedDecisions: ["approve", "edit", "reject"] },
      },
      skills: ["shared"],
    });
  });

  it("tells the user to remove legacy keys that grant nothing", () => {
    const html = render({ ...linked, ignoredToolGrants: { keys: ["mcp"], tools: [], interruptOn: [] } });
    expect(html).not.toContain("These tool grants are ignored.");
    expect(html).toContain("<code>mcp</code></span>, which grants nothing.");
    expect(html).toContain("you can remove this key from the source SKILL.md in /repos/skills/shared.");
    expect(html).not.toContain("resource-chip-list");
  });

  it("shows no grant notice for a skill that declares none", () => {
    expect(render(linked)).not.toContain("tool grants are ignored");
  });

  it("offers no action for a linked built-in skill", () => {
    expect(render({ ...linked, source: "builtin" })).not.toContain("<button");
  });

  it("does not offer Unlink for an ordinary custom skill", () => {
    expect(skillUnlinkAction(custom, vi.fn(), vi.fn())).toBeUndefined();
  });

  it("confirms that only the link is removed, then deletes it", async () => {
    const onDelete = vi.fn(async () => true);
    const confirmAction = vi.fn(async (_message: string, action: () => Promise<unknown>) => {
      await action();
    });

    skillUnlinkAction(linked, confirmAction, onDelete)!();

    expect(confirmAction).toHaveBeenCalledWith(
      "Unlink “Shared”? Only the link is removed; the linked folder stays in place.",
      expect.any(Function),
      expect.objectContaining({ title: "Unlink skill?", confirmLabel: "Unlink", destructive: true }),
    );
    await vi.waitFor(() => expect(onDelete).toHaveBeenCalledWith("shared"));
  });
});
