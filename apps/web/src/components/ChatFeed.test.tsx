import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApiClient } from "@/api-client";
import type { UIMessageLike, UIPartLike } from "@/projection";
import { questionText } from "@/projection";
import { Conversation, ConversationContent } from "@/components/chat/conversation";
import { AppToastProvider } from "./AppToast.js";
import {
  ChatFeed,
  InterruptConfirmation,
  PendingAssistantItem,
  pendingAssistantTurn,
  type ChatFeedProps,
} from "./ChatFeed.js";

type ApprovalPart = Extract<UIPartLike, { type: `tool-${string}` }>;

function approvalPart(overrides: Partial<ApprovalPart> = {}): ApprovalPart {
  return {
    type: "tool-mcp__outlook__send_email",
    toolCallId: "interrupt-1",
    state: "approval-requested",
    input: { recipient_email: "avery@example.com" },
    allowedDecisions: ["approve", "edit", "reject"],
    ...overrides,
  } as ApprovalPart;
}

describe("InterruptConfirmation", () => {
  it("asks an agent's question with only an answer box when respond is the sole decision", () => {
    const html = renderToStaticMarkup(
      <InterruptConfirmation
        part={approvalPart({
          type: "tool-ask_user",
          input: { question: "Which passport office should I book?" },
          allowedDecisions: ["respond"],
        })}
      />,
    );

    expect(html).toContain("Question");
    expect(html).toContain("Which passport office should I book?");
    expect(html).toContain("Send answer");
    expect(html).toContain(">Dismiss</button>");
    expect(html).not.toContain("Approve");
    expect(html).not.toContain("Reject");
  });

  it("asks every question of a batch with its own answer box, and no approval", () => {
    const html = renderToStaticMarkup(
      <InterruptConfirmation
        part={approvalPart({
          type: "tool-ask_user",
          input: { question: "Which city?" },
          allowedDecisions: ["respond"],
          batch: [
            { toolName: "ask_user", args: { question: "Which city?" }, allowedDecisions: ["respond"] },
            { toolName: "ask_user", args: { question: "How many nights?" }, allowedDecisions: ["respond"] },
          ],
        })}
      />,
    );
    expect(html).toContain("Which city?");
    expect(html).toContain("How many nights?");
    expect(html.match(/data-answer-field/g)).toHaveLength(2);
    expect(html).toContain("Send answer");
    expect(html).toContain(">Dismiss</button>");
    expect(html).not.toContain("Approve");
  });

  it("asks a batch's questions beside the approval of its other calls", () => {
    const html = renderToStaticMarkup(
      <InterruptConfirmation
        part={approvalPart({
          type: "tool-ask_user",
          input: { question: "Which room?" },
          allowedDecisions: ["respond"],
          batch: [
            { toolName: "ask_user", args: { question: "Which room?" }, allowedDecisions: ["respond"] },
            { toolName: "mcp__outlook__send_email", args: { to: "a@example.com" }, allowedDecisions: ["approve", "reject"] },
          ],
        })}
      />,
    );
    expect(html).toContain("Which room?");
    expect(html.match(/data-answer-field/g)).toHaveLength(1);
    expect(html).toContain("answer <b>1</b> question?");
    expect(html).toContain(">Approve</button>");
    expect(html).toContain(">Reject</button>");
  });

  it("offers only the decisions the interrupt allows", () => {
    const approveOnly = renderToStaticMarkup(
      <InterruptConfirmation part={approvalPart({ allowedDecisions: ["approve"] })} />,
    );
    expect(approveOnly).toContain(">Approve</button>");
    expect(approveOnly).not.toContain(">Reject</button>");
    expect(approveOnly).not.toContain(">Edit</button>");

    const rejectOrRespond = renderToStaticMarkup(
      <InterruptConfirmation part={approvalPart({ allowedDecisions: ["reject", "respond"] })} />,
    );
    expect(rejectOrRespond).not.toContain(">Dismiss</button>");
    expect(rejectOrRespond).toContain(">Reject</button>");
    expect(rejectOrRespond).toContain(">Respond</button>");
    expect(rejectOrRespond).not.toContain(">Approve</button>");
    expect(rejectOrRespond).toContain("Review <b>");
  });

  it("reads a question only from a non-blank string field", () => {
    expect(questionText({ question: "Why?" })).toBe("Why?");
    expect(questionText({ question: "  " })).toBeUndefined();
    expect(questionText({ question: 3 })).toBeUndefined();
    expect(questionText(null)).toBeUndefined();
  });

  it("shows a readable tool label without hiding its exact identifier", () => {
    const html = renderToStaticMarkup(<InterruptConfirmation part={approvalPart()} />);

    expect(html).toContain("MCP outlook send email");
    expect(html).toContain("mcp__outlook__send_email");
    expect(html).toContain("avery@example.com");
  });

  it("shows every call and exact tool identifier in a batch", () => {
    const html = renderToStaticMarkup(
      <InterruptConfirmation
        part={approvalPart({
          batch: [
            { toolName: "send_email", args: { subject: "First" } },
            { toolName: "calendar__create_event", args: { title: "Review" } },
          ],
        })}
      />,
    );

    expect(html).toContain("approval-batch");
    expect(html).toContain("send_email");
    expect(html).toContain("calendar__create_event");
    expect(html).toContain("First");
    expect(html).toContain("Review");
  });
});

