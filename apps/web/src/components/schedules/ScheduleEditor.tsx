import { errorMessage } from "@/api-client";
import { useMemo, useState } from "react";
import { PIZZA_BOT_AGENT, type GraphSpec, type TriggerDef, type TriggerKind } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { Copy, RefreshCw, Trash2 } from "lucide-react";
import { L } from "../../lexicon.js";
import { DetailHeader } from "../DetailHeader.js";
import {
  CRON_PRESETS,
  describeCron,
  formatCronRun,
  nextCronRun,
  parseCron,
} from "../../lib/cron.js";
import { useAppToast } from "../AppToast.js";
import { initialWebhookSecret } from "./webhook-secret.js";
import { graphOptionLabel, missingGraphReason } from "./trigger-label.js";
import { recipientOptions, savedRecipient } from "../../lib/thread-agent.js";

export interface ScheduleEditorProps {
  kind: Extract<TriggerKind, "cron" | "webhook">;
  defaultTimezone?: string;
  graphs: GraphSpec[];
  /** False until the graph list first loads, so an empty list is not read as every graph gone. */
  graphsLoaded?: boolean;
  agents: readonly AgentCatalogEntryInfo[];
  trigger: TriggerDef | null;
  onSave: (patch: Partial<TriggerDef>) => Promise<void>;
  onDelete?: () => void;
  onCancel: () => void;
}

type Target = "prompt" | "graph";

function freshSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function ScheduleEditor({
  kind,
  defaultTimezone,
  graphs,
  graphsLoaded = true,
  agents,
  trigger,
  onSave,
  onDelete,
  onCancel,
}: ScheduleEditorProps) {
  const notify = useAppToast();
  const copySecret = (secret: string) => {
    // navigator.clipboard is absent outside secure contexts.
    (navigator.clipboard?.writeText(secret) ?? Promise.reject(new Error("Clipboard access is unavailable.")))
      .catch((error: unknown) =>
      notify({
        title: "Couldn’t copy to the clipboard",
        description: error instanceof Error ? error.message : undefined,
        tone: "error",
      }));
  };
  const isNew = trigger === null;
  const [enabled, setEnabled] = useState(trigger?.enabled ?? true);
  const [name, setName] = useState(trigger?.name ?? "");
  const [prompt, setPrompt] = useState(trigger?.prompt ?? "");
  const [promptTouched, setPromptTouched] = useState(false);
  const [target, setTarget] = useState<Target>(trigger?.graphId ? "graph" : "prompt");
  const [graphId, setGraphId] = useState(trigger?.graphId ?? "");
  const [agentId, setAgentId] = useState(trigger?.agentId ?? "");
  const [cron, setCron] = useState(trigger?.cron ?? "0 9 * * *");
  const [webhookSecret, setWebhookSecret] = useState(() =>
    initialWebhookSecret(kind, trigger, freshSecret),
  );
  const [webhookSecretDirty, setWebhookSecretDirty] = useState(
    kind === "webhook" && isNew,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cronValid = useMemo(() => (kind === "cron" ? parseCron(cron) !== null : true), [kind, cron]);
  const effectiveTimezone = trigger?.timezone ?? defaultTimezone;
  const runsGraph = target === "graph";
  const missingGraph =
    runsGraph && graphId !== "" && graphsLoaded && !graphs.some((g) => g.id === graphId);
  const agentOptions = useMemo(() => {
    const options = recipientOptions(agents, PIZZA_BOT_AGENT.name);
    // A saved agent that is gone or off stays selectable so editing other fields keeps it.
    if (agentId && !options.some((option) => option.id === agentId)) {
      // The agent list may still be loading; only a loaded list can show the agent is gone.
      options.push(agents.length > 0 ? savedRecipient(agents, agentId) : { id: agentId, name: agentId });
    }
    return options;
  }, [agents, agentId]);
  const chosenAgent = agentOptions.find((option) => (option.id ?? "") === agentId);
  const nextRun = useMemo(
    () => (kind === "cron" && cronValid ? nextCronRun(cron, new Date(), effectiveTimezone) : null),
    [kind, cron, cronValid, effectiveTimezone],
  );

  const noun = kind === "cron" ? L.schedule : L.webhook;

  const promptValid = kind !== "cron" || runsGraph || prompt.trim().length > 0;
  const graphValid = !runsGraph || graphId !== "";
  const webhookSecretValid =
    kind !== "webhook" ||
    (!isNew && !webhookSecretDirty) ||
    webhookSecret.length >= 16;
  const canSave = cronValid && promptValid && graphValid && webhookSecretValid;
  const hasStoredWebhookSecret =
    kind === "webhook" && Boolean(trigger?.hasWebhookSecret || trigger?.webhookSecret);

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    const patch: Partial<TriggerDef> = {
      kind,
      ...(isNew ? { enabled } : {}),
      ...(isNew && !name.trim() ? {} : { name: name.trim() }),
      prompt: prompt.trim(),
      // An empty graphId is the server's way to return a trigger to its prompt.
      ...(runsGraph ? { graphId } : trigger?.graphId ? { graphId: "" } : {}),
      // An empty agentId is the server's way to return a conversation to Pizza Bot.
      ...(!runsGraph && agentId ? { agentId } : trigger?.agentId ? { agentId: "" } : {}),
      ...(kind === "cron" ? { cron } : {}),
      ...(kind === "webhook" && (isNew || webhookSecretDirty) ? { webhookSecret } : {}),
    };
    try {
      await onSave(patch);
      setWebhookSecretDirty(false);
      notify({
        title: `${kind === "cron" ? "Schedule" : "Webhook"} ${isNew ? "created" : "saved"}`,
        tone: "success",
      });
    } catch (e) {
      setError(errorMessage(e) ?? "Save failed");
      notify({
        title: `Could not save ${kind === "cron" ? "schedule" : "webhook"}`,
        description: errorMessage(e),
        tone: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  const sectionLabel = kind === "cron" ? L.schedulesSection : L.webhooksSection;

  return (
    <div className="schedule-editor">
      <DetailHeader
        inline
        backLabel={sectionLabel}
        onBack={onCancel}
      />
      <header className="schedule-editor-head">
        <h2 className="schedule-editor-title">
          {isNew
            ? `New ${noun.toLowerCase()}`
            : `Edit ${noun.toLowerCase()}`}
        </h2>
      </header>

      <div className="schedule-editor-body">
        <label className="field">
          <span className="field-label">
            Name <span className="field-optional">(optional)</span>
          </span>
          <input
            className="field-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            placeholder={kind === "cron" ? "e.g. Morning inbox digest" : "e.g. Support ticket triage"}
          />
        </label>

        <div className="field">
          <span className="field-label" id="schedule-runs-label">Runs</span>
          <div className="segmented schedule-runs" role="group" aria-labelledby="schedule-runs-label">
            {([
              ["prompt", "A conversation"],
              ["graph", "A graph"],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`segmented-btn${target === value ? " active" : ""}`}
                aria-pressed={target === value}
                onClick={() => {
                  setTarget(value);
                  if (value === "graph" && !graphId && graphs[0]) setGraphId(graphs[0].id);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {!runsGraph && (
          <label className="field">
            <span className="field-label">Agent</span>
            <select
              className="field-input"
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
            >
              {agentOptions.map((option) => (
                <option
                  key={option.id ?? ""}
                  value={option.id ?? ""}
                  disabled={option.disabledReason !== undefined && option.id !== agentId}
                  title={option.disabledReason}
                >
                  {option.disabledReason ? `${option.name} (${option.disabledReason})` : option.name}
                </option>
              ))}
            </select>
            <span className={`field-hint${chosenAgent?.disabledReason ? " warn" : ""}`}>
              {chosenAgent?.disabledReason
                ? `${chosenAgent.name} can’t run right now, so runs will fail until it can.`
                : `Each ${kind === "cron" ? "firing" : "POST"} starts a conversation with ${chosenAgent?.name ?? PIZZA_BOT_AGENT.name}.`}
            </span>
          </label>
        )}

        {runsGraph && (
          <label className="field">
            <span className="field-label">Graph</span>
            <select
              className={`field-input${graphValid && !missingGraph ? "" : " invalid"}`}
              value={graphId}
              onChange={(e) => setGraphId(e.target.value)}
              aria-invalid={!graphValid || missingGraph}
            >
              {graphId === "" && <option value="">Choose a graph</option>}
              {graphId !== "" && !graphs.some((g) => g.id === graphId) && (
                <option value={graphId}>{missingGraph ? `${graphId} (not available)` : graphId}</option>
              )}
              {graphs.map((g) => (
                <option key={g.id} value={g.id}>
                  {graphOptionLabel(g)}
                </option>
              ))}
            </select>
            <span className={`field-hint${graphValid && !missingGraph ? "" : " error"}`}>
              {missingGraph
                ? `This graph is unavailable because ${missingGraphReason(graphId)}. Choose another one.`
                : graphs.length === 0
                  ? <>No graphs yet. Add one with <code>PUT /graphs/&lt;id&gt;</code>.</>
                  : !graphValid
                    ? "Choose the graph this runs."
                    : kind === "cron"
                      ? "Each firing starts a run of this graph."
                      : <>Each POST starts a run of this graph, with the request body as <code>input.body</code>.</>}
            </span>
          </label>
        )}

        {kind === "cron" && (
          <label className="field">
            <span className="field-label">Cron expression</span>
            <input
              className={`field-input mono${cronValid ? "" : " invalid"}`}
              value={cron}
              onChange={(e) => setCron(e.target.value)}
              placeholder="0 9 * * *"
              spellCheck={false}
            />
            <span className={`field-hint${cronValid ? "" : " error"}`}>
              {cronValid
                ? `${describeCron(cron)}${
                    nextRun ? ` · next ~${formatCronRun(nextRun, effectiveTimezone)}` : ""
                  }${effectiveTimezone ? ` · ${effectiveTimezone}` : ""}`
                : "Not a valid 5-field cron expression."}
            </span>
            <div className="cron-presets">
              {CRON_PRESETS.map((p) => (
                <button
                  key={p.cron}
                  type="button"
                  className="cron-preset"
                  onClick={() => setCron(p.cron)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </label>
        )}

        {kind === "webhook" && (
          <label className="field">
            <span className="field-label">Webhook secret</span>
            <div className="field-inline">
              <input
                className="field-input mono"
                value={webhookSecret}
                placeholder={hasStoredWebhookSecret ? "Stored secret is hidden" : undefined}
                onChange={(e) => {
                  const value = e.target.value;
                  setWebhookSecret(value);
                  setWebhookSecretDirty(isNew || value.length > 0);
                }}
                spellCheck={false}
              />
              <button
                type="button"
                className="icon-btn"
                title="Regenerate secret"
                aria-label="Regenerate secret"
                onClick={() => {
                  setWebhookSecret(freshSecret());
                  setWebhookSecretDirty(true);
                }}
              >
                <RefreshCw size={15} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="Copy secret"
                aria-label="Copy secret"
                onClick={() => copySecret(webhookSecret)}
                disabled={!webhookSecret}
              >
                <Copy size={15} />
              </button>
            </div>
            <span
              className={`field-hint${
                (!isNew && webhookSecretDirty) || !webhookSecretValid ? " warn" : ""
              }`}
            >
              {!webhookSecretValid
                ? "Webhook secrets must be at least 16 characters."
                : !isNew && webhookSecretDirty
                  ? "Save changes to activate this replacement secret."
                  : !webhookSecret && hasStoredWebhookSecret
                    ? "The stored secret cannot be shown. Use your saved copy, or regenerate and save a replacement."
                    : <>Send as <code>X-Trigger-Secret</code> or <code>Authorization: Bearer …</code> when POSTing to fire this webhook. After saving, the webhook’s page shows a sample request.</>}
            </span>
          </label>
        )}

        <label className="field">
          <span className="field-label">
            Seed prompt
            {(kind === "webhook" || runsGraph) && <span className="field-optional"> (optional)</span>}
          </span>
          <textarea
            className={`field-input${!promptValid && (!isNew || promptTouched) ? " invalid" : ""}`}
            rows={3}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              if (!promptTouched) setPromptTouched(true);
            }}
            onBlur={() => setPromptTouched(true)}
            placeholder={runsGraph ? "Passed to the graph as input.prompt" : "What should the agent do when this fires?"}
            required={kind === "cron" && !runsGraph}
            aria-invalid={!promptValid && (!isNew || promptTouched)}
          />
          {kind === "cron" && !promptValid && (
            <span className={`field-hint${!isNew || promptTouched ? " error" : ""}`}>
              {!isNew || promptTouched
                ? "A seed prompt is required for scheduled runs."
                : "Required for scheduled runs."}
            </span>
          )}
          {runsGraph && (
            <span className="field-hint">
              The graph reads it as <code>{"{{input.prompt}}"}</code>; leave it empty if the graph doesn’t use one.
            </span>
          )}
          {kind === "webhook" && !runsGraph && (
            <span className={`field-hint${prompt.trim() ? "" : " warn"}`}>
              {prompt.trim()
                ? "Used when the POST body doesn’t include a prompt."
                : "No seed prompt — the POST body must include a prompt (e.g. {\"prompt\": \"…\"}), or the run will have no task to perform."}
            </span>
          )}
        </label>

        {isNew && (
          <div className="schedule-enabled-row">
            <span className="schedule-enabled-label" id="schedule-enabled-label">Enabled</span>
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={enabled}
              aria-labelledby="schedule-enabled-label"
              onClick={() => setEnabled((current) => !current)}
            />
          </div>
        )}

        {error && <div className="schedule-editor-error">{error}</div>}
      </div>

      <footer className="resource-editor-actions">
        {!isNew && onDelete && (
          <button
            type="button"
            className="btn-secondary resource-editor-delete"
            onClick={onDelete}
            disabled={saving}
          >
            <Trash2 size={14} /> Delete
          </button>
        )}
        <span className="resource-editor-actions-spacer" />
        <button type="button" className="btn-secondary" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <button type="button" className="btn-primary" onClick={() => void handleSave()} disabled={!canSave || saving}>
          {saving ? "Saving…" : isNew ? "Create" : "Save"}
        </button>
      </footer>
    </div>
  );
}
