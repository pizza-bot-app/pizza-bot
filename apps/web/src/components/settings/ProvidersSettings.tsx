import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, RefreshCw, Search, X } from "lucide-react";
import { errorMessage, SECRET_UNCHANGED } from "@/api-client";
import type {
  ProviderView,
  ProviderConfigView,
  ProviderFieldOptionsView,
  ModelsInfo,
  StatusInfo,
} from "@/api-client";
import type {
  ModelCatalogStatus,
  ProviderAuthField,
  ProviderAuthMethod,
  ProviderFieldOption,
} from "@pizza-bot/core";
import { isEnvReference } from "@pizza-bot/core";
import { L } from "../../lexicon.js";
import type { ModelFavorites } from "../../model-options.js";
import { DetailHeader } from "../DetailHeader.js";
import { FavoriteModelButton } from "../FavoriteModelButton.js";
import { ModelCombobox } from "../ModelCombobox.js";
import { useAppToast } from "../AppToast.js";
import { useIsMobile } from "../../use-is-mobile.js";
import { useSwipeBack } from "../../use-swipe-back.js";

export type LoadFieldOptions = (
  providerId: string,
  fieldKey: string,
) => Promise<ProviderFieldOptionsView>;

// Secret inputs never receive stored values. Desktop stores raw keys in the OS
// keychain; browser mode accepts only an environment-variable reference.
export interface ProvidersSettingsProps {
  providers: ProviderView[];
  models: ModelsInfo;
  allModels: ModelsInfo;
  defaultModel: string | null;
  onSave: (
    id: string,
    config: { method: string; values: Record<string, string> },
  ) => Promise<unknown>;
  onRemove: (id: string) => Promise<unknown>;
  onLoadFieldOptions: LoadFieldOptions;
  onRetryModels: () => Promise<unknown>;
  onSetDefault: (model: string | null) => Promise<unknown>;
  favoriteModels: ModelFavorites;
  selectedProviderId: string | null;
  onSelectProvider: (id: string | null) => void;
  providerStatuses?: StatusInfo["inference"]["providers"];
}

export interface ProviderStatus {
  label: string;
  tone: "configured" | "available" | "unconfigured" | "unavailable" | "error";
}

export interface ProviderSummaryEntry {
  provider: ProviderView;
  catalog?: ModelCatalogStatus;
  health?: StatusInfo["inference"]["providers"][number];
  status: ProviderStatus;
  modelCount: number;
}

export function getProviderStatus(
  provider: ProviderView,
  catalog?: ModelCatalogStatus,
  health?: StatusInfo["inference"]["providers"][number],
): ProviderStatus {
  if (providerHasUnavailableSecret(provider)) {
    return { label: L.providerNeedsAttentionBadge, tone: "error" };
  }
  const envActive =
    health?.status === "connected" ||
    (catalog !== undefined &&
      (catalog.status === "ready" ||
        catalog.status === "degraded" ||
        (catalog.status === "error" && catalog.code !== "credentials")));
  if (catalog?.status === "error") {
    if (provider.config) {
      return { label: L.providerUnavailableBadge, tone: "error" };
    }
    if (provider.availableWithoutConfig) {
      return { label: L.providerUnavailableBadge, tone: "unavailable" };
    }
    if (catalog.code !== "credentials") {
      return { label: L.providerUnavailableBadge, tone: "error" };
    }
  }
  if (
    health?.status === "unavailable" &&
    (provider.config || provider.availableWithoutConfig || envActive)
  ) {
    return { label: L.providerUnavailableBadge, tone: "unavailable" };
  }
  if (provider.config) return { label: L.providerConfiguredBadge, tone: "configured" };
  if (provider.availableWithoutConfig || envActive) {
    return { label: L.providerAvailableBadge, tone: "available" };
  }
  return { label: L.providerNotConfiguredBadge, tone: "unconfigured" };
}

export function isActiveProvider(
  provider: ProviderView,
  status: ProviderStatus,
): boolean {
  return (
    provider.config !== undefined ||
    status.tone === "configured" ||
    status.tone === "available" ||
    status.tone === "error"
  );
}

