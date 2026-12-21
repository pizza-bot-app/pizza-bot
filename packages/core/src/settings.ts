export type ThemePreference = "light" | "dark" | "system";

export interface AppSettings {
  theme: ThemePreference;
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
}

/** Favorites change one model at a time, so a stale client cannot overwrite the whole list. */
export type AppSettingsPatch = Partial<Omit<AppSettings, "favoriteModels">>;

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  customPromptAddendum: "",
  enableMemories: true,
  maxToolCalls: 100,
  maxSubagentToolCalls: 150,
  favoriteModels: [],
};

/** Bounds the persona addendum so it cannot bloat every prompt unboundedly. */
export const MAX_PROMPT_ADDENDUM_LENGTH = 8000;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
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
