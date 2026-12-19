import { describe, expect, it } from "vitest";
import { releaseVelocity } from "./swipe-gesture.js";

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