export function groupProviders(
  providers: readonly ProviderView[],
  allModels: ModelsInfo,
  providerStatuses?: StatusInfo["inference"]["providers"],
  query = "",
): { active: ProviderSummaryEntry[]; more: ProviderSummaryEntry[] } {
  const normalized = query.trim().toLowerCase();
  const catalogByProvider = new Map(
    (allModels.providers ?? []).map((catalog) => [catalog.provider, catalog]),
  );
  const healthByProvider = new Map(
    (providerStatuses ?? []).map((status) => [status.name, status]),
  );
  const modelCounts = new Map<string, number>();
  for (const model of allModels.models) {
    modelCounts.set(model.provider, (modelCounts.get(model.provider) ?? 0) + 1);
  }

  const active: ProviderSummaryEntry[] = [];
  const more: ProviderSummaryEntry[] = [];
  for (const provider of providers) {
    if (
      normalized &&
      !`${provider.label} ${provider.id}`.toLowerCase().includes(normalized)
    ) {
      continue;
    }
    const catalog = catalogByProvider.get(provider.id);
    const health = healthByProvider.get(provider.id);
    const status = getProviderStatus(provider, catalog, health);
    const entry: ProviderSummaryEntry = {
      provider,
      catalog,
      health,
      status,
      modelCount: modelCounts.get(provider.id) ?? 0,
    };
    if (isActiveProvider(provider, status)) active.push(entry);
    else more.push(entry);
  }
  return { active, more };
}

export function ProvidersSettings({
  providers,
  models,
  allModels,
  defaultModel,
  onSave,
  onRemove,
  onLoadFieldOptions,
  onRetryModels,
  onSetDefault,
  favoriteModels,
  selectedProviderId,
  onSelectProvider,
  providerStatuses,
}: ProvidersSettingsProps) {
  const isMobile = useIsMobile();
  const [activePanel, setActivePanel] = useState<HTMLDivElement | null>(null);
  const [providerQuery, setProviderQuery] = useState("");
  useSwipeBack(activePanel, {
    enabled: isMobile && selectedProviderId !== null,
    onBack: () => onSelectProvider(null),
  });

  const { active: activeProviders, more: moreProviders } = useMemo(
    () => groupProviders(providers, allModels, providerStatuses, providerQuery),
    [providers, allModels, providerStatuses, providerQuery],
  );
  const normalizedQuery = providerQuery.trim();
  const showGroupHeadings = activeProviders.length > 0;

  return (
    <section className="settings-group settings-provider-group">
      <h2 className="settings-group-title">{L.providersTitle}</h2>

      <div className="settings-provider-overview-panel" hidden={selectedProviderId !== null}>
        <DefaultModelRow
          models={models}
          defaultModel={defaultModel}
          onSetDefault={onSetDefault}
          favoriteModels={favoriteModels}
        />
        {providers.length > 0 && (
          <div className="sidebar-search-wrap settings-provider-search">
            <Search size={15} className="sidebar-search-icon" />
            <input
              className="sidebar-search"
              aria-label={L.providerSearchLabel}
              placeholder={L.providerSearchPlaceholder}
              value={providerQuery}
              onChange={(event) => setProviderQuery(event.target.value)}
            />
            {providerQuery && (
              <button
                type="button"
                className="sidebar-search-clear"
                aria-label={L.providerSearchClear}
                onClick={() => setProviderQuery("")}
              >
                <X size={14} />
              </button>
            )}
          </div>
        )}
        <div className="settings-provider-sections">
          {activeProviders.length > 0 && (
            <div className="settings-provider-section" role="group" aria-label={L.providersActiveGroup}>
              <h3 className="settings-provider-section-title">{L.providersActiveGroup}</h3>
              <div className="settings-provider-overview">
                {activeProviders.map((entry) => (
                  <ProviderSummary
                    key={entry.provider.id}
                    provider={entry.provider}
                    status={entry.status}
                    modelCount={entry.modelCount}
                    onSelect={() => onSelectProvider(entry.provider.id)}
                  />
                ))}
              </div>
            </div>
          )}
          {moreProviders.length > 0 && (
            <div
              className="settings-provider-section"
              role={showGroupHeadings ? "group" : undefined}
              aria-label={showGroupHeadings ? L.providersMoreGroup : undefined}
            >
              {showGroupHeadings && (
                <h3 className="settings-provider-section-title">{L.providersMoreGroup}</h3>
              )}
              <div className="settings-provider-overview">
                {moreProviders.map((entry) => (
                  <ProviderSummary
                    key={entry.provider.id}
                    provider={entry.provider}
                    status={entry.status}
                    modelCount={entry.modelCount}
                    onSelect={() => onSelectProvider(entry.provider.id)}
                  />
                ))}
              </div>
            </div>
          )}
          {normalizedQuery && activeProviders.length === 0 && moreProviders.length === 0 && (
            <div className="settings-provider-empty">{L.providerSearchEmpty}</div>
          )}
        </div>
      </div>

      {providers.map((p) => (
        <div
          key={p.id}
          ref={selectedProviderId === p.id ? setActivePanel : undefined}
          className="settings-provider-panel"
          hidden={selectedProviderId !== p.id}
        >
          <DetailHeader
            inline
            backLabel={L.settingsProvidersCategory}
            onBack={() => onSelectProvider(null)}
            className="settings-provider-header"
          />
          <ProviderRow
            provider={p}
            models={allModels.models.filter((model) => model.provider === p.id)}
            catalog={allModels.providers?.find((catalog) => catalog.provider === p.id)}
            health={providerStatuses?.find((status) => status.name === p.id)}
            onSave={onSave}
            onRemove={onRemove}
            onLoadFieldOptions={onLoadFieldOptions}
            onRetryModels={onRetryModels}
            favoriteModels={favoriteModels}
          />
        </div>
      ))}
    </section>
  );
}

