import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppNavigation } from "./AppNavigation.js";

function labels(html: string, nav: "iconrail" | "mobile-nav"): string[] {
  const start = html.indexOf(`<nav class="${nav}"`);
  const section = html.slice(start, html.indexOf("</nav>", start));
  return [...section.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1]!).filter((label) => label !== "Primary navigation" && label !== "Pizza Bot");
}

describe("AppNavigation", () => {
  it("orders the desktop rail by how often each destination is used", () => {
    const html = renderToStaticMarkup(<AppNavigation view="inbox" enableMemories onViewChange={vi.fn()} />);
    expect(labels(html, "iconrail").slice(0, -3)).toEqual([
      "Inbox",
      "Todos",
      "Automations",
      "Agents",
      "Memories",
      "Graphs",
      "Skills",
      "MCP Servers",
    ]);
  });

  it("puts the rail's first four destinations in the mobile bar", () => {
    const html = renderToStaticMarkup(<AppNavigation view="inbox" enableMemories={false} onViewChange={vi.fn()} />);
    expect(labels(html, "mobile-nav")).toEqual(["Inbox", "Todos", "Automations", "Agents", "More destinations"]);
    expect(html).toContain("<span>Automate</span>");
  });
});