describe("copy action", () => {
  const messages: UIMessageLike[] = [
    { id: "h_0", role: "user", parts: [{ type: "text", text: "Question" }] },
    { id: "h_1", role: "assistant", parts: [{ type: "text", text: "Checking" }] },
    { id: "h_2", role: "assistant", parts: [{ type: "text", text: "Answer" }] },
  ];
  const copyButtons = (props: Partial<ChatFeedProps> = {}) =>
    renderToStaticMarkup(
      <AppToastProvider>
        <ChatFeed messages={messages} client={{} as ApiClient} {...props} />
      </AppToastProvider>,
    ).match(/>Copy message</g)?.length ?? 0;

  it("appears once per user message and once per reply", () => {
    expect(copyButtons()).toBe(2);
  });

  it("is withheld from the reply being streamed", () => {
    expect(copyButtons({ streaming: true })).toBe(1);
  });

  it("is withheld from folded check-in prompts", () => {
    expect(copyButtons({ foldCheckInPrompts: true })).toBe(1);
  });
});

describe("thinking section", () => {
  const thinking: UIPartLike = { type: "reasoning", text: "Weighing the options" };
  const render = (parts: UIPartLike[], streaming: boolean) =>
    renderToStaticMarkup(
      <AppToastProvider>
        <ChatFeed
          messages={[
            { id: "h_0", role: "user", parts: [{ type: "text", text: "Question" }] },
            { id: "h_1", role: "assistant", parts },
          ]}
          client={{} as ApiClient}
          streaming={streaming}
        />
      </AppToastProvider>,
    );

  it("opens and shows progress while the model is thinking", () => {
    const html = render([thinking], true);
    expect(html).toContain("Thinking…");
    expect(html).toContain("Weighing the options");
  });

  it("stops once the answer starts", () => {
    expect(render([thinking, { type: "text", text: "Answer" }], true)).not.toContain("Thinking…");
  });

  it("stays closed in a finished reply", () => {
    const html = render([thinking], false);
    expect(html).not.toContain("Thinking…");
    expect(html).not.toContain("Weighing the options");
  });
});

