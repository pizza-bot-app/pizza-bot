import { describe, expect, it } from "vitest";
import { deriveCustomPaletteVars, hexToOklch } from "./theme-palette.js";

describe("theme-palette OKLCH derivation", () => {
  it("converts sRGB hex to perceptually accurate OKLCH", () => {
    const amber = hexToOklch("#f5b82e");
    expect(amber.l).toBeGreaterThan(0.7);
    expect(amber.c).toBeGreaterThan(0.12);
    expect(amber.h).toBeGreaterThan(70);
    expect(amber.h).toBeLessThan(95);

    const gray = hexToOklch("#808080");
    expect(gray.c).toBeLessThan(0.001);
  });

  it("derives readable light and dark primaries and tinted neutrals from a chromatic hex", () => {
    const vars = deriveCustomPaletteVars("#7c3aed");
    expect(Number(vars["--theme-sc"])).toBeGreaterThan(0);
    expect(Number(vars["--theme-sc"])).toBeLessThanOrEqual(0.011);
    expect(vars["--custom-dark-primary"]).toMatch(/^oklch\(0\.74 /);
    expect(vars["--custom-light-primary"]).toMatch(/^oklch\(0\.51 /);
  });

  it("nudges pure yellow toward amber in light mode for readable contrast", () => {
    const vars = deriveCustomPaletteVars("#facc15");
    expect(vars["--custom-dark-primary"]).toMatch(/^oklch\(0\.81 /);
    expect(vars["--custom-light-primary"]).toMatch(/^oklch\(0\.53 /);
  });

  it("falls back to monochrome tokens for near-gray picks", () => {
    const vars = deriveCustomPaletteVars("#6b7280");
    expect(vars["--theme-sc"]).toBe("0");
    expect(vars["--custom-dark-primary"]).toBe("oklch(0.92 0 0)");
    expect(vars["--custom-light-primary"]).toBe("oklch(0.22 0 0)");
  });
});
