import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MasterDetailLayout } from "./MasterDetailLayout.js";

describe("MasterDetailLayout", () => {
  it("wraps detail content in a scroll container by default", () => {
    const html = renderToStaticMarkup(
      <MasterDetailLayout
        header={<header id="hdr" />}
        list={<div id="lst" />}
        detail={<div id="dtl" />}
        detailOpen={false}
        canSwipeBack={false}
        onBack={vi.fn()}
      />,
    );
    expect(html).toContain("module master-detail");
    expect(html).toContain("master-detail-scroll");
    expect(html).toContain('id="hdr"');
    expect(html).toContain('id="lst"');
    expect(html).toContain('id="dtl"');
  });

  it("renders a custom detail tag without a scroll wrapper when detailScroll is false", () => {
    const html = renderToStaticMarkup(
      <MasterDetailLayout
        className="inbox-module"
        detailAs="main"
        detailClassName="content"
        detailScroll={false}
        header={<header />}
        list={<div />}
        detail={<div id="pane" />}
        detailOpen={true}
        canSwipeBack={true}
        onBack={vi.fn()}
      />,
    );
    expect(html).toContain('<main class="master-detail-detail content">');
    expect(html).not.toContain("master-detail-scroll");
  });
});
