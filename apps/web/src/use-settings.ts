import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, type ApiClient } from "@/api-client";
import type { AppSettings, ThemePreference } from "@pizza-bot/core";
import { DEFAULT_SETTINGS } from "@pizza-bot/core";
import { useAppToast } from "./components/AppToast.js";
import {
  applyTheme,
  commitTheme,
  readCachedTheme,
  readPendingTheme,
  resolveTheme,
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
  persona: {
    value: string;
    status: PersonaSaveStatus;
    setValue: (next: string) => void;
    save: () => void;
  };
  features: {
    enableMemories: boolean;
    enableAutomations: boolean;
    setFlag: (key: "enableMemories" | "enableAutomations", value: boolean) => void;
  };
  agent: {
    maxToolCalls: number;
    maxSubagentToolCalls: number;
    setToolCallLimit: (key: ToolCallLimitKey, value: number) => void;
  };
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
  }));
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(settings.theme));
  const [personaDraft, setPersonaDraft] = useState("");
  const [personaStatus, setPersonaStatus] = useState<PersonaSaveStatus>("idle");
  const confirmedRef = useRef(settings);
  const requestVersionsRef = useRef<Partial<Record<keyof AppSettings, number>>>({});

  useEffect(() => {
    let alive = true;
    void (async () => {
      // Retry an interrupted theme selection before trusting server state.
      const pending = storage && readPendingTheme(storage);
      if (pending) {
        try {
          const saved = await client.updateSettings({ theme: pending });
          if (storage) commitTheme(storage, pending, saved.theme);
          if (alive) {
            confirmedRef.current = saved;
            setSettings(saved);
            setPersonaDraft(saved.customPromptAddendum);
          }
          return;
        } catch (err) {
          console.error("retry theme failed", err);
        }
      }
      try {
        const saved = await client.getSettings();
        if (!alive || !saved || (storage && readPendingTheme(storage))) return;
        if (storage) storage.setItem(THEME_STORAGE_KEY, saved.theme);
        confirmedRef.current = saved;
        setSettings(saved);
        setPersonaDraft(saved.customPromptAddendum);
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

  // Writes overlap, so each response applies only its own key, only while it is
  // that key's newest request; failures roll back to the last confirmed value.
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
          if (!isLatest()) return;
          confirmedRef.current = { ...confirmedRef.current, [key]: saved[key] };
          setSettings((s) => ({ ...s, [key]: saved[key] }));
          handlers.onSaved?.(saved[key]);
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

  const setFlag = useCallback(
    (key: "enableMemories" | "enableAutomations", value: boolean) => {
      writeSetting(key, value, {
        onFailed: (err) =>
          toast({ title: "Couldn't save that setting", description: errorMessage(err), tone: "error" }),
      });
    },
    [toast, writeSetting],
  );

  const setPersonaValue = useCallback((next: string) => {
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
      persona: { value: personaDraft, status: personaStatus, setValue: setPersonaValue, save: savePersona },
      features: {
        enableMemories: settings.enableMemories,
        enableAutomations: settings.enableAutomations,
        setFlag,
      },
      agent: {
        maxToolCalls: settings.maxToolCalls,
        maxSubagentToolCalls: settings.maxSubagentToolCalls,
        setToolCallLimit,
      },
    }),
    [
      settings.theme,
      settings.enableMemories,
      settings.enableAutomations,
      settings.maxToolCalls,
      settings.maxSubagentToolCalls,
      resolved,
      setPreference,
      personaDraft,
      personaStatus,
      setPersonaValue,
      savePersona,
      setFlag,
      setToolCallLimit,
    ],
  );
}
