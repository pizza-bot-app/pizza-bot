import { describe, it, expect } from "vitest";
import { copyTextAt, isForkableTurn, type UIMessageLike } from "./adapter.js";

describe("isForkableTurn", () => {
  const message = (
    role: UIMessageLike["role"],
    parts: UIMessageLike["parts"],
  ): UIMessageLike => ({ id: "h_0", role, parts });

  it("allows completed assistant turns", () => {
    expect(isForkableTurn(message("assistant", [{ type: "text", text: "done" }]))).toBe(true);
    expect(
      isForkableTurn(
        message("assistant", [
          { type: "tool-search", toolCallId: "t1", state: "output-available" },
        ]),
      ),
    ).toBe(true);
  });

  it("rejects non-assistant and unfinished tool turns", () => {
    expect(isForkableTurn(message("user", [{ type: "text", text: "hi" }]))).toBe(false);
    expect(
      isForkableTurn(
        message("assistant", [
          { type: "tool-search", toolCallId: "t1", state: "approval-requested" },
        ]),
      ),
    ).toBe(false);
  });
});

describe("copyTextAt", () => {
  const user: UIMessageLike = { id: "u", role: "user", parts: [{ type: "text", text: "Compare them" }] };
  const reply: UIMessageLike[] = [
    {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "reasoning", text: "private" },
        { type: "text", text: "Let me check.\n" },
        { type: "tool-search", toolCallId: "t", state: "output-available", output: "raw" },
      ],
    },
    { id: "a2", role: "assistant", parts: [{ type: "text", text: "**Done**\n\n- one" }] },
  ];

  it("copies a whole multi-step reply as Markdown from its last message only", () => {
    const messages = [user, ...reply, user];
    expect(copyTextAt(messages, 1)).toBeNull();
    expect(copyTextAt(messages, 2)).toBe("Let me check.\n\n**Done**\n\n- one");
  });

  it("copies each user message on its own", () => {
    expect(copyTextAt([user, { ...user, id: "u2" }], 1)).toBe("Compare them");
  });

  it("offers nothing when there is no text", () => {
    expect(copyTextAt([{ ...user, parts: [{ type: "text", text: "  " }] }], 0)).toBeNull();
  });
});