function ProviderSummary({
  provider,
  status,
  modelCount,
  onSelect,
}: {
  provider: ProviderView;
  status: ProviderStatus;
  modelCount: number;
  onSelect: () => void;
}) {
  const showModelCount = modelCount > 0 || status.tone !== "unconfigured";
  const modelSummary = `${modelCount} model${modelCount === 1 ? "" : "s"}`;

  return (
    <button type="button" className="settings-provider-summary" onClick={onSelect}>
      <span className="settings-provider-summary-main">
        <span className="settings-provider-summary-heading">
          <span className="settings-provider-name">{provider.label}</span>
          <span className={`provenance-badge ${status.tone}`}>{status.label}</span>
        </span>
        {showModelCount && <span className="settings-row-hint">{modelSummary}</span>}
      </span>
      <ChevronRight size={17} aria-hidden="true" />
    </button>
  );
}

function DefaultModelRow({
  models,
  defaultModel,
  onSetDefault,
  favoriteModels,
}: {
  models: ModelsInfo;
  defaultModel: string | null;
  onSetDefault: (model: string | null) => Promise<unknown>;
  favoriteModels: ModelFavorites;
}) {
  const notify = useAppToast();
  const [busy, setBusy] = useState(false);
  const automaticModel = models.models.find((model) => model.id === models.automatic);
  const savedModelUnavailable =
    defaultModel !== null && !models.models.some((model) => model.id === defaultModel);
  const change = async (value: string) => {
    setBusy(true);
    try {
      await onSetDefault(value === "" ? null : value);
      notify({ title: "Default model updated", tone: "success" });
    } catch (cause) {
      notify({
        title: "Could not update default model",
        description: cause instanceof Error ? cause.message : undefined,
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings-row settings-row-stacked">
      <div className="settings-row-text">
        <div className="settings-row-label">{L.defaultModelLabel}</div>
        <div className="settings-row-hint">{L.defaultModelHint}</div>
      </div>
      <ModelCombobox
        className="settings-provider-default"
        models={models.models}
        providerLabels={models.providerLabels}
        favorites={favoriteModels}
        value={defaultModel ?? ""}
        emptyOption={{
          label: `${L.defaultModelServerFallback}${automaticModel ? ` - ${automaticModel.displayName}` : ""}`,
        }}
        unavailableOption={
          savedModelUnavailable
            ? { value: defaultModel, label: `${defaultModel} (currently unavailable)` }
            : undefined
        }
        disabled={busy}
        onChange={(value) => void change(value)}
      />
    </div>
  );
}

function ProviderRow({
  provider,
  models,
  catalog,
  health,
  onSave,
  onRemove,
  onLoadFieldOptions,
  onRetryModels,
  favoriteModels,
}: {
  provider: ProviderView;
  models: ModelsInfo["models"];
  catalog?: ModelCatalogStatus;
  health?: StatusInfo["inference"]["providers"][number];
  onSave: (
    id: string,
    config: { method: string; values: Record<string, string> },
  ) => Promise<unknown>;
  onRemove: (id: string) => Promise<unknown>;
  onLoadFieldOptions: LoadFieldOptions;
  onRetryModels: () => Promise<unknown>;
  favoriteModels: ModelFavorites;
}) {
  const notify = useAppToast();
  const methods = provider.authSchema ?? [];
  const configured = provider.config !== undefined;
  const status = getProviderStatus(provider, catalog, health);

  const serverMethodId = provider.config?.method ?? methods[0]?.id ?? "";
  const [methodId, setMethodId] = useState(serverMethodId);
  const lastServerMethodId = useRef(serverMethodId);
  useEffect(() => {
    const previous = lastServerMethodId.current;
    if (previous === serverMethodId) return;
    lastServerMethodId.current = serverMethodId;
    setMethodId((current) => syncedMethodId(current, previous, serverMethodId));
  }, [serverMethodId]);
  const method = methods.find((m) => m.id === methodId) ?? methods[0];

  const seed = useMemo(() => seedValues(method, provider.config), [method, provider.config]);
  const [values, setValues] = useState<Record<string, string>>(seed);
  const lastSeed = useRef(seed);
  useEffect(() => {
    const previous = lastSeed.current;
    if (previous === seed) return;
    lastSeed.current = seed;
    setValues((current) => syncedValues(current, previous, seed));
  }, [seed]);
  const [saving, setSaving] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const localSecretStore = isDesktop();

  const [dynamicOptions, setDynamicOptions] = useState<
    Record<string, readonly ProviderFieldOption[]>
  >({});
  useEffect(() => {
    let cancelled = false;
    for (const field of method?.fields ?? []) {
      if (field.optionsSource !== "dynamic") continue;
      onLoadFieldOptions(provider.id, field.key).then(
        ({ options, selected }) => {
          if (cancelled) return;
          setDynamicOptions((prev) => ({ ...prev, [field.key]: options }));
          setValues((prev) =>
            prev[field.key]
              ? prev
              : { ...prev, [field.key]: selected ?? options[0]?.value ?? "" },
          );
        },
        (e: unknown) => {
          if (!cancelled) setError(errorMessage(e) ?? `Could not load ${field.label} choices`);
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [method, provider.id, provider.config, onLoadFieldOptions]);

  const onMethodChange = (id: string) => {
    setMethodId(id);
    setValues(seedValues(methods.find((m) => m.id === id), provider.config));
  };

  const secretHasStored = useMemo(
    () => new Set(secretKeysWithStoredValue(method, provider.config, !localSecretStore)),
    [localSecretStore, method, provider.config],
  );
  const unavailableSecrets = useMemo(
    () => new Set(secretKeysWithUnavailableValue(method, provider.config)),
    [method, provider.config],
  );

  if (!provider.configurable || !method) {
    return (
      <div className="settings-provider">
        <div className="settings-provider-head">
          <span className="settings-provider-name">{provider.label}</span>
          <span className="provenance-badge">{L.providerEnvBadge}</span>
        </div>
        <p className="settings-row-hint">{L.providerEnvNote}</p>
      </div>
    );
  }

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const unavailableSecretError = unavailableLocalSecretValidationError(
        method,
        values,
        unavailableSecrets,
        localSecretStore,
      );
      if (unavailableSecretError) throw new Error(unavailableSecretError);
      const referenceError = secretReferenceValidationError(
        method,
        values,
        localSecretStore,
      );
      if (referenceError) throw new Error(referenceError);

      const out: Record<string, string> = {};
      for (const field of method.fields) {
        const raw = (values[field.key] ?? "").trim();
        if (field.type === "password") {
          if (raw === "" && secretHasStored.has(field.key)) {
            // Blank preserves a stored secret instead of replacing it.
            out[field.key] = SECRET_UNCHANGED;
          } else if (raw !== "") {
            out[field.key] = await materializeSecret(provider.id, field.key, raw);
          }
        } else if (raw !== "") {
          out[field.key] = raw;
        }
      }
      await onSave(
        provider.id,
        { method: method.id, values: out },
      );
      notify({ title: `${provider.label} saved`, tone: "success" });
    } catch (e) {
      setError(errorMessage(e) ?? "Save failed");
      notify({
        title: `Could not save ${provider.label}`,
        description: errorMessage(e),
        tone: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setSaving(true);
    setError(null);
    try {
      await onRemove(provider.id);
      await deleteStoredSecrets(provider);
      setValues(seedValues(method, undefined));
      notify({ title: `${provider.label} removed`, tone: "success" });
    } catch (e) {
      setError(errorMessage(e) ?? "Remove failed");
      notify({
        title: `Could not remove ${provider.label}`,
        description: errorMessage(e),
        tone: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-provider">
      <div className="settings-provider-head">
        <span className="settings-provider-name">{provider.label}</span>
        {status.tone !== "unconfigured" && (
          <span className={`provenance-badge ${status.tone}`}>{status.label}</span>
        )}
      </div>

      {methods.length > 1 && (
        <label className="field">
          <span className="field-label">Method</span>
          <select className="field-input" value={methodId} onChange={(e) => onMethodChange(e.target.value)}>
            {methods.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      )}

      {method.fields.map((field) => (
        <FieldInput
          key={field.key}
          field={field}
          options={dynamicOptions[field.key] ?? field.options ?? []}
          value={values[field.key] ?? ""}
          hasStored={field.type === "password" && secretHasStored.has(field.key)}
          unavailable={field.type === "password" && unavailableSecrets.has(field.key)}
          localSecretStore={localSecretStore}
          onChange={(v) => setValues((prev) => ({ ...prev, [field.key]: v }))}
        />
      ))}

      {(configured || provider.availableWithoutConfig || status.tone !== "unconfigured") && (
        <ProviderModelsField
          providerId={provider.id}
          models={models}
          query={modelQuery}
          favorites={favoriteModels}
          catalog={catalog}
          catalogTone={status.tone === "error" ? "error" : "unavailable"}
          retrying={retrying}
          onQueryChange={setModelQuery}
          onRetry={
            catalog && catalog.status !== "ready" && catalog.retryable
              ? async () => {
                  setRetrying(true);
                  try {
                    await onRetryModels();
                  } finally {
                    setRetrying(false);
                  }
                }
              : undefined
          }
        />
      )}

      {error && <div className="schedule-editor-error">{error}</div>}

      <div className="settings-provider-actions">
        {configured && (
          <button type="button" className="btn-secondary" onClick={() => void remove()} disabled={saving}>
            {L.providerRemove}
          </button>
        )}
        <button type="button" className="btn-primary" onClick={() => void save()} disabled={saving}>
          {saving ? L.providerSaving : L.providerSave}
        </button>
      </div>
    </div>
  );
}

const MAX_LISTED_MODELS = 100;

function ProviderModelsField({
  providerId,
  models,
  query,
  favorites,
  catalog,
  catalogTone,
  retrying,
  onQueryChange,
  onRetry,
}: {
  providerId: string;
  models: ModelsInfo["models"];
  query: string;
  favorites: ModelFavorites;
  catalog?: ModelCatalogStatus;
  catalogTone: "error" | "unavailable";
  retrying: boolean;
  onQueryChange: (query: string) => void;
  onRetry?: () => Promise<void>;
}) {
  const normalized = query.trim().toLowerCase();
  const matches = (model: { id: string; displayName: string }) =>
    !normalized || `${model.displayName} ${model.id}`.toLowerCase().includes(normalized);
  const favoriteIds = new Set(favorites.ids);
  const listedIds = new Set(models.map((model) => model.id));
  const unlistedFavorites = favorites.ids
    .filter((id) => id.startsWith(`${providerId}:`) && !listedIds.has(id))
    .map((id) => ({
      id,
      displayName: `${id.slice(providerId.length + 1)} ${L.modelCatalogSavedOnly}`,
    }));
  const favoriteModels = [
    ...models.filter((model) => favoriteIds.has(model.id)),
    ...unlistedFavorites,
  ].filter(matches);
  const others = models.filter((model) => !favoriteIds.has(model.id) && matches(model));
  const hidden = Math.max(others.length - MAX_LISTED_MODELS, 0);
  const groups = [
    { label: L.modelFavorites, models: favoriteModels },
    { label: L.modelOthers, models: others.slice(0, MAX_LISTED_MODELS) },
  ].filter((group) => group.models.length > 0);

  return (
    <div className="provider-models-field">
      <div className="provider-models-heading">
        <div className="field-label">Models</div>
        {catalog && catalog.status !== "ready" && catalog.stale && (
          <span className="provenance-badge">{L.modelCatalogStaleBadge}</span>
        )}
      </div>
      {catalog && catalog.status !== "ready" && (
        <div
          className={`provider-model-catalog-error ${
            catalog.status === "degraded" ? "unavailable" : catalogTone
          }`}
          role="status"
        >
          <span>{catalog.message}</span>
          {onRetry && (
            <button
              type="button"
              className="btn-secondary provider-model-retry"
              onClick={() => void onRetry()}
              disabled={retrying}
            >
              <RefreshCw size={14} className={retrying ? "spin" : undefined} />
              {retrying ? L.modelCatalogRetrying : L.modelCatalogRetry}
            </button>
          )}
        </div>
      )}
      <p className="settings-row-hint">{L.modelFavoritesHint}</p>
      <div className="sidebar-search-wrap provider-model-search">
        <Search size={15} className="sidebar-search-icon" />
        <input
          className="sidebar-search"
          aria-label={`Search ${providerId} models`}
          placeholder="Search models..."
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
        />
        {query && (
          <button
            type="button"
            className="sidebar-search-clear"
            aria-label="Clear model search"
            onClick={() => onQueryChange("")}
          >
            <X size={14} />
          </button>
        )}
      </div>
      <div className="provider-model-list">
        {groups.length === 0 && (
          <div className="provider-model-empty">
            {normalized && models.length + unlistedFavorites.length > 0 ? L.modelSearchEmpty : L.modelCatalogEmpty}
          </div>
        )}
        {groups.map((group) => (
          <div role="group" aria-label={group.label} key={group.label}>
            <div className="model-picker-group-label">{group.label}</div>
            {group.models.map((model) => (
              <div className="provider-model-option" key={model.id}>
                <span>{model.displayName}</span>
                <FavoriteModelButton
                  modelId={model.id}
                  modelName={model.displayName}
                  favorites={favorites}
                />
              </div>
            ))}
          </div>
        ))}
        {hidden > 0 && <div className="provider-model-empty">{L.modelMoreHidden(hidden)}</div>}
      </div>
    </div>
  );
}

export function FieldInput({
  field,
  options,
  value,
  hasStored,
  unavailable,
  localSecretStore,
  onChange,
}: {
  field: ProviderAuthField;
  options: readonly ProviderFieldOption[];
  value: string;
  hasStored: boolean;
  unavailable: boolean;
  localSecretStore: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="field">
      <span className="field-label">
        {field.label}
        {!field.required && <span className="field-optional"> (optional)</span>}
      </span>
      {field.type === "select" ? (
        <select className="field-input" value={value} onChange={(e) => onChange(e.target.value)}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : field.type === "json" ? (
        <textarea
          className="field-input mono"
          rows={4}
          spellCheck={false}
          value={value}
          placeholder={field.default ?? L.jsonFieldPlaceholder}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input
          className="field-input"
          type={field.type === "password" && localSecretStore ? "password" : "text"}
          value={value}
          placeholder={
            field.type === "password"
              ? unavailable
                ? localSecretStore
                  ? L.secretUnavailablePlaceholder
                  : L.secretEnvUnavailablePlaceholder
                : hasStored
                  ? L.secretStoredPlaceholder
                  : localSecretStore
                    ? field.default ?? ""
                    : L.secretRefPlaceholder
              : field.default ?? ""
          }
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {field.hint && <span className="field-hint">{field.hint}</span>}
      {field.type === "json" && <span className="field-hint">{L.jsonFieldHint}</span>}
      {field.type === "password" && (
        <span className={`field-hint${unavailable ? " error" : ""}`}>
          {unavailable
            ? localSecretStore
              ? L.secretUnavailableHint
              : L.secretEnvUnavailableHint
            : localSecretStore
              ? L.secretKeychainHint
              : L.secretRefHint}
        </span>
      )}
    </label>
  );
}

function isDesktop(): boolean {
  return typeof window !== "undefined" && window.__PIZZA_SECRETS__ !== undefined;
}

async function materializeSecret(providerId: string, fieldKey: string, typed: string): Promise<string> {
  const bridge = typeof window !== "undefined" ? window.__PIZZA_SECRETS__ : undefined;
  if (!bridge) return typed;
  // Only the generated reference leaves the desktop shell.
  const name = envRefName(providerId, fieldKey);
  await bridge.set(name, typed);
  return `\${${name}}`;
}

/** Includes fields of every sign-in method, since a key saved under another one stays stored. */
export async function deleteStoredSecrets(provider: Pick<ProviderView, "id" | "authSchema">): Promise<void> {
  const bridge = typeof window !== "undefined" ? window.__PIZZA_SECRETS__ : undefined;
  if (!bridge) return;
  const names = (provider.authSchema ?? [])
    .flatMap((method) => method.fields)
    .filter((field) => field.type === "password")
    .map((field) => envRefName(provider.id, field.key));
  const stored = new Set(await bridge.list());
  for (const name of new Set(names)) if (stored.has(name)) await bridge.delete(name);
}

function envRefName(providerId: string, fieldKey: string): string {
  const sanitize = (s: string) => s.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  return `PIZZA_SECRET_${sanitize(providerId)}_${sanitize(fieldKey)}`;
}

/** The server's auth method wins unless the user has switched methods locally. */
export function syncedMethodId(current: string, previousServer: string, nextServer: string): string {
  return current === previousServer ? nextServer : current;
}

/** Fields the user has not edited follow the server; edited ones keep the draft. */
export function syncedValues(
  current: Record<string, string>,
  previousSeed: Record<string, string>,
  nextSeed: Record<string, string>,
): Record<string, string> {
  const out = { ...nextSeed };
  for (const key of Object.keys(nextSeed)) {
    const draft = current[key];
    if (draft !== undefined && draft !== (previousSeed[key] ?? "")) out[key] = draft;
  }
  return out;
}

function seedValues(method: ProviderAuthMethod | undefined, config: ProviderConfigView | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of method?.fields ?? []) {
    if (field.type === "password") {
      out[field.key] = "";
      continue;
    }
    const saved = config?.values[field.key];
    out[field.key] = typeof saved === "string" ? saved : field.default ?? "";
  }
  return out;
}

export function secretKeysWithStoredValue(
  method: ProviderAuthMethod | undefined,
  config: ProviderConfigView | undefined,
  preserveUnavailable = false,
): string[] {
  const keys: string[] = [];
  for (const field of method?.fields ?? []) {
    if (field.type !== "password") continue;
    const v = config?.values[field.key];
    if (
      v &&
      typeof v === "object" &&
      v.hasValue &&
      (v.available !== false || preserveUnavailable)
    ) {
      keys.push(field.key);
    }
  }
  return keys;
}

/**
 * Without a desktop secret store the server accepts only an `${ENV_REF}`, so a
 * pasted credential is rejected on save. Say so before it makes that round trip.
 */
export function secretReferenceValidationError(
  method: ProviderAuthMethod | undefined,
  values: Readonly<Record<string, string>>,
  localSecretStore: boolean,
): string | undefined {
  if (localSecretStore) return undefined;
  const literal = method?.fields.find((field) => {
    const typed = values[field.key]?.trim();
    return field.type === "password" && !!typed && !isEnvReference(typed);
  });
  return literal
    ? `${literal.label} must reference an environment variable, like \${MY_API_KEY} — not the value itself.`
    : undefined;
}

export function unavailableLocalSecretValidationError(
  method: ProviderAuthMethod | undefined,
  values: Readonly<Record<string, string>>,
  unavailableSecrets: ReadonlySet<string>,
  localSecretStore: boolean,
): string | undefined {
  if (!localSecretStore) return undefined;
  const missing = method?.fields.find(
    (field) =>
      field.type === "password" &&
      field.required &&
      unavailableSecrets.has(field.key) &&
      !values[field.key]?.trim(),
  );
  return missing ? `Re-enter ${missing.label} before saving.` : undefined;
}

function secretKeysWithUnavailableValue(
  method: ProviderAuthMethod | undefined,
  config: ProviderConfigView | undefined,
): string[] {
  const keys: string[] = [];
  for (const field of method?.fields ?? []) {
    if (field.type !== "password") continue;
    const value = config?.values[field.key];
    if (
      value &&
      typeof value === "object" &&
      value.hasValue &&
      value.available === false
    ) {
      keys.push(field.key);
    }
  }
  return keys;
}

function providerHasUnavailableSecret(provider: ProviderView): boolean {
  const method = provider.authSchema?.find(
    (candidate) => candidate.id === provider.config?.method,
  );
  return secretKeysWithUnavailableValue(method, provider.config).length > 0;
}
