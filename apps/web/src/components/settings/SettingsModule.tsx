import { useEffect, useId, useRef, useState } from "react";
import {
  Check,
  KeyRound,
  FolderOpen,
  LayoutGrid,
  Monitor,
  Moon,
  Server,
  Settings,
  SlidersHorizontal,
  Sun,
} from "lucide-react";
import type { GroundingJudgeSetting } from "@pizza-bot/core";
import type { ProviderView, ModelsInfo, StatusInfo } from "@/api-client";
import { ModuleHeader } from "../ModuleHeader.js";
import { getProviderStatus, ProvidersSettings, type LoadFieldOptions } from "./ProvidersSettings.js";
import { L } from "../../lexicon.js";
import type { ModelFavorites } from "../../model-options.js";
import { applyPalette, type ThemePalette, type ThemePreference } from "../../theme-storage.js";
import type { ThemePalettePreset } from "@pizza-bot/core";
import type { DesktopConnection } from "../../use-desktop-connection.js";
import { useIsMobile } from "../../use-is-mobile.js";
import { useTabReselect } from "../../use-tab-reselect.js";
import type { ToolCallLimitKey } from "../../use-settings.js";
import { ConnectionSettings } from "./ConnectionSettings.js";
import { LocalFoldersSettings } from "./LocalFoldersSettings.js";
import { PushNotificationSettings } from "./PushNotificationSettings.js";
import { resolveToolCallLimitEdit, toolCallLimitDraft } from "./tool-call-limit.js";
import type { ApiClient } from "@/api-client";
import type { PushNotifications } from "@/push-notifications";

export interface SettingsModuleProps {
  client: ApiClient;
  theme: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  palette: ThemePalette;
  onPaletteChange: (next: ThemePalette) => void;
  persona: string;
  personaStatus: "idle" | "saving" | "saved" | "error";
  onPersonaChange: (next: string) => void;
  onPersonaSave: () => void;
  providers: ProviderView[];
  providerStatuses?: StatusInfo["inference"]["providers"];
  models: ModelsInfo;
  allModels: ModelsInfo;
  defaultModel: string | null;
  onProviderSave: (
    id: string,
    config: { method: string; values: Record<string, string> },
  ) => Promise<unknown>;
  onProviderRemove: (id: string) => Promise<unknown>;
  onLoadProviderFieldOptions: LoadFieldOptions;
  onRetryModels: () => Promise<unknown>;
  onSetDefaultModel: (model: string | null) => Promise<unknown>;
  favoriteModels: ModelFavorites;
  enableMemories: boolean;
  onFeatureToggle: (key: "enableMemories", value: boolean) => void;
  maxToolCalls: number;
  maxSubagentToolCalls: number;
  onToolCallLimitChange: (key: ToolCallLimitKey, value: number) => void;
  groundingJudge: GroundingJudgeSetting;
  onGroundingJudgeChange: (value: GroundingJudgeSetting) => void;
  notificationsAvailable: boolean;
  notifyOnRunCompletion: boolean;
  notifyOnActionRequired: boolean;
  onNotificationToggle: (
    key: "notifyOnRunCompletion" | "notifyOnActionRequired",
    value: boolean,
  ) => void;
  pushNotifications?: PushNotifications;
  category: SettingsCategory;
  onCategoryChange: (category: SettingsCategory) => void;
  connection?: DesktopConnection;
  runningCount: number;
}

const THEME_OPTIONS: { value: ThemePreference; label: string; icon: typeof Sun }[] = [
  { value: "light", label: L.themeLight, icon: Sun },
  { value: "dark", label: L.themeDark, icon: Moon },
  { value: "system", label: L.themeSystem, icon: Monitor },
];

