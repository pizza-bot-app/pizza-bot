import { describe, expect, it } from "vitest";
import { answerText, questionChoices } from "./ask-user.js";

describe("questionChoices", () => {
  it("reads trimmed choices, single by default", () => {
    expect(questionChoices({ question: "Seat?", choices: [" Aisle ", "Window"] })).toEqual({
      choices: ["Aisle", "Window"],
      multiple: false,
    });
    expect(questionChoices({ choices: ["A"], multiple: true })?.multiple).toBe(true);
  });

  it("falls back to a worded answer when there is nothing usable to pick", () => {
    for (const args of [undefined, "x", {}, { choices: null }, { choices: [] }, { choices: "A" }, { choices: ["A", 2] }, { choices: ["A", " "] }]) {
      expect(questionChoices(args)).toBeUndefined();
    }
  });
});

describe("answerText", () => {
  it("keeps typed words apart from picked choices", () => {
    expect(answerText(["A"], undefined)).toBe("A");
    expect(answerText([], " B ")).toBe("B");
    expect(answerText(["A", "B"], " C ")).toBe("A\nB\nOther: C");
  });
});
