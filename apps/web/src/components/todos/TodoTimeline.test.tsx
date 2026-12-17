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
});
