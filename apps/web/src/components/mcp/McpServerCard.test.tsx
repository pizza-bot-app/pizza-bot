import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { McpServerRow } from "@/api-client";
import { McpServerCard, mcpStatusLabel } from "./McpServerCard.js";

function server(overrides: Partial<McpServerRow> = {}): McpServerRow {
  return {
    id: "outlook",
    source: "user",
    entry: { command: "npx", args: ["-y", "outlook-mcp"] },
    enabled: true,
    status: "connected",
    toolCount: 12,
    dependentAgents: [],
    ...overrides,
  };
}

describe("McpServerCard", () => {
  it("renders a read-only view with no destructive actions", () => {
    const html = renderToStaticMarkup(
      <McpServerCard server={server()} dependents={<div id="dependents" />} />,
    );
    expect(html).toMatch(/<\/header>[\s\S]*id="dependents"/);
    expect(html).not.toContain("<footer");
    expect(html).not.toContain("Delete");
    expect(html).toContain('class="provenance-badge user"');
  });

  it("renders the header action inside the header", () => {
    const html = renderToStaticMarkup(
      <McpServerCard server={server({ source: "plugin" })} headerAction={<a id="managed" />} />,
    );
    expect(html).toMatch(/<header[^>]*>(?:(?!<\/header>)[\s\S])*id="managed"[\s\S]*<\/header>/);
  });

  it("renders provenance inside the header when provided", () => {
    const html = renderToStaticMarkup(
      <McpServerCard
        server={server({ source: "plugin", pluginName: "outlook-suite" })}
        provenance={<span id="plugin-provenance">from plugin outlook-suite</span>}
      />,
    );
    expect(html).toContain('class="provenance-badge plugin"');
    expect(html).toMatch(/<header[^>]*>(?:(?!<\/header>)[\s\S])*id="plugin-provenance"[\s\S]*<\/header>/);
  });

  it("renders the load-error slot above the enablement control", () => {
    const html = renderToStaticMarkup(
      <McpServerCard
        server={server()}
        loadError={<div id="load-error" />}
        enablement={<div id="enablement" />}
      />,
    );
    expect(html.indexOf('id="load-error"')).toBeLessThan(html.indexOf('id="enablement"'));
  });
});

describe("mcpStatusLabel", () => {
  it("distinguishes connecting, failed and crashed instead of a generic 'not connected'", () => {
    expect(mcpStatusLabel(server({ status: "loading" }))).toBe("Connecting…");
    expect(mcpStatusLabel(server({ status: "retrying" }))).toBe("Connecting…");
    expect(mcpStatusLabel(server({ status: "error" }))).toBe("Failed to connect");
    expect(mcpStatusLabel(server({ status: "crashed" }))).toBe("Crashed");
    expect(mcpStatusLabel(server({ status: "connected", toolCount: 1 }))).toBe("Connected · 1 tool");
    expect(mcpStatusLabel(server({ enabled: false }))).toBe("Disabled");
  });
});
