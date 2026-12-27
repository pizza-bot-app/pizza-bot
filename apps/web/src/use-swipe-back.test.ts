import { describe, expect, it } from "vitest";
import { swipeBackCommits, swipeBackDirection } from "./use-swipe-back.js";

describe("swipeBackDirection", () => {
  it("waits until the finger has moved past the slop", () => {
    expect(swipeBackDirection(6, 4)).toBe("pending");
  });

  it("locks to horizontal only for a clearly rightward drag", () => {
    expect(swipeBackDirection(30, 10)).toBe("horizontal");
    expect(swipeBackDirection(14, 12)).toBe("vertical");
  });

  it("leaves leftward drags and scrolls alone", () => {
    expect(swipeBackDirection(-30, 0)).toBe("vertical");
    expect(swipeBackDirection(0, 40)).toBe("vertical");
  });
});

describe("swipeBackCommits", () => {
  const width = 390;

  it("goes back past about a third of the width", () => {
    expect(swipeBackCommits(136, 0, width)).toBe(false);
    expect(swipeBackCommits(137, 0, width)).toBe(true);
  });

  it("goes back on a rightward flick even from a short drag", () => {
    expect(swipeBackCommits(30, 0.5, width)).toBe(true);
    expect(swipeBackCommits(12, 0.5, width)).toBe(false);
  });

  it("cancels on a leftward flick, even from a long drag", () => {
    expect(swipeBackCommits(300, -0.5, width)).toBe(false);
  });
});
