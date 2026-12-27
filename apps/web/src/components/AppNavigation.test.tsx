import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppNavigation, navigationLayout } from "./AppNavigation.js";

const views = (destinations: ReadonlyArray<{ view: string }>) => destinations.map((destination) => destination.view);

describe("navigationLayout", () => {
  it("orders the rail by how often each destination is used, with utilities last", () => {
    const layout = navigationLayout(true);
    expect(views(layout.desktopDestinations)).toEqual([
      "inbox",
      "todos",
      "routines",
      "agents",
      "memories",
      "graphs",
      "skills",
      "mcp",
    ]);
    expect(views(layout.utilityDestinations)).toEqual(["plugins", "logs", "settings"]);
  });

  it("leaves Memories out everywhere when it is off", () => {
    const layout = navigationLayout(false);
    expect(views(layout.desktopDestinations)).not.toContain("memories");
    expect(views(layout.moreDestinations)).not.toContain("memories");
  });

  it("puts the rail's first four in the mobile bar and the rest in More, in rail order", () => {
    const layout = navigationLayout(true);
    expect(views(layout.mobileDestinations)).toEqual(["inbox", "todos", "routines", "agents"]);
    expect(views(layout.moreDestinations)).toEqual([
      "memories",
      "graphs",
      "skills",
      "mcp",
      "plugins",
      "logs",
      "settings",
    ]);
  });
});

describe("AppNavigation", () => {
  it("renders the mobile bar with its four destinations and More", () => {
    const html = renderToStaticMarkup(<AppNavigation view="inbox" enableMemories={false} onViewChange={vi.fn()} />);
    const start = html.indexOf('<nav class="mobile-nav"');
    const bar = html.slice(start, html.indexOf("</nav>", start));
    expect([...bar.matchAll(/<span>([^<]+)<\/span>/g)].map((match) => match[1])).toEqual([
      "Inbox",
      "Todos",
      "Routines",
      "Agents",
      "More",
    ]);
  });
});
