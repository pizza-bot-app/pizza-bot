import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DetailHeader } from "./DetailHeader.js";

describe("DetailHeader", () => {
  it("renders a mobile-only header with the back destination label by default", () => {
    const html = renderToStaticMarkup(
      <DetailHeader backLabel="Skills" onBack={vi.fn()} />,
    );
    expect(html).toContain("detail-header-mobile");
    expect(html).not.toContain("detail-header-inline");
    expect(html).toContain("detail-header-back");
    expect(html).toContain(">Skills</span>");
  });

  it("supports inline sticky mode and optional header actions", () => {
    const html = renderToStaticMarkup(
      <DetailHeader
        inline
        backLabel="Agents"
        onBack={vi.fn()}
        actions={<span id="extra" />}
      />,
    );
    expect(html).toContain("detail-header-inline");
    expect(html).toContain(">Agents</span>");
    expect(html).toContain('id="extra"');
  });
});
