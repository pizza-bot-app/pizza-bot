import { describe, expect, it } from "vitest";
import { popsOnReselect } from "./use-tab-reselect.js";

describe("popsOnReselect", () => {
  it("closes a viewed item", () => {
    expect(popsOnReselect({ mode: "view" })).toBe(true);
  });

  it("keeps an open editor so a stray tap cannot discard edits", () => {
    expect(popsOnReselect({ mode: "edit" })).toBe(false);
    expect(popsOnReselect({ mode: "new" })).toBe(false);
  });

  it("has nothing to close on the list", () => {
    expect(popsOnReselect(null)).toBe(false);
  });
});