const PALETTE_PRESETS: {
  value: ThemePalettePreset;
  label: string;
  swatch: string;
}[] = [
  { value: "golden", label: L.paletteGolden, swatch: "oklch(0.76 0.16 74)" },
  { value: "parlor", label: L.paletteParlor, swatch: "oklch(0.66 0.13 185)" },
  { value: "tomato", label: L.paletteTomato, swatch: "oklch(0.65 0.18 32)" },
  { value: "sage", label: L.paletteSage, swatch: "oklch(0.65 0.13 152)" },
  { value: "cobalt", label: L.paletteCobalt, swatch: "oklch(0.64 0.16 256)" },
  { value: "neutral", label: L.paletteNeutral, swatch: "oklch(0.52 0 0)" },
];

const DEFAULT_CUSTOM_HEX = "#e8741e";

function AccentPalettePicker({
  palette,
  onPaletteChange,
}: {
  palette: ThemePalette;
  onPaletteChange: (next: ThemePalette) => void;
}) {
  const isCustom = palette.startsWith("#");
  const [customHex, setCustomHex] = useState<string>(isCustom ? palette : DEFAULT_CUSTOM_HEX);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingCustomRef = useRef<`#${string}` | undefined>(undefined);
  const onPaletteChangeRef = useRef(onPaletteChange);
  onPaletteChangeRef.current = onPaletteChange;

  useEffect(() => {
    if (palette.startsWith("#")) setCustomHex(palette);
  }, [palette]);

  useEffect(
    () => () => {
      clearTimeout(saveTimerRef.current);
      if (pendingCustomRef.current) {
        const pending = pendingCustomRef.current;
        pendingCustomRef.current = undefined;
        onPaletteChangeRef.current(pending);
      }
    },
    [],
  );

  const handleCustomPick = (hex: string) => {
    const normalized = hex.toLowerCase() as `#${string}`;
    setCustomHex(normalized);
    pendingCustomRef.current = normalized;
    // Live-preview at 60fps while dragging the color wheel; debounce persistence.
    applyPalette(normalized);
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      pendingCustomRef.current = undefined;
      onPaletteChangeRef.current(normalized);
    }, 180);
  };

  return (
    <div className="settings-palettes" role="group" aria-label={L.paletteLabel}>
      {PALETTE_PRESETS.map(({ value, label, swatch }) => {
        const active = palette === value;
        return (
          <button
            type="button"
            key={value}
            className={`palette-pill${active ? " active" : ""}`}
            aria-pressed={active}
            onClick={() => {
              clearTimeout(saveTimerRef.current);
              pendingCustomRef.current = undefined;
              applyPalette(value);
              onPaletteChange(value);
            }}
          >
            <span className="palette-dot" style={{ background: swatch }} aria-hidden="true">
              {active && <Check size={11} strokeWidth={3} />}
            </span>
            <span className="palette-pill-label">{label}</span>
          </button>
        );
      })}
      <label className={`palette-pill palette-pill-custom${isCustom ? " active" : ""}`}>
        <input
          type="color"
          className="palette-color-input"
          value={customHex}
          aria-label={L.paletteCustom}
          onChange={(event) => handleCustomPick(event.target.value)}
        />
        <span
          className={`palette-dot${isCustom ? "" : " palette-dot-rainbow"}`}
          style={isCustom ? { background: customHex } : undefined}
          aria-hidden="true"
        >
          {isCustom && <Check size={11} strokeWidth={3} />}
        </span>
        <span className="palette-pill-label">{isCustom ? customHex.toUpperCase() : L.paletteCustom}</span>
      </label>
    </div>
  );
}

export type SettingsCategory = "general" | "providers" | "files" | "connection";

const SETTINGS_CATEGORIES: {
  id: SettingsCategory;
  label: string;
  icon: typeof Settings;
}[] = [
  { id: "general", label: L.settingsGeneralCategory, icon: Settings },
  { id: "providers", label: L.settingsProvidersCategory, icon: KeyRound },
  { id: "files", label: L.settingsFilesCategory, icon: FolderOpen },
];

interface ToolCallLimitSettingProps {
  label: string;
  hint: string;
  value: number;
  onChange: (value: number) => void;
}

