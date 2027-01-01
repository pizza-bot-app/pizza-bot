import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ForeachNodeDetail, InputField, markdownText, RequestCard, runPhase } from "./GraphRunPane.js";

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

  it("asks an agent node's ask_user question with an answer box instead of an approval", () => {
    const html = renderToStaticMarkup(
      <RequestCard
        threadId="thread_graph_1"
        nodeLabel="Research"
        request={{
          kind: "approval",
          interruptId: "int-ask",
          nodeId: "research",
          value: {
            actionRequests: [{ name: "ask_user", args: { question: "Which quarter?" } }],
            reviewConfigs: [{ actionName: "ask_user", allowedDecisions: ["respond"] }],
          },
        }}
      />,
    );
    expect(html).toContain("Research needs your answer");
    expect(html).toContain("Which quarter?");
    expect(html).toContain("data-answer-field");
    expect(html).toContain("Send answer");
    expect(html).not.toContain("Approve");
  });

  it("offers an agent node's choices as buttons beside an other answer", () => {
    const html = renderToStaticMarkup(
      <RequestCard
        threadId="thread_graph_1"
        nodeLabel="Research"
        request={{
          kind: "approval",
          interruptId: "int-ask",
          nodeId: "research",
          value: {
            actionRequests: [{ name: "ask_user", args: { question: "Which quarter?", choices: ["Q1", "Q2"] } }],
            reviewConfigs: [{ actionName: "ask_user", allowedDecisions: ["respond"] }],
          },
        }}
      />,
    );
    expect(html).toContain('role="group" aria-label="Which quarter?"');
    expect(html).toMatch(/<button[^>]*>Q2<\/button>/);
    expect(html).toContain('aria-label="Other answer"');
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

  it("offers a step with choices as a checklist with a note and a None button", () => {
    const html = renderToStaticMarkup(
      <RequestCard
        threadId="thread_graph_1"
        nodeLabel="Pick Todos"
        request={{
          kind: "human",
          interruptId: "int-1",
          nodeId: "review",
          prompt: "Pick some",
          choices: ["Now · Reply to Sam", "Later · Book the room"],
          multiple: true,
        }}
      />,
    );
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html).toContain("Now · Reply to Sam");
    expect(html).toContain('aria-label="Note (optional)"');
    expect(html).toContain(">None</button>");
    expect(html).not.toContain('aria-label="Your answer"');

    const single = renderToStaticMarkup(
      <RequestCard
        threadId="thread_graph_1"
        nodeLabel="Pick one"
        request={{ kind: "human", interruptId: "int-2", nodeId: "ask", prompt: "Which?", choices: ["a", "b"] }}
      />,
    );
    expect(single.match(/type="radio"/g)).toHaveLength(2);
  });

  it("shows a node's input one key per row, prose as markdown and data as JSON", () => {
    const html = renderToStaticMarkup(<InputField value={{ ranked: "**Now**", input: { trigger: { id: "t" } } }} />);
    expect(html).toContain("<dt>ranked</dt>");
    expect(html).toContain('data-streamdown="strong"');
    expect(html).toContain("<dt>input</dt>");
    expect(html).toContain("{&quot;trigger&quot;:{&quot;id&quot;:&quot;t&quot;}}");
    expect(renderToStaticMarkup(<InputField value={{}} />)).toContain("No input.");
  });

  it("hides internal _-prefixed channels from InputField and labels foreach item approvals", () => {
    const inputHtml = renderToStaticMarkup(
      <InputField value={{ emails: ["a"], _join_arrivals: { j1: true }, _foreach_each: {} }} />,
    );
    expect(inputHtml).toContain("<dt>emails</dt>");
    expect(inputHtml).not.toContain("_join_arrivals");
    expect(inputHtml).not.toContain("_foreach_each");

    const approvalHtml = renderToStaticMarkup(
      <RequestCard
        threadId="thread_graph_1"
        nodeLabel="Draft each"
        request={{
          kind: "approval",
          interruptId: "int-item-0",
          nodeId: "draft_each",
          itemIndex: 0,
          itemLabel: "Budget review",
          value: {
            actionRequests: [{ name: "mailer__send", args: { to: "ada@example.com" } }],
            reviewConfigs: [{ actionName: "mailer__send", allowedDecisions: ["approve", "reject"] }],
          },
        }}
      />,
    );
    expect(approvalHtml).toContain("Draft each · Budget review asks to run");

    expect(
      runPhase({
        status: "idle",
        frames: [],
        runs: {
          each: {
            nodeId: "each",
            taskId: "tc",
            status: "done",
            runs: 1,
            interrupts: [],
            items: [
              { taskId: "t0", nodeName: "each.item", index: 0, status: "done", interrupts: [] },
              { taskId: "t1", nodeName: "each.item", index: 1, status: "done", collectedError: "boom", interrupts: [] },
            ],
            progress: { total: 2, done: 1, failed: 1, paused: 0, running: 0 },
          },
        },
        interrupts: [],
        values: {},
      }),
    ).toBe("finished");
  });

  it("ignores stale prior-pass foreach output while a looped foreach pass is still in flight", () => {
    const node = {
      id: "each",
      type: "foreach" as const,
      items: "items",
      as: "x",
      do: { type: "tool" as const, tool: "mcp:t:run" },
      output: "results",
    };
    const spec = {
      version: 1 as const,
      id: "looped",
      name: "Looped",
      nodes: [node],
      edges: [
        { from: "start", to: "each" },
        { from: "each", to: "end" },
      ],
    };
    const html = renderToStaticMarkup(
      <ForeachNodeDetail
        threadId="thread_graph_1"
        node={node}
        spec={spec}
        values={{}}
        run={{
          nodeId: "each",
          taskId: "dispatch-pass-2",
          status: "paused",
          runs: 2,
          interrupts: [],
          items: [
            {
              taskId: "t0",
              nodeName: "each.item",
              index: 0,
              status: "done",
              input: { _foreach_index: 0, _foreach_item: "one" },
              result: { _foreach_each: { index: 0, entry: "pass2:one" } },
              interrupts: [],
            },
            {
              taskId: "t1",
              nodeName: "each.item",
              index: 1,
              status: "paused",
              input: { _foreach_index: 1, _foreach_item: "two" },
              interrupts: [],
            },
          ],
          progress: { total: 2, done: 1, failed: 0, paused: 1, running: 0 },
        }}
        output={["pass1:one", "pass1:two"]}
      />,
    );

    expect(html).toContain("pass2:one");
    expect(html).not.toContain("pass1:one");
    expect(html).not.toContain("pass1:two");
  });
});
