import { describe, it, expect } from "vitest";
import {
  DEFAULT_SETTINGS,
  isMaxToolCalls,
  MAX_PROMPT_ADDENDUM_LENGTH,
  isPromptAddendum,
  isThemePalette,
  isThemePreference,
} from "./settings.js";

describe("isThemePreference", () => {
  it("accepts the three known preferences", () => {
    expect(isThemePreference("light")).toBe(true);
    expect(isThemePreference("dark")).toBe(true);
    expect(isThemePreference("system")).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isThemePreference("neon")).toBe(false);
    expect(isThemePreference(undefined)).toBe(false);
  });
});

describe("isThemePalette", () => {
  it("accepts the curated palettes and 6-digit hex colors", () => {
    for (const preset of ["golden", "parlor", "tomato", "sage", "cobalt", "neutral"]) {
      expect(isThemePalette(preset)).toBe(true);
    }
    expect(isThemePalette("#e8741e")).toBe(true);
    expect(isThemePalette("#A1B2C3")).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isThemePalette("neon")).toBe(false);
    expect(isThemePalette("#fff")).toBe(false);
    expect(isThemePalette("#gggggg")).toBe(false);
    expect(isThemePalette(undefined)).toBe(false);
  });
});

describe("isPromptAddendum", () => {
  it("accepts a string within the length bound, including empty", () => {
    expect(isPromptAddendum("")).toBe(true);
    expect(isPromptAddendum("Be concise.")).toBe(true);
    expect(isPromptAddendum("x".repeat(MAX_PROMPT_ADDENDUM_LENGTH))).toBe(true);
  });

  it("rejects an over-long string and non-strings", () => {
    expect(isPromptAddendum("x".repeat(MAX_PROMPT_ADDENDUM_LENGTH + 1))).toBe(false);
    expect(isPromptAddendum(42)).toBe(false);
    expect(isPromptAddendum(undefined)).toBe(false);
  });
});

describe("isMaxToolCalls", () => {
  it("accepts positive integers and -1 for no limit", () => {
    expect(isMaxToolCalls(1)).toBe(true);
    expect(isMaxToolCalls(40)).toBe(true);
    expect(isMaxToolCalls(-1)).toBe(true);
  });

  it("rejects zero, other negatives, fractions, and non-numbers", () => {
    expect(isMaxToolCalls(0)).toBe(false);
    expect(isMaxToolCalls(-2)).toBe(false);
    expect(isMaxToolCalls(1.5)).toBe(false);
    expect(isMaxToolCalls("40")).toBe(false);
  });
});

describe("DEFAULT_SETTINGS", () => {
  it("defaults the persona addendum to an empty string", () => {
    expect(DEFAULT_SETTINGS.customPromptAddendum).toBe("");
  });

  it("defaults memories on", () => {
    expect(DEFAULT_SETTINGS.enableMemories).toBe(true);
  });

  it("defaults the palette to golden", () => {
    expect(DEFAULT_SETTINGS.palette).toBe("golden");
  });

  it("defaults the orchestrator and subagent tool-call limits", () => {
    expect(DEFAULT_SETTINGS.maxToolCalls).toBe(100);
    expect(DEFAULT_SETTINGS.maxSubagentToolCalls).toBe(150);
  });
});
