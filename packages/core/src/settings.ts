import type { GroundingJudgeSetting } from "./grounding-judge.js";

export type ThemePreference = "light" | "dark" | "system";
export const THEME_PALETTE_PRESETS = [
  "golden",
  "parlor",
  "tomato",
  "sage",
  "cobalt",
  "neutral",
] as const;
export type ThemePalettePreset = (typeof THEME_PALETTE_PRESETS)[number];
/** A curated preset name or a 6-digit `#rrggbb` custom accent hex color. */
export type ThemePalette = ThemePalettePreset | `#${string}`;
export const THEME_PALETTES = THEME_PALETTE_PRESETS;

export interface AppSettings {
  theme: ThemePreference;
  palette: ThemePalette;
  /**
   * Free-text persona appended to the assistant's base system prompt. Additive
   * only — the base prompt is never editable or replaceable.
   */
  customPromptAddendum: string;
  /** Gates the durable /memories/ pool and its rail button. */
  enableMemories: boolean;
  /** Per-run orchestrator tool-call limit; -1 disables the limit. */
  maxToolCalls: number;
  /** Per-run subagent tool-call limit; -1 disables the limit. */
  maxSubagentToolCalls: number;
  /** Qualified `provider:model` ids listed first in model pickers; never affects automatic selection. */
  favoriteModels: string[];
  /** Which model checks cited claims at an approval gate; `off` leaves every claim unchecked. */
  groundingJudge: GroundingJudgeSetting;
}

/** Favorites change one model at a time, so a stale client cannot overwrite the whole list. */
export type AppSettingsPatch = Partial<Omit<AppSettings, "favoriteModels">>;

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  palette: "golden",
  customPromptAddendum: "",
  enableMemories: true,
  maxToolCalls: 100,
  maxSubagentToolCalls: 150,
  favoriteModels: [],
  groundingJudge: "off",
};

/** Bounds the persona addendum so it cannot bloat every prompt unboundedly. */
export const MAX_PROMPT_ADDENDUM_LENGTH = 8000;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

const HEX_PALETTE_RE = /^#[0-9a-f]{6}$/i;

export function isThemePalette(value: unknown): value is ThemePalette {
  if (typeof value !== "string") return false;
  return (
    (THEME_PALETTE_PRESETS as readonly string[]).includes(value) ||
    HEX_PALETTE_RE.test(value)
  );
}

export function normalizeThemePalette(value: ThemePalette): ThemePalette {
  return value.startsWith("#") ? (value.toLowerCase() as `#${string}`) : value;
}

export function isPromptAddendum(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PROMPT_ADDENDUM_LENGTH;
}

export function isMaxToolCalls(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && (value === -1 || value > 0);
}

export const MAX_FAVORITE_MODELS = 5_000;
const MAX_MODEL_ID_LENGTH = 1024;

/** A `provider:model` id; the model part may itself contain colons. */
export function isQualifiedModelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_MODEL_ID_LENGTH && /^[^:\s\p{Cc}]+:[^\s\p{Cc}]\P{Cc}*$/u.test(value);
}

export function isGroundingJudgeSetting(value: unknown): value is GroundingJudgeSetting {
  return value === "off" || value === "auto" || isQualifiedModelId(value);
}
