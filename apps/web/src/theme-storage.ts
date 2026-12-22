import {
  isThemePalette,
  normalizeThemePalette,
  type ThemePalette,
  type ThemePreference,
} from "@pizza-bot/core";
import { deriveCustomPaletteVars, type CustomPaletteVars } from "./theme-palette.js";

export type { ThemePalette, ThemePreference } from "@pizza-bot/core";
export type ResolvedTheme = "light" | "dark";

// Must match the pre-paint bootstrap in index.html.
export const THEME_STORAGE_KEY = "pizza-theme";
export const THEME_PENDING_STORAGE_KEY = "pizza-theme-pending";
export const PALETTE_STORAGE_KEY = "pizza-palette";
export const PALETTE_PENDING_STORAGE_KEY = "pizza-palette-pending";
export const PALETTE_VARS_STORAGE_KEY = "pizza-palette-vars";

const CUSTOM_VAR_KEYS: readonly (keyof CustomPaletteVars)[] = [
  "--theme-h",
  "--theme-sc",
  "--custom-dark-primary",
  "--custom-dark-primary-hover",
  "--custom-dark-primary-fg",
  "--custom-light-primary",
  "--custom-light-primary-hover",
  "--custom-light-primary-fg",
];

const isBrowser = typeof window !== "undefined";
export type ThemeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function isPreference(value: string | null): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

export function systemTheme(): ResolvedTheme {
  return isBrowser && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === "system" ? systemTheme() : preference;
}

export function readCachedTheme(): ThemePreference {
  if (!isBrowser) return "dark";
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  return isPreference(stored) ? stored : "dark";
}

export function readPendingTheme(storage: ThemeStorage): ThemePreference | undefined {
  const stored = storage.getItem(THEME_PENDING_STORAGE_KEY);
  return isPreference(stored) ? stored : undefined;
}

// Records an in-flight selection so an interrupted save is retried on reload.
export function stageThemePreference(storage: ThemeStorage, next: ThemePreference): void {
  storage.setItem(THEME_STORAGE_KEY, next);
  storage.setItem(THEME_PENDING_STORAGE_KEY, next);
}

// Clears the pending marker unless a newer selection was staged meanwhile.
export function commitTheme(storage: ThemeStorage, attempted: ThemePreference, saved: ThemePreference): void {
  if (readPendingTheme(storage) !== attempted) return;
  storage.removeItem(THEME_PENDING_STORAGE_KEY);
  storage.setItem(THEME_STORAGE_KEY, saved);
}

export function applyTheme(resolved: ResolvedTheme): void {
  if (!isBrowser) return;
  const el = document.documentElement;
  el.classList.toggle("dark", resolved === "dark");
  el.classList.toggle("light", resolved === "light");
}

export function readCachedPalette(): ThemePalette {
  if (!isBrowser) return "golden";
  const stored = window.localStorage.getItem(PALETTE_STORAGE_KEY);
  return isThemePalette(stored) ? normalizeThemePalette(stored) : "golden";
}

export function readPendingPalette(storage: ThemeStorage): ThemePalette | undefined {
  const stored = storage.getItem(PALETTE_PENDING_STORAGE_KEY);
  return isThemePalette(stored) ? normalizeThemePalette(stored) : undefined;
}

function cachePaletteVars(storage: ThemeStorage, palette: ThemePalette): void {
  if (palette.startsWith("#")) {
    storage.setItem(
      PALETTE_VARS_STORAGE_KEY,
      JSON.stringify(deriveCustomPaletteVars(palette as `#${string}`)),
    );
  } else {
    storage.removeItem(PALETTE_VARS_STORAGE_KEY);
  }
}

export function stagePalette(storage: ThemeStorage, next: ThemePalette): void {
  const normalized = normalizeThemePalette(next);
  storage.setItem(PALETTE_STORAGE_KEY, normalized);
  storage.setItem(PALETTE_PENDING_STORAGE_KEY, normalized);
  cachePaletteVars(storage, normalized);
}

export function commitPalette(storage: ThemeStorage, attempted: ThemePalette, saved: ThemePalette): void {
  const normalizedAttempted = normalizeThemePalette(attempted);
  const normalizedSaved = normalizeThemePalette(saved);
  if (readPendingPalette(storage) !== normalizedAttempted) return;
  storage.removeItem(PALETTE_PENDING_STORAGE_KEY);
  storage.setItem(PALETTE_STORAGE_KEY, normalizedSaved);
  cachePaletteVars(storage, normalizedSaved);
}

export function applyPalette(palette: ThemePalette | undefined): void {
  if (!isBrowser) return;
  const el = document.documentElement;
  const normalized = isThemePalette(palette) ? normalizeThemePalette(palette) : "golden";
  if (normalized.startsWith("#")) {
    const vars = deriveCustomPaletteVars(normalized as `#${string}`);
    el.dataset.palette = "custom";
    for (const [key, value] of Object.entries(vars)) {
      el.style.setProperty(key, value);
    }
    try {
      window.localStorage.setItem(PALETTE_VARS_STORAGE_KEY, JSON.stringify(vars));
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  } else {
    el.dataset.palette = normalized;
    for (const key of CUSTOM_VAR_KEYS) {
      el.style.removeProperty(key);
    }
    try {
      window.localStorage.removeItem(PALETTE_VARS_STORAGE_KEY);
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }
}
