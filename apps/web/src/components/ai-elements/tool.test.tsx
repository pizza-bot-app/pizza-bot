import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ToolPart } from "./tool.js";
import { Tool, ToolHeader, ToolOutput } from "./tool.js";

function renderOutput(output: unknown): string {
  return renderToStaticMarkup(
    <ToolOutput
      output={output as ToolPart["output"]}
      errorText={undefined}
    />,
  );
}

describe("ToolOutput", () => {
  it.each([
    [0, "0"],
    [false, "false"],
  ])("renders the valid falsey result %s", (output, expected) => {
    expect(renderOutput(output)).toContain(`<div>${expected}</div>`);
  });

  it("keeps an empty-string result visible", () => {
    const html = renderOutput("");
    expect(html).toContain("Result");
    expect(html).toMatch(/<code data-slot="code-block-code"[^>]*><\/code>/);
  });

  it("omits a result only when output and error are absent", () => {
    expect(renderOutput(undefined)).toBe("");
  });
});

describe("ToolHeader", () => {
  it("humanizes namespaced and snake_case tool names while preserving the raw title", () => {
    const mcpHtml = renderToStaticMarkup(
      <Tool>
        <ToolHeader type="tool-google-workspace__search_threads" state="output-available" />
      </Tool>,
    );
    expect(mcpHtml).toContain("Google workspace · Search threads");
    expect(mcpHtml).toContain('title="google-workspace__search_threads"');

    const prefixedMcpHtml = renderToStaticMarkup(
      <Tool>
        <ToolHeader type="tool-mcp__outlook__send_email" state="output-available" />
      </Tool>,
    );
    expect(prefixedMcpHtml).toContain("Outlook · Send email");
    expect(prefixedMcpHtml).toContain('title="mcp__outlook__send_email"');

    const localHtml = renderToStaticMarkup(
      <Tool>
        <ToolHeader type="tool-list_todos" state="output-available" />
      </Tool>,
    );
    expect(localHtml).toContain("List todos");
  });
});
