import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DetailHeader } from "./DetailHeader.js";

describe("DetailHeader", () => {
  it("renders a mobile-only header with the back label and title by default", () => {
    const html = renderToStaticMarkup(
      <DetailHeader title="My Skill" backLabel="Back to skills" onBack={vi.fn()} />,
    );
    expect(html).toContain("detail-header-mobile");
    expect(html).not.toContain("detail-header-inline");
    expect(html).toContain('aria-label="Back to skills"');
    expect(html).toContain("My Skill");
  });

  it("supports inline sticky mode and optional header actions", () => {
    const html = renderToStaticMarkup(
      <DetailHeader
        inline
        title="Edit Agent"
        backLabel="Back to agents"
        onBack={vi.fn()}
        actions={<span id="extra" />}
      />,
    );
    expect(html).toContain("detail-header-inline");
    expect(html).toContain('id="extra"');
  });
});