function ToolCallLimitSetting({ label, hint, value, onChange }: ToolCallLimitSettingProps) {
  const [draft, setDraft] = useState(() => toolCallLimitDraft(value));
  const [invalid, setInvalid] = useState(false);
  const errorId = `${useId()}-error`;

  useEffect(() => {
    setDraft(toolCallLimitDraft(value));
    setInvalid(false);
  }, [value]);

  // A text input keeps the raw draft: `type="number"` reports "" for text it cannot
  // parse ("1e", "-"), which is indistinguishable from the empty "no limit" field.
  const save = () => {
    const edit = resolveToolCallLimitEdit(draft, value);
    setInvalid(edit.kind === "invalid");
    if (edit.kind === "invalid") return;
    setDraft(toolCallLimitDraft(edit.kind === "save" ? edit.value : value));
    if (edit.kind === "save") onChange(edit.value);
  };

  return (
    <div className="settings-row settings-row-adaptive">
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        <div className="settings-row-hint">{hint}</div>
        {invalid && (
          <div className="settings-row-hint error" id={errorId}>
            {L.toolCallLimitInvalid}
          </div>
        )}
      </div>
      <div className="settings-limit-control">
        <input
          className={`settings-number-input${invalid ? " invalid" : ""}`}
          type="text"
          inputMode="numeric"
          value={draft}
          placeholder={L.noToolCallLimitLabel}
          onChange={(event) => {
            setDraft(event.target.value);
            setInvalid(false);
          }}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          aria-label={label}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
        />
      </div>
    </div>
  );
}

