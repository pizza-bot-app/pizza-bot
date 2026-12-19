import { describe, expect, it } from "vitest";
import { deleteDistance, releaseVelocity, swipeDeleteOutcome, swipeDirection } from "./SwipeToDelete.js";

describe("swipeDeleteOutcome", () => {
  const width = 390;

  it("ignores short, slow drags", () => {
    expect(swipeDeleteOutcome(-31, 0, width)).toBe("closed");
  });

  it("reveals the delete action after a partial swipe", () => {
    expect(swipeDeleteOutcome(-32, 0, width)).toBe("open");
    expect(swipeDeleteOutcome(-200, 0, width)).toBe("open");
  });

  it("opens on a quick leftward flick even when the drag was short", () => {
    expect(swipeDeleteOutcome(-20, -0.5, width)).toBe("open");
  });

  it("closes on a rightward flick, even from a long drag", () => {
    expect(swipeDeleteOutcome(-300, 0.5, width)).toBe("closed");
  });

  it("deletes only past most of the row, never from a flick alone", () => {
    expect(swipeDeleteOutcome(-233, -2, width)).toBe("open");
    expect(swipeDeleteOutcome(-234, 0, width)).toBe("delete");
  });

  it("keeps a minimum delete distance on narrow rows", () => {
    expect(deleteDistance(200)).toBe(160);
    expect(swipeDeleteOutcome(-150, 0, 200)).toBe("open");
  });
});

describe("releaseVelocity", () => {
  it("measures speed over the most recent movement only", () => {
    const samples = [
      { x: 300, t: 0 },
      { x: 298, t: 400 },
      { x: 260, t: 450 },
      { x: 220, t: 500 },
    ];
    expect(releaseVelocity(samples)).toBeCloseTo(-0.78, 2);
  });

  it("is zero without movement over time", () => {
    expect(releaseVelocity([])).toBe(0);
    expect(releaseVelocity([{ x: 10, t: 5 }])).toBe(0);
  });
});

describe("swipeDirection", () => {
  it("waits until the finger has moved past the slop", () => {
    expect(swipeDirection(6, 4, false)).toBe("pending");
  });

  it("locks to horizontal only for a clearly sideways drag", () => {
    expect(swipeDirection(-30, 10, false)).toBe("horizontal");
  });

  it("treats a diagonal drag as a scroll", () => {
    expect(swipeDirection(-14, 12, false)).toBe("vertical");
  });

  it("leaves a rightward drag on a closed row alone, but lets it close an open one", () => {
    expect(swipeDirection(30, 0, false)).toBe("vertical");
    expect(swipeDirection(30, 0, true)).toBe("horizontal");
  });
});
