import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TodoEvent } from "@pizza-bot/core";
import { TodoTimeline } from "./TodoTimeline.js";

const progress = (id: string, note: string): TodoEvent => ({
  id,
  at: "2026-12-17T12:00:00.000Z",
  kind: "progress",
  actor: "planner",
  note,
});

describe("TodoTimeline", () => {
  it("shortens a long note behind Show more and leaves a short one whole", () => {
    const html = renderToStaticMarkup(
      <TodoTimeline
        history={[progress("short", "Booked the room."), progress("long", "word ".repeat(100))]}
        nameOf={() => "Event Planner"}
        onOpenThread={vi.fn()}
      />,
    );
    expect(html).toContain("Event Planner noted: Booked the room.");
    expect(html).toContain("…");
    expect(html.match(/Show more/g)).toHaveLength(1);
  });

  it("says when the owner finished before seeing a comment", () => {
    const at = "2026-12-17T12:00:00.000Z";
    const html = renderToStaticMarkup(
      <TodoTimeline
        history={[
          { id: "c1", at, kind: "check-in", actor: "planner", reason: "assigned" },
          { id: "m1", at, kind: "comment", actor: "user", note: "Ask about parking." },
          { id: "d1", at, kind: "completed", actor: "planner" },
        ]}
        nameOf={() => "Event Planner"}
        onOpenThread={vi.fn()}
      />,
    );
    expect(html).toContain("Finished before seeing your comment");
  });

  it("renders an event kind it does not know and offers earlier history", () => {
    const html = renderToStaticMarkup(
      <TodoTimeline
        history={[
          { id: "x1", at: "2026-12-17T12:00:00.000Z", kind: "rescheduled", actor: "planner", note: "Moved it." } as unknown as TodoEvent,
          { id: "i1", at: "2026-12-17T12:00:00.000Z", kind: "interrupted", actor: "system" } as TodoEvent,
        ]}
        nameOf={() => "Event Planner"}
        onOpenThread={vi.fn()}
        onShowEarlier={vi.fn()}
      />,
    );
    expect(html).toContain("Moved it.");
    expect(html).toContain("Show earlier");
  });
});
