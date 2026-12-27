import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ForwardAction } from "./ForwardAction.js";

describe("ForwardAction", () => {
  it("opens a menu when there is a choice of recipient", () => {
    const html = renderToStaticMarkup(
      <ForwardAction options={[{ name: "Pizza Bot" }, { id: "writer", name: "Writer" }]} onForward={vi.fn()} />,
    );
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain("Forward conversation from here");
  });

  it("is a plain button when Pizza Bot is the only recipient", () => {
    const html = renderToStaticMarkup(<ForwardAction options={[{ name: "Pizza Bot" }]} onForward={vi.fn()} />);
    expect(html).not.toContain("aria-haspopup");
  });
});
