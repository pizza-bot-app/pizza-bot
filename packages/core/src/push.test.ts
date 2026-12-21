import { describe, expect, it } from "vitest";
import { attentionCount } from "./push.js";

describe("attentionCount", () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");

  it("counts unread or waiting Inbox threads and open Todos asking for attention", () => {
    expect(
      attentionCount(
        [
          { unread: true, awaitingAction: false },
          { unread: false, awaitingAction: true },
          { unread: true, awaitingAction: true },
          { unread: false, awaitingAction: false },
          { unread: true, awaitingAction: true, background: true },
        ],
        [
          { completed: false, attention: { kind: "update" } },
          { completed: true, attention: { kind: "update" } },
          { completed: false },
        ],
        now,
      ),
    ).toBe(4);
  });

  it("drops a snoozed pause until it comes due", () => {
    const snoozed = { unread: false, awaitingAction: true, snoozedUntil: "2026-12-20T00:00:00.000Z" };
    expect(attentionCount([snoozed], [], now)).toBe(0);
    expect(attentionCount([{ ...snoozed, snoozedUntil: "2026-12-19T00:00:00.000Z" }], [], now)).toBe(1);
  });
});
