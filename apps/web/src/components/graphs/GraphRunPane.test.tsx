import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InputField, markdownText, RequestCard } from "./GraphRunPane.js";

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

  it("tells the user Enter sends and Shift+Enter adds a line", () => {
    const html = renderToStaticMarkup(
      <RequestCard
        threadId="thread_graph_1"
        nodeLabel="Pick Todos"
        request={{ kind: "human", interruptId: "int-1", nodeId: "review", prompt: "Which?" }}
      />,
    );
    expect(html).toContain("<kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line");
  });

  it("shows a node's input one key per row, prose as markdown and data as JSON", () => {
    const html = renderToStaticMarkup(<InputField value={{ ranked: "**Now**", input: { trigger: { id: "t" } } }} />);
    expect(html).toContain("<dt>ranked</dt>");
    expect(html).toContain('data-streamdown="strong"');
    expect(html).toContain("<dt>input</dt>");
    expect(html).toContain("{&quot;trigger&quot;:{&quot;id&quot;:&quot;t&quot;}}");
    expect(renderToStaticMarkup(<InputField value={{}} />)).toContain("No input.");
  });
});