export function SettingsModule({
  client,
  theme,
  onThemeChange,
  palette,
  onPaletteChange,
  persona,
  personaStatus,
  onPersonaChange,
  onPersonaSave,
  providers,
  providerStatuses,
  models,
  allModels,
  defaultModel,
  onProviderSave,
  onProviderRemove,
  onLoadProviderFieldOptions,
  onRetryModels,
  onSetDefaultModel,
  favoriteModels,
  enableMemories,
  onFeatureToggle,
  maxToolCalls,
  maxSubagentToolCalls,
  onToolCallLimitChange,
  groundingJudge,
  onGroundingJudgeChange,
  notificationsAvailable,
  notifyOnRunCompletion,
  notifyOnActionRequired,
  onNotificationToggle,
  pushNotifications,
  category,
  onCategoryChange,
  connection,
  runningCount,
}: SettingsModuleProps) {
  const isMobile = useIsMobile();
  const judgeGroups = [
    { label: L.groundingJudgeDecisionModels, options: models.decisionModels ?? [] },
    { label: L.groundingJudgeChatModels, options: models.models },
  ].filter(({ options }) => options.length > 0);
  const [providerId, setProviderId] = useState<string | null>(null);
  const selectedProviderId = providers.some((provider) => provider.id === providerId)
    ? providerId
    : null;

  useTabReselect(() => {
    if (isMobile && category === "providers" && selectedProviderId !== null) {
      setProviderId(null);
    }
  });

  const showProviders = (nextProviderId: string | null) => {
    onCategoryChange("providers");
    setProviderId(nextProviderId);
  };
  const categories = connection
    ? [
        ...SETTINGS_CATEGORIES,
        { id: "connection" as const, label: L.settingsConnectionCategory, icon: Server },
      ]
    : SETTINGS_CATEGORIES;

  return (
    <div
      className={`module settings-module${
        isMobile && category === "providers" && selectedProviderId !== null
          ? " mobile-provider-detail"
          : ""
      }`}
    >
      <ModuleHeader icon={<SlidersHorizontal size={18} />} title={L.settingsSection} />
      <div className="module-body settings-module-body">
        <nav className="settings-nav" aria-label={L.settingsCategoriesLabel}>
          {categories.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              className={`settings-nav-item${category === id ? " active" : ""}`}
              aria-current={
                category === id && (id !== "providers" || selectedProviderId === null)
                  ? "page"
                  : undefined
              }
              aria-expanded={id === "providers" ? category === "providers" : undefined}
              onClick={() => {
                if (id === "providers") showProviders(null);
                else onCategoryChange(id);
              }}
            >
              <Icon size={17} />
              <span>{label}</span>
            </button>
          ))}
          {category === "providers" && (
            <div
              className="settings-provider-nav"
              role="group"
              aria-label={L.providerNavigationLabel}
            >
              <button
                type="button"
                className={`settings-provider-nav-item${selectedProviderId === null ? " active" : ""}`}
                aria-current={selectedProviderId === null ? "page" : undefined}
                onClick={() => setProviderId(null)}
              >
                <LayoutGrid size={14} />
                <span>{L.providerOverview}</span>
              </button>
              {providers.map((provider) => {
                const status = getProviderStatus(
                  provider,
                  allModels.providers?.find((catalog) => catalog.provider === provider.id),
                  providerStatuses?.find((candidate) => candidate.name === provider.id),
                );
                return (
                  <button
                    type="button"
                    key={provider.id}
                    className={`settings-provider-nav-item${
                      selectedProviderId === provider.id ? " active" : ""
                    }`}
                    aria-current={selectedProviderId === provider.id ? "page" : undefined}
                    onClick={() => setProviderId(provider.id)}
                    title={`${provider.label}: ${status.label}`}
                    aria-label={`${provider.label}: ${status.label}`}
                  >
                    <span
                      className={`settings-provider-status-dot ${status.tone}`}
                      aria-hidden="true"
                    />
                    <span>{provider.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </nav>
        <div className="settings-body">
          {category === "general" ? (
            <>
              <section className="settings-group settings-stack">
                <h2 className="settings-group-title">{L.appearanceTitle}</h2>
                <div className="settings-row settings-row-adaptive">
                  <div className="settings-row-text">
                    <div className="settings-row-label">{L.themeLabel}</div>
                    <div className="settings-row-hint">{L.themeHint}</div>
                  </div>
                  <div className="segmented settings-theme-toggle" role="group" aria-label={L.themeLabel}>
                    {THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
                      <button
                        type="button"
                        key={value}
                        className={`segmented-btn${theme === value ? " active" : ""}`}
                        aria-pressed={theme === value}
                        onClick={() => onThemeChange(value)}
                      >
                        <Icon size={14} /> {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="settings-row settings-row-stacked">
                  <div className="settings-row-text">
                    <div className="settings-row-label">{L.paletteLabel}</div>
                    <div className="settings-row-hint">{L.paletteHint}</div>
                  </div>
                  <AccentPalettePicker palette={palette} onPaletteChange={onPaletteChange} />
                </div>
              </section>

              <section className="settings-group">
                <h2 className="settings-group-title">{L.personaTitle}</h2>
                <div className="settings-row settings-row-stacked">
                  <div className="settings-row-text">
                    <div className="settings-row-label">{L.personaLabel}</div>
                    <div className="settings-row-hint">{L.personaHint}</div>
                  </div>
                  <textarea
                    className="settings-persona-input"
                    rows={5}
                    value={persona}
                    placeholder={L.personaPlaceholder}
                    onChange={(e) => onPersonaChange(e.target.value)}
                    onBlur={onPersonaSave}
                    aria-label={L.personaLabel}
                  />
                  <div className="settings-persona-status" aria-live="polite">
                    {personaStatus === "saving" ? L.personaSaving : personaStatus === "saved" ? L.personaSaved : ""}
                  </div>
                </div>
              </section>

              <section className="settings-group settings-stack">
                <h2 className="settings-group-title">{L.featuresTitle}</h2>
                {(
                  [
                    { key: "enableMemories", label: L.enableMemoriesLabel, hint: L.enableMemoriesHint, value: enableMemories },
                  ] as const
                ).map(({ key, label, hint, value }) => (
                  <div className="settings-row" key={key}>
                    <div className="settings-row-text">
                      <div className="settings-row-label">{label}</div>
                      <div className="settings-row-hint">{hint}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      className="switch"
                      aria-checked={value}
                      aria-label={label}
                      onClick={() => onFeatureToggle(key, !value)}
                    />
                  </div>
                ))}
              </section>

              <section className="settings-group settings-stack">
                <h2 className="settings-group-title">{L.agentTitle}</h2>
                <ToolCallLimitSetting
                  label={L.maxToolCallsLabel}
                  hint={L.maxToolCallsHint}
                  value={maxToolCalls}
                  onChange={(value) => onToolCallLimitChange("maxToolCalls", value)}
                />
                <ToolCallLimitSetting
                  label={L.maxSubagentToolCallsLabel}
                  hint={L.maxSubagentToolCallsHint}
                  value={maxSubagentToolCalls}
                  onChange={(value) => onToolCallLimitChange("maxSubagentToolCalls", value)}
                />
                <div className="settings-row">
                  <div className="settings-row-text">
                    <label className="settings-row-label" htmlFor="grounding-judge">
                      {L.groundingJudgeLabel}
                    </label>
                    <div className="settings-row-hint">{L.groundingJudgeHint}</div>
                  </div>
                  <select
                    id="grounding-judge"
                    className="field-input"
                    value={groundingJudge}
                    onChange={(e) => onGroundingJudgeChange(e.target.value)}
                  >
                    <option value="off">{L.groundingJudgeOff}</option>
                    <option value="auto">{L.groundingJudgeAuto}</option>
                    {judgeGroups.map(({ label, options }) => (
                      <optgroup key={label} label={label}>
                        {options.map((model) => (
                          <option key={model.id} value={model.id}>
                            {model.displayName}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    {groundingJudge !== "off" &&
                      groundingJudge !== "auto" &&
                      !judgeGroups.some(({ options }) => options.some((model) => model.id === groundingJudge)) && (
                        <option value={groundingJudge}>{groundingJudge}</option>
                      )}
                  </select>
                </div>
              </section>

              {!notificationsAvailable &&
                pushNotifications &&
                pushNotifications.status !== "unsupported" && (
                  <PushNotificationSettings push={pushNotifications} />
                )}

              {notificationsAvailable && (
                <section className="settings-group settings-stack">
                  <h2 className="settings-group-title">{L.notificationsTitle}</h2>
                  {(
                    [
                      {
                        key: "notifyOnRunCompletion",
                        label: L.notifyOnRunCompletionLabel,
                        hint: L.notifyOnRunCompletionHint,
                        value: notifyOnRunCompletion,
                      },
                      {
                        key: "notifyOnActionRequired",
                        label: L.notifyOnActionRequiredLabel,
                        hint: L.notifyOnActionRequiredHint,
                        value: notifyOnActionRequired,
                      },
                    ] as const
                  ).map(({ key, label, hint, value }) => (
                    <div className="settings-row" key={key}>
                      <div className="settings-row-text">
                        <div className="settings-row-label">{label}</div>
                        <div className="settings-row-hint">{hint}</div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        className="switch"
                        aria-checked={value}
                        aria-label={label}
                        onClick={() => onNotificationToggle(key, !value)}
                      />
                    </div>
                  ))}
                </section>
              )}
            </>
          ) : category === "providers" ? (
            <ProvidersSettings
              providers={providers}
              providerStatuses={providerStatuses}
              models={models}
              allModels={allModels}
              defaultModel={defaultModel}
              onSave={onProviderSave}
              onRemove={onProviderRemove}
              onLoadFieldOptions={onLoadProviderFieldOptions}
              onRetryModels={onRetryModels}
              onSetDefault={onSetDefaultModel}
              favoriteModels={favoriteModels}
              selectedProviderId={selectedProviderId}
              onSelectProvider={setProviderId}
            />
          ) : category === "files" ? (
            <LocalFoldersSettings
              client={client}
              canPickDirectory={connection?.state?.mode === "local"}
            />
          ) : connection ? (
            <ConnectionSettings connection={connection} runningCount={runningCount} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
