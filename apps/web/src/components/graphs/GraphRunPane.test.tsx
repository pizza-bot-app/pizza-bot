import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { markdownText, RequestCard } from "./GraphRunPane.js";

describe("graph run markdown", () => {
  it("renders a human step's prompt as markdown, not literal asterisks", () => {
    const html = renderToStaticMarkup(
      <RequestCard
        threadId="thread_graph_1"
        nodeLabel="Pick Todos"
        request={{ kind: "human", interruptId: "int-1", nodeId: "review", prompt: "**Now**\n\n1. Reply to <b>Sam</b>" }}
      />,
    );

    expect(html).toContain('data-streamdown="strong"');
    expect(html).not.toContain("**Now**");
    expect(html).toContain('data-streamdown="ordered-list"');
    // Templated state is data: its HTML shows as text, never as markup.
    expect(html).not.toContain("<b>Sam</b>");
  });

  it("treats a string or a single-string node update as prose and anything else as data", () => {
    expect(markdownText("**done**")).toBe("**done**");
    expect(markdownText({ ranked: "1. first" })).toBe("1. first");
    expect(markdownText({ ranked: "a", picks: "b" })).toBeUndefined();
    expect(markdownText({ count: 3 })).toBeUndefined();
    expect(markdownText(["a"])).toBeUndefined();
  });
});
