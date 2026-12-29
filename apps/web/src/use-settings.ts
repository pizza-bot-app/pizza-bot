import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, type ApiClient } from "@/api-client";
import type { AppSettings, GroundingJudgeSetting, ThemePalette, ThemePreference } from "@pizza-bot/core";
import { DEFAULT_SETTINGS, isThemePalette } from "@pizza-bot/core";
import type { ModelFavorites } from "./model-options.js";
import { useAppToast } from "./components/AppToast.js";
import {
  applyPalette,
  applyTheme,
  commitPalette,
  commitTheme,
  PALETTE_STORAGE_KEY,
  readCachedPalette,
  readCachedTheme,
  readPendingPalette,
  readPendingTheme,
  resolveTheme,
  stagePalette,
  stageThemePreference,
  systemTheme,
  THEME_STORAGE_KEY,
  type ResolvedTheme,
  type ThemeStorage,
} from "./theme-storage.js";

export type { ResolvedTheme } from "./theme-storage.js";
export type PersonaSaveStatus = "idle" | "saving" | "saved" | "error";

export interface UseSettingsResult {
  theme: {
    preference: ThemePreference;
    resolved: ResolvedTheme;
    setPreference: (next: ThemePreference) => void;
  };
  palette: {
    value: ThemePalette;
    setPalette: (next: ThemePalette) => void;
  };
  persona: {
    value: string;
    status: PersonaSaveStatus;
    setValue: (next: string) => void;
    save: () => void;
  };
  features: {
    enableMemories: boolean;
    setFlag: (key: "enableMemories", value: boolean) => void;
  };
  agent: {
    maxToolCalls: number;
    maxSubagentToolCalls: number;
    setToolCallLimit: (key: ToolCallLimitKey, value: number) => void;
    groundingJudge: GroundingJudgeSetting;
    setGroundingJudge: (value: GroundingJudgeSetting) => void;
  };
  favoriteModels: ModelFavorites;
}

export type ToolCallLimitKey = "maxToolCalls" | "maxSubagentToolCalls";

const isBrowser = typeof window !== "undefined";

