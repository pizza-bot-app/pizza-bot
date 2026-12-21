import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { AgentView } from "./AgentView.js";
import type { AgentNotesSource } from "./AgentNotes.js";

const agent: AgentCatalogEntryInfo = {
  id: "research",
  name: "Research",
  description: "Finds sources.",
  source: "user",
  declaredTools: ["builtin:task"],
  skills: [],
  interruptOn: {},
  enabled: true,
  status: "ready",
  mcpDependencies: [],
};

function render(onMessage?: () => void, memory?: AgentNotesSource): string {
  return renderToStaticMarkup(
    <AgentView
      agent={agent}
      definition={null}
      tools={{ builtins: [{ ref: "builtin:task", name: "task" }], servers: [] }}
      models={{ models: [] }}
      skills={{ skills: [] } as never}
      visualState="active"
      statusLabel="Ready"
      onEdit={vi.fn()}
      {...(onMessage ? { onMessage } : {})}
      {...(memory ? { memory } : {})}
    />,
  );
}

describe("AgentView", () => {
  it("offers to message the agent when the host can open its conversation", () => {
    expect(render(vi.fn())).toContain("Message");
    expect(render()).not.toContain("Message");
  });

  it("shows the agent's notes only when the host can load them", () => {
    const memory = { load: vi.fn(), save: vi.fn() } as unknown as AgentNotesSource;
    expect(render(undefined, memory)).toContain("Agent notes");
    expect(render()).not.toContain("Agent notes");
  });

  it("shows a linked agent as read-only with an Unlink action", () => {
    const html = renderToStaticMarkup(
      <AgentView
        agent={{ ...agent, linked: true, linkTarget: "/src/research.md" }}
        definition={null}
        tools={{ builtins: [], servers: [] }}
        models={{ models: [] }}
        skills={{ skills: [] } as never}
        visualState="active"
        statusLabel="Ready"
        onEdit={vi.fn()}
        onUnlink={vi.fn()}
      />,
    );
    expect(html).toContain("Linked from /src/research.md");
    expect(html).toContain("Unlink");
    expect(html).not.toContain(">Edit<");
  });

  it("names the delegation grant", () => {
    expect(render()).toContain("task");
  });
});
