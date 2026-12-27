/** Derives accessible dark and light OKLCH theme tokens from a custom `#rrggbb` accent hex. */

export interface OklchColor {
  l: number;
  c: number;
  h: number;
}

export type CustomPaletteVars = Record<
  | "--theme-h"
  | "--theme-sc"
  | "--custom-dark-primary"
  | "--custom-dark-primary-hover"
  | "--custom-dark-primary-fg"
  | "--custom-light-primary"
  | "--custom-light-primary-hover"
  | "--custom-light-primary-fg",
  string
>;

function srgbToLinear(channel: number): number {
  return channel <= 0.04045
    ? channel / 12.92
    : Math.pow((channel + 0.055) / 1.055, 2.4);
}

/** Converts a 6-digit `#rrggbb` sRGB hex color to OKLCH (Björn Ottosson's transform). */
export function hexToOklch(hex: string): OklchColor {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const r = srgbToLinear(parseInt(clean.slice(0, 2), 16) / 255);
  const g = srgbToLinear(parseInt(clean.slice(2, 4), 16) / 255);
  const b = srgbToLinear(parseInt(clean.slice(4, 6), 16) / 255);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const okb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  const c = Math.sqrt(a * a + okb * okb);
  const h = c < 1e-6 ? 0 : ((Math.atan2(okb, a) * 180) / Math.PI + 360) % 360;
  return { l: L, c, h };
}

function fmt(n: number, digits = 3): string {
  return Number(n.toFixed(digits)).toString();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function deriveCustomPaletteVars(hex: `#${string}`): CustomPaletteVars {
  const { c, h } = hexToOklch(hex);

  // Near-achromatic picks (blacks, whites, grays) map to a crisp monochrome ramp.
  if (c < 0.025) {
    return {
      "--theme-h": "0",
      "--theme-sc": "0",
      "--custom-dark-primary": "oklch(0.92 0 0)",
      "--custom-dark-primary-hover": "oklch(0.98 0 0)",
      "--custom-dark-primary-fg": "oklch(0.15 0 0)",
      "--custom-light-primary": "oklch(0.22 0 0)",
      "--custom-light-primary-hover": "oklch(0.14 0 0)",
      "--custom-light-primary-fg": "oklch(0.99 0 0)",
    };
  }

  const uiC = clamp(c, 0.09, 0.185);
  const surfaceC = Math.min(0.011, uiC * 0.065);
  const isWarmGold = h >= 68 && h <= 115;

  // Dark mode: luminous accent with dark ink foreground for WCAG AAA button contrast.
  const darkL = isWarmGold ? 0.81 : h >= 240 && h <= 305 ? 0.74 : 0.75;
  const darkHoverL = Math.min(0.88, darkL + 0.05);

  // Light mode: pure yellows darken into muddy olive unless nudged slightly toward amber,
  // and need L <= 0.53 for WCAG AA (>= 4.5:1) contrast with white text.
  const lightH = isWarmGold ? h - (h - 58) * 0.5 : h;
  const lightL = isWarmGold ? 0.53 : h >= 130 && h <= 205 ? 0.47 : 0.51;
  const lightHoverL = Math.max(0.41, lightL - 0.05);

  return {
    "--theme-h": fmt(h, 1),
    "--theme-sc": fmt(surfaceC, 4),
    "--custom-dark-primary": `oklch(${fmt(darkL)} ${fmt(uiC)} ${fmt(h, 1)})`,
    "--custom-dark-primary-hover": `oklch(${fmt(darkHoverL)} ${fmt(uiC)} ${fmt(h, 1)})`,
    "--custom-dark-primary-fg": `oklch(0.16 0.018 ${fmt(h, 1)})`,
    "--custom-light-primary": `oklch(${fmt(lightL)} ${fmt(uiC)} ${fmt(lightH, 1)})`,
    "--custom-light-primary-hover": `oklch(${fmt(lightHoverL)} ${fmt(uiC)} ${fmt(lightH, 1)})`,
    "--custom-light-primary-fg": `oklch(0.99 0.004 ${fmt(lightH, 1)})`,
  };
}