// One settings resource behind the whole settings surface: a single GET on mount,
// one AppSettings state, and coordinated writes (optimistic + rollback for theme and
// feature flags; explicit save-with-status for the persona textarea).
export function useSettings(client: ApiClient): UseSettingsResult {
  const toast = useAppToast();
  const storage: ThemeStorage | undefined = isBrowser ? window.localStorage : undefined;

  const [settings, setSettings] = useState<AppSettings>(() => ({
    ...DEFAULT_SETTINGS,
    theme: readCachedTheme(),
    palette: readCachedPalette(),
  }));
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(settings.theme));
  const [personaDraft, setPersonaDraft] = useState("");
  const [personaStatus, setPersonaStatus] = useState<PersonaSaveStatus>("idle");
  const confirmedRef = useRef(settings);
  const confirmedVersionsRef = useRef<Partial<Record<keyof AppSettings, number>>>({});
  const requestVersionsRef = useRef<Partial<Record<keyof AppSettings, number>>>({});
  const personaEditedRef = useRef(false);

  useEffect(() => {
    let alive = true;
    // The mount read can land after the user has already changed something, so
    // apply only keys nobody has written yet and leave a typed draft alone.
    const hydrate = (saved: AppSettings, skip: ReadonlySet<keyof AppSettings> = new Set()) => {
      const fresh = Object.fromEntries(
        (Object.keys(saved) as (keyof AppSettings)[])
          .filter((key) => {
            if (skip.has(key) || requestVersionsRef.current[key]) return false;
            // Older backends predate `palette` and omit it from the settings payload.
            if (key === "palette" && !isThemePalette(saved.palette)) return false;
            return true;
          })
          .map((key) => [key, saved[key]]),
      ) as Partial<AppSettings>;
      confirmedRef.current = { ...confirmedRef.current, ...fresh };
      setSettings((s) => ({ ...s, ...fresh }));
      if ("customPromptAddendum" in fresh && !personaEditedRef.current) {
        setPersonaDraft(saved.customPromptAddendum);
      }
    };
    void (async () => {
      // Retry interrupted appearance selections before trusting server state.
      const pendingTheme = storage && readPendingTheme(storage);
      const pendingPalette = storage && readPendingPalette(storage);
      if (pendingTheme || pendingPalette) {
        try {
          const saved = await client.updateSettings({
            ...(pendingTheme ? { theme: pendingTheme } : {}),
            ...(pendingPalette ? { palette: pendingPalette } : {}),
          });
          if (storage && pendingTheme) commitTheme(storage, pendingTheme, saved.theme);
          if (storage && pendingPalette) {
            const effectivePalette = isThemePalette(saved.palette) ? saved.palette : pendingPalette;
            commitPalette(storage, pendingPalette, effectivePalette);
          }
          if (alive) hydrate(saved);
          return;
        } catch (err) {
          console.error("retry appearance settings failed", err);
        }
      }
      try {
        const saved = await client.getSettings();
        if (!alive || !saved) return;
        const skip = new Set<keyof AppSettings>();
        const themeStaged = storage !== undefined && readPendingTheme(storage) !== undefined;
        if (themeStaged) skip.add("theme");
        else if (storage && !requestVersionsRef.current.theme) {
          storage.setItem(THEME_STORAGE_KEY, saved.theme);
        }
        const paletteStaged = storage !== undefined && readPendingPalette(storage) !== undefined;
        if (paletteStaged) skip.add("palette");
        else if (storage && !requestVersionsRef.current.palette && isThemePalette(saved.palette)) {
          storage.setItem(PALETTE_STORAGE_KEY, saved.palette);
        }
        hydrate(saved, skip);
      } catch (err) {
        console.error("load settings failed", err);
      }
    })();
    return () => {
      alive = false;
    };
  }, [client, storage]);

  useEffect(() => {
    if (settings.theme !== "system") {
      applyTheme(settings.theme);
      setResolved(settings.theme);
      return;
    }
    if (!isBrowser) return;
    const mql = window.matchMedia("(prefers-color-scheme: light)");
    const sync = () => {
      const next = systemTheme();
      applyTheme(next);
      setResolved(next);
    };
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, [settings.theme]);

  useEffect(() => {
    applyPalette(settings.palette);
  }, [settings.palette]);

  // Writes overlap, so each response shows only its own key, only while it is
  // that key's newest request. A superseded save still counts as confirmed,
  // because a failure of the newer write rolls back to what the server holds.
  const writeSetting = useCallback(
    <K extends keyof AppSettings>(
      key: K,
      value: AppSettings[K],
      handlers: {
        onSaved?: (saved: AppSettings[K]) => void;
        onFailed: (err: unknown, confirmed: AppSettings[K]) => void;
      },
    ) => {
      const version = (requestVersionsRef.current[key] ?? 0) + 1;
      requestVersionsRef.current[key] = version;
      const isLatest = () => requestVersionsRef.current[key] === version;
      setSettings((s) => ({ ...s, [key]: value }));
      void client
        .updateSettings({ [key]: value })
        .then((saved) => {
          if (version < (confirmedVersionsRef.current[key] ?? 0)) return;
          confirmedVersionsRef.current[key] = version;
          // Older backends may omit newly added keys; keep the attempted value when absent.
          const resolvedValue =
            key === "palette" && !isThemePalette(saved[key]) ? value : saved[key];
          confirmedRef.current = { ...confirmedRef.current, [key]: resolvedValue };
          if (!isLatest()) return;
          setSettings((s) => ({ ...s, [key]: resolvedValue }));
          handlers.onSaved?.(resolvedValue);
        })
        .catch((err: unknown) => {
          if (!isLatest()) return;
          const confirmed = confirmedRef.current[key];
          setSettings((s) => ({ ...s, [key]: confirmed }));
          handlers.onFailed(err, confirmed);
        });
    },
    [client],
  );

  const setPreference = useCallback(
    (next: ThemePreference) => {
      if (storage) stageThemePreference(storage, next);
      writeSetting("theme", next, {
        onSaved: (saved) => {
          if (storage) commitTheme(storage, next, saved);
        },
        onFailed: (err, confirmed) => {
          if (storage) commitTheme(storage, next, confirmed);
          toast({ title: "Couldn't save theme", description: errorMessage(err), tone: "error" });
        },
      });
    },
    [storage, toast, writeSetting],
  );

  const setPalette = useCallback(
    (next: ThemePalette) => {
      if (storage) stagePalette(storage, next);
      writeSetting("palette", next, {
        onSaved: (saved) => {
          if (storage) commitPalette(storage, next, saved);
        },
        onFailed: (err, confirmed) => {
          if (storage) commitPalette(storage, next, confirmed);
          toast({ title: "Couldn't save color palette", description: errorMessage(err), tone: "error" });
        },
      });
    },
    [storage, toast, writeSetting],
  );

  const setFlag = useCallback(
    (key: "enableMemories", value: boolean) => {
      writeSetting(key, value, {
        onFailed: (err) =>
          toast({ title: "Couldn't save that setting", description: errorMessage(err), tone: "error" }),
      });
    },
    [toast, writeSetting],
  );

  const setPersonaValue = useCallback((next: string) => {
    personaEditedRef.current = true;
    setPersonaDraft(next);
    setPersonaStatus("idle");
  }, []);

  const setToolCallLimit = useCallback(
    (key: ToolCallLimitKey, value: number) => {
      writeSetting(key, value, {
        onFailed: (err) =>
          toast({ title: "Couldn't save tool call limit", description: errorMessage(err), tone: "error" }),
      });
    },
    [toast, writeSetting],
  );

  const favoriteIdsRef = useRef(settings.favoriteModels);
  favoriteIdsRef.current = settings.favoriteModels;
  const favoriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Each save returns the whole saved list, so saves run in order and only the
  // newest one replaces the optimistic list.
  const toggleFavoriteModel = useCallback(
    (modelId: string) => {
      const withModel = (ids: readonly string[], favorite: boolean) => {
        const others = ids.filter((id) => id !== modelId);
        return favorite ? [...others, modelId] : others;
      };
      const apply = (next: string[]) => {
        favoriteIdsRef.current = next;
        setSettings((s) => ({ ...s, favoriteModels: next }));
      };
      const favorite = !favoriteIdsRef.current.includes(modelId);
      const version = (requestVersionsRef.current.favoriteModels ?? 0) + 1;
      requestVersionsRef.current.favoriteModels = version;
      const isLatest = () => requestVersionsRef.current.favoriteModels === version;
      apply(withModel(favoriteIdsRef.current, favorite));
      favoriteQueueRef.current = favoriteQueueRef.current.then(async () => {
        try {
          const saved = await client.setFavoriteModel(modelId, favorite);
          confirmedRef.current = { ...confirmedRef.current, favoriteModels: saved };
          if (isLatest()) apply(saved);
        } catch (err) {
          toast({ title: "Couldn't save favorite models", description: errorMessage(err), tone: "error" });
          const saved = await client.getSettings().catch(() => null);
          if (saved) {
            confirmedRef.current = { ...confirmedRef.current, favoriteModels: saved.favoriteModels };
          }
          if (isLatest()) apply(confirmedRef.current.favoriteModels);
        }
      });
    },
    [client, toast],
  );

  const setGroundingJudge = useCallback(
    (value: GroundingJudgeSetting) => {
      writeSetting("groundingJudge", value, {
        onFailed: (err) =>
          toast({ title: "Couldn't save claim checking", description: errorMessage(err), tone: "error" }),
      });
    },
    [toast, writeSetting],
  );

  const savedPersonaRef = useRef(settings.customPromptAddendum);
  savedPersonaRef.current = settings.customPromptAddendum;
  const savePersona = useCallback(() => {
    const draft = personaDraft;
    if (draft === savedPersonaRef.current) return;
    setPersonaStatus("saving");
    writeSetting("customPromptAddendum", draft, {
      onSaved: (saved) => {
        setPersonaDraft(saved);
        setPersonaStatus("saved");
      },
      onFailed: (err) => {
        setPersonaStatus("error");
        toast({ title: "Couldn't save custom instructions", description: errorMessage(err), tone: "error" });
      },
    });
  }, [personaDraft, toast, writeSetting]);

  return useMemo(
    () => ({
      theme: { preference: settings.theme, resolved, setPreference },
      palette: { value: settings.palette, setPalette },
      persona: { value: personaDraft, status: personaStatus, setValue: setPersonaValue, save: savePersona },
      features: {
        enableMemories: settings.enableMemories,
        setFlag,
      },
      agent: {
        maxToolCalls: settings.maxToolCalls,
        maxSubagentToolCalls: settings.maxSubagentToolCalls,
        setToolCallLimit,
        groundingJudge: settings.groundingJudge,
        setGroundingJudge,
      },
      favoriteModels: { ids: settings.favoriteModels, toggle: toggleFavoriteModel },
    }),
    [
      settings.theme,
      settings.palette,
      settings.enableMemories,
      settings.maxToolCalls,
      settings.maxSubagentToolCalls,
      settings.groundingJudge,
      resolved,
      setPreference,
      setPalette,
      personaDraft,
      personaStatus,
      setPersonaValue,
      savePersona,
      setFlag,
      setToolCallLimit,
      settings.favoriteModels,
      toggleFavoriteModel,
      setGroundingJudge,
    ],
  );
}