describe("pending thinking indicator", () => {
  const userMessage: UIMessageLike = {
    id: "h_0",
    role: "user",
    parts: [{ type: "text", text: "What is on my calendar?" }],
  };

  const renderFeed = (messages: UIMessageLike[], props: Partial<ChatFeedProps> = {}) =>
    renderToStaticMarkup(
      <AppToastProvider>
        <ChatFeed messages={messages} client={{} as ApiClient} {...props} />
      </AppToastProvider>,
    );

  it("classifies when and where the pending indicator belongs", () => {
    expect(pendingAssistantTurn([userMessage], false)).toBeNull();
    expect(pendingAssistantTurn([], true)).toBe("trailing");
    expect(pendingAssistantTurn([userMessage], true)).toBe("trailing");
    expect(
      pendingAssistantTurn(
        [userMessage, { id: "h_1", role: "assistant", parts: [{ type: "text", text: "Old reply" }] }],
        true,
        "h_1",
      ),
    ).toBe("trailing");
    expect(
      pendingAssistantTurn([userMessage, { id: "h_1", role: "assistant", parts: [] }], true),
    ).toBe("inline");
    expect(
      pendingAssistantTurn(
        [userMessage, { id: "h_1", role: "assistant", parts: [{ type: "text", text: "   " }] }],
        true,
      ),
    ).toBe("inline");
    expect(
      pendingAssistantTurn(
        [userMessage, { id: "h_1", role: "assistant", parts: [{ type: "text", text: "Checking" }] }],
        true,
      ),
    ).toBeNull();
    expect(
      pendingAssistantTurn(
        [userMessage, { id: "h_1", role: "assistant", parts: [{ type: "reasoning", text: "Thinking" }] }],
        true,
      ),
    ).toBeNull();
    expect(
      pendingAssistantTurn(
        [
          userMessage,
          {
            id: "h_1",
            role: "assistant",
            parts: [{ type: "tool-search", toolCallId: "t1", state: "input-available", input: {} }],
          },
        ],
        true,
      ),
    ).toBeNull();
    expect(
      pendingAssistantTurn(
        [userMessage, { id: "h_1", role: "assistant", parts: [approvalPart()] }],
        true,
      ),
    ).toBeNull();
  });

  it("renders assistant header and Thinking… while streaming after a user message", () => {
    const html = renderFeed([userMessage], { streaming: true });
    expect(html).toContain('data-testid="chat-thinking-indicator"');
    expect(html).toContain("Pizza Bot");
    expect(html).toContain("Thinking…");
  });

  it("uses the active custom assistant name when pending", () => {
    const html = renderFeed([userMessage], {
      streaming: true,
      assistant: { name: "Chef Bot", avatar: "👨‍🍳" },
    });
    expect(html).toContain('data-testid="chat-thinking-indicator"');
    expect(html).toContain("Chef Bot");
    expect(html).toContain("👨‍🍳");
  });

  it("renders inline without duplicating the assistant header when the assistant turn has empty parts", () => {
    const html = renderFeed(
      [userMessage, { id: "h_1", role: "assistant", parts: [{ type: "text", text: "  " }] }],
      { streaming: true },
    );
    expect(html.match(/data-testid="chat-thinking-indicator"/g)).toHaveLength(1);
    expect(html.match(/class="message-author-name"/g)).toHaveLength(1);
  });

  it("shows the pending indicator instead of the empty state when streaming before the first message arrives", () => {
    const html = renderFeed([], { streaming: true });
    expect(html).toContain('data-testid="chat-thinking-indicator"');
    expect(html).toContain('class="message-author-name"');
    expect(html).not.toContain("Ask Pizza Bot something");
  });

  it("omits a duplicate assistant header and tightens spacing when trailing an existing assistant message", () => {
    const resumedMessages: UIMessageLike[] = [
      userMessage,
      {
        id: "h_1",
        role: "assistant",
        parts: [
          {
            type: "tool-ask_user",
            toolCallId: "q1",
            state: "output-available",
            input: { question: "Pepperoni or margherita?" },
            output: "Margherita",
          },
        ],
      },
    ];
    expect(pendingAssistantTurn(resumedMessages, true, "h_1")).toBe("trailing");

    const continuedHtml = renderToStaticMarkup(
      <Conversation>
        <ConversationContent>
          <PendingAssistantItem assistantName="Pizza Bot" assistantAvatar="🍕" showAuthor={false} />
        </ConversationContent>
      </Conversation>,
    );
    expect(continuedHtml).toContain('data-testid="chat-thinking-indicator"');
    expect(continuedHtml).toContain("Thinking…");
    expect(continuedHtml).toContain("-mt-3");
    expect(continuedHtml).not.toContain("message-author-name");

    const freshHtml = renderToStaticMarkup(
      <Conversation>
        <ConversationContent>
          <PendingAssistantItem assistantName="Pizza Bot" assistantAvatar="🍕" showAuthor={true} />
        </ConversationContent>
      </Conversation>,
    );
    expect(freshHtml).toContain('data-testid="chat-thinking-indicator"');
    expect(freshHtml).toContain('class="message-author-name"');
    expect(freshHtml).not.toContain("-mt-3");
  });

  it("does not render when not streaming or once assistant content, reasoning, tool, or interrupt renders", () => {
    expect(renderFeed([userMessage], { streaming: false })).not.toContain("chat-thinking-indicator");
    expect(
      renderFeed(
        [userMessage, { id: "h_1", role: "assistant", parts: [{ type: "text", text: "Here you go." }] }],
        { streaming: true },
      ),
    ).not.toContain("chat-thinking-indicator");
    const withReasoning = renderFeed(
      [userMessage, { id: "h_1", role: "assistant", parts: [{ type: "reasoning", text: "Plan" }] }],
      { streaming: true },
    );
    expect(withReasoning).not.toContain("chat-thinking-indicator");
    expect(withReasoning.match(/Thinking…/g)).toHaveLength(1);
    expect(
      renderFeed(
        [
          userMessage,
          {
            id: "h_1",
            role: "assistant",
            parts: [{ type: "tool-list_events", toolCallId: "c1", state: "input-available", input: {} }],
          },
        ],
        { streaming: true },
      ),
    ).not.toContain("chat-thinking-indicator");
    expect(
      renderFeed([userMessage, { id: "h_1", role: "assistant", parts: [approvalPart()] }], {
        streaming: true,
      }),
    ).not.toContain("chat-thinking-indicator");
  });
});
