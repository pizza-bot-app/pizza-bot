import { describe, expect, it } from "vitest";
import { swipeDeleteOutcome, swipeDirection } from "./SwipeToDelete.js";

describe("swipeDeleteOutcome", () => {
  it("ignores short drags", () => {
    expect(swipeDeleteOutcome(-31)).toBe("closed");
  });

  it("reveals the delete action after a partial swipe", () => {
    expect(swipeDeleteOutcome(-32)).toBe("open");
    expect(swipeDeleteOutcome(-95)).toBe("open");
  });

  it("requests deletion after a deliberate full swipe", () => {
    expect(swipeDeleteOutcome(-96)).toBe("delete");
  });
});

describe("swipeDirection", () => {
  it("waits until the finger has moved past the slop", () => {
    expect(swipeDirection(6, 4)).toBe("pending");
  });

  it("locks to horizontal only for a clearly sideways drag", () => {
    expect(swipeDirection(-30, 10)).toBe("horizontal");
  });

  it("treats a diagonal drag as a scroll", () => {
    expect(swipeDirection(-14, 12)).toBe("vertical");
  });
});
