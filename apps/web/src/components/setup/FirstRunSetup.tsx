import { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { errorMessage } from "@/api-client";
import type { ModelsInfo, ModelTestResult, ProviderView } from "@/api-client";
import { L } from "../../lexicon.js";
import type { ModelFavorites } from "../../model-options.js";
import { ModelCombobox } from "../ModelCombobox.js";
import { ProviderRow, type LoadFieldOptions } from "../settings/ProvidersSettings.js";
import { FEATURED_PROVIDERS, recommendedModel, setupProviders, testFailureHint } from "./setup-state.js";

type Step = { name: "provider" } | { name: "connect" | "model"; providerId: string } | { name: "done" };

export function FirstRunSetup({
  providers,
  allModels,
  onSave,
  onLoadFieldOptions,
  onRetryModels,
  onTestModel,
  onSetDefault,
  favoriteModels,
  onSkip,
  onStart,
}: {
  providers: ProviderView[];
  /** The unfiltered catalog, which includes providers found through environment credentials. */
  allModels: ModelsInfo;
  onSave: (id: string, config: { method: string; values: Record<string, string> }) => Promise<unknown>;
  onLoadFieldOptions: LoadFieldOptions;
  onRetryModels: () => Promise<unknown>;
  onTestModel: (model: string) => Promise<ModelTestResult>;
  onSetDefault: (model: string) => Promise<unknown>;
  favoriteModels: ModelFavorites;
  onSkip: () => void;
  onStart: () => void;
}) {
  const [step, setStep] = useState<Step>({ name: "provider" });
  const provider =
    "providerId" in step ? providers.find((candidate) => candidate.id === step.providerId) : undefined;

  return (
    <main className="setup">
      <div className="setup-card">
        {step.name === "done" ? (
          <div className="setup-done" role="status">
            <CheckCircle2 size={40} aria-hidden="true" />
            <h1 className="setup-title">{L.setupDoneTitle}</h1>
            <button type="button" className="btn-primary" onClick={onStart} autoFocus>
              {L.setupStart}
            </button>
          </div>
        ) : step.name === "provider" || !provider ? (
          <ProviderStep
            providers={providers}
            models={allModels}
            onRetryModels={onRetryModels}
            onChoose={(providerId, ready) => setStep({ name: ready ? "model" : "connect", providerId })}
          />
        ) : (
          <>
            <button type="button" className="setup-back" onClick={() => setStep({ name: "provider" })}>
              <ChevronLeft size={15} aria-hidden="true" /> {L.setupBack}
            </button>
            {step.name === "connect" ? (
              <ProviderRow
                connectOnly
                provider={provider}
                models={[]}
                onSave={async (id, config) => {
                  await onSave(id, config);
                  setStep((current) =>
                    current.name === "connect" && current.providerId === id
                      ? { name: "model", providerId: id }
                      : current,
                  );
                }}
                onRemove={() => Promise.resolve()}
                onLoadFieldOptions={onLoadFieldOptions}
                onRetryModels={onRetryModels}
                favoriteModels={favoriteModels}
              />
            ) : (
              <ModelStep
                key={provider.id}
                provider={provider}
                allModels={allModels}
                favoriteModels={favoriteModels}
                onRetryModels={onRetryModels}
                onTestModel={onTestModel}
                onSetDefault={onSetDefault}
                onEditConnection={() => setStep({ name: "connect", providerId: provider.id })}
                onDone={() => setStep({ name: "done" })}
              />
            )}
          </>
        )}
        {step.name !== "done" && (
          <button type="button" className="setup-skip" onClick={onSkip}>
            {L.setupSkip}
          </button>
        )}
      </div>
    </main>
  );
}

function ProviderStep({
  providers,
  models,
  onRetryModels,
  onChoose,
}: {
  providers: ProviderView[];
  models: ModelsInfo;
  onRetryModels: () => Promise<unknown>;
  onChoose: (providerId: string, ready: boolean) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const choices = setupProviders(providers, models);
  const shown = showAll ? choices : choices.filter((choice) => choice.ready || choice.featured);

  return (
    <>
      <h1 className="setup-title">{L.setupTitle}</h1>
      <p className="setup-intro">{L.setupIntro}</p>
      <ul className="setup-providers">
        {shown.map(({ provider, ready }) => (
          <li key={provider.id}>
            <button
              type="button"
              className="settings-provider-summary"
              onClick={() => onChoose(provider.id, ready)}
            >
              <span className="settings-provider-summary-main">
                <span className="settings-provider-summary-heading">
                  <span className="settings-provider-name">{provider.label}</span>
                  {ready && <span className="provenance-badge available">{L.setupReady}</span>}
                </span>
                {(ready || FEATURED_PROVIDERS[provider.id]) && (
                  <span className="settings-row-hint">
                    {ready ? L.setupReadyHint : FEATURED_PROVIDERS[provider.id]}
                  </span>
                )}
              </span>
              <ChevronRight size={17} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <div className="setup-actions">
        {shown.length < choices.length && (
          <button type="button" className="btn-secondary" onClick={() => setShowAll(true)}>
            {L.setupMoreProviders}
          </button>
        )}
        <CheckAgain onCheck={onRetryModels} />
      </div>
    </>
  );
}

function ModelStep({
  provider,
  allModels,
  favoriteModels,
  onRetryModels,
  onTestModel,
  onSetDefault,
  onEditConnection,
  onDone,
}: {
  provider: ProviderView;
  allModels: ModelsInfo;
  favoriteModels: ModelFavorites;
  onRetryModels: () => Promise<unknown>;
  onTestModel: (model: string) => Promise<ModelTestResult>;
  onSetDefault: (model: string) => Promise<unknown>;
  onEditConnection: () => void;
  onDone: () => void;
}) {
  const models = allModels.models.filter((model) => model.provider === provider.id);
  const catalog = allModels.providers?.find((entry) => entry.provider === provider.id);
  const [picked, setPicked] = useState<string>();
  const [testing, setTesting] = useState(false);
  const [failure, setFailure] = useState<{ message: string; hint?: string }>();
  const selected = picked ?? recommendedModel(models, allModels);
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  const test = async () => {
    if (!selected) return;
    setTesting(true);
    setFailure(undefined);
    try {
      const result = await onTestModel(selected);
      // Going back or skipping during the test declines this model.
      if (left.current) return;
      if (!result.ok) {
        const hint = testFailureHint(result.code, provider.label);
        setFailure({ message: result.message, ...(hint ? { hint } : {}) });
        return;
      }
      await onSetDefault(selected);
      onDone();
    } catch (error) {
      setFailure({ message: errorMessage(error) ?? "The test could not be run." });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="setup-model">
      <h1 className="setup-title">{L.setupModelTitle}</h1>
      {models.length === 0 ? (
        <p className="setup-intro" role="status">
          {catalog && catalog.status !== "ready" ? catalog.message : L.setupNoModels}
        </p>
      ) : (
        <>
          <p className="setup-intro">{L.setupModelHint}</p>
          <div className="settings-provider-default">
            <ModelCombobox
              models={models}
              providerLabels={allModels.providerLabels}
              value={selected ?? ""}
              onChange={(model) => {
                setPicked(model);
                setFailure(undefined);
              }}
              favorites={favoriteModels}
              disabled={testing}
            />
          </div>
        </>
      )}
      {failure && (
        <div className="schedule-editor-error" role="alert">
          {failure.hint && <p className="setup-failure-hint">{failure.hint}</p>}
          <p>{failure.message}</p>
        </div>
      )}
      <div className="setup-actions">
        <button type="button" className="btn-secondary" onClick={onEditConnection} disabled={testing}>
          {`Edit ${provider.label} settings`}
        </button>
        {models.length === 0 ? (
          <CheckAgain onCheck={onRetryModels} />
        ) : (
          <button type="button" className="btn-primary" onClick={() => void test()} disabled={testing}>
            {testing ? L.setupTesting : L.setupTest}
          </button>
        )}
      </div>
      {models.length > 0 && <p className="settings-row-hint">{L.setupTestHint}</p>}
    </div>
  );
}

function CheckAgain({ onCheck }: { onCheck: () => Promise<unknown> }) {
  const [checking, setChecking] = useState(false);
  return (
    <button
      type="button"
      className="btn-secondary setup-check"
      disabled={checking}
      onClick={() => {
        setChecking(true);
        onCheck()
          .catch((error: unknown) => console.error("model refresh failed", error))
          .finally(() => setChecking(false));
      }}
    >
      <RefreshCw size={14} className={checking ? "spin" : undefined} aria-hidden="true" />
      {checking ? L.setupChecking : L.setupCheckAgain}
    </button>
  );
}
