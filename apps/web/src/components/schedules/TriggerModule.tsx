import { useEffect, useMemo, useState } from "react";
import type { GraphSpec, TriggerDef, TriggerKind } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { CalendarClock, Play, Webhook, Zap } from "lucide-react";
import { ScheduleEditor } from "./ScheduleEditor.js";
import { TriggerView } from "./TriggerView.js";
import { triggerLabel } from "./trigger-label.js";
import { ResourceModule, type ResourceDetailArgs } from "../ResourceModule.js";
import { ResourceList } from "../ResourceList.js";
import { ModuleTabs } from "../ModuleTabs.js";
import { useAppToast } from "../AppToast.js";
import { L } from "../../lexicon.js";
import { formatCronRun, nextCronRun } from "../../lib/cron.js";
import { relativeTime } from "../../lib/conversation.js";
import { CapabilityStatusDot } from "../CapabilityControls.js";

type HostedKind = Extract<TriggerKind, "cron" | "webhook">;

const KIND_UI: Record<HostedKind, { section: string; noun: string; empty: string }> = {
  cron: { section: L.schedulesSection, noun: L.schedule, empty: L.noSchedules },
  webhook: { section: L.webhooksSection, noun: L.webhook, empty: L.noWebhooks },
};

export interface TriggerModuleProps {
  kind: HostedKind;
  onKindChange: (kind: HostedKind) => void;
  apiBase: string;
  defaultTimezone?: string;
  triggers: TriggerDef[];
  graphs: GraphSpec[];
  /** False until the graph list first loads, so an empty list is not read as every graph gone. */
  graphsLoaded?: boolean;
  agents: readonly AgentCatalogEntryInfo[];
  onOpenGraph: (graphId: string) => void;
  loading: boolean;
  onCreate: (def: Partial<TriggerDef>) => Promise<TriggerDef>;
  onUpdate: (id: string, patch: Partial<TriggerDef>) => Promise<TriggerDef>;
  onDelete: (id: string) => Promise<boolean>;
  onRun: (id: string) => Promise<{ threadId: string }>;
}

export const triggerMatcher =
  (agents: readonly AgentCatalogEntryInfo[]) => (trigger: TriggerDef, query: string) =>
    triggerLabel(trigger).toLowerCase().includes(query) ||
    trigger.id.toLowerCase().includes(query) ||
    (trigger.prompt ?? "").toLowerCase().includes(query) ||
    (trigger.graphId ?? "").toLowerCase().includes(query) ||
    (trigger.agentId ?? "").toLowerCase().includes(query) ||
    (agents.find((agent) => agent.id === trigger.agentId)?.name ?? "").toLowerCase().includes(query);

export function TriggerModule({
  kind,
  onKindChange,
  apiBase,
  defaultTimezone,
  triggers,
  graphs,
  graphsLoaded = true,
  agents,
  onOpenGraph,
  loading,
  onCreate,
  onUpdate,
  onDelete,
  onRun,
}: TriggerModuleProps) {
  const notify = useAppToast();
  const [revealedSecret, setRevealedSecret] = useState<{ id: string; secret: string } | null>(null);
  const ui = KIND_UI[kind];
  const EmptyIcon = kind === "cron" ? CalendarClock : Webhook;
  const matchesTrigger = useMemo(() => triggerMatcher(agents), [agents]);
  const ofKind = useMemo(() => triggers.filter((t) => t.kind === kind), [triggers, kind]);
  const cronCount = useMemo(() => triggers.filter((t) => t.kind === "cron").length, [triggers]);
  const webhookCount = useMemo(() => triggers.filter((t) => t.kind === "webhook").length, [triggers]);

  const handleRun = async (t: TriggerDef) => {
    if (!t.enabled) return;
    try {
      await onRun(t.id);
      notify({ title: `${ui.noun} started`, tone: "success" });
    } catch (error) {
      notify({
        title: `${ui.noun} could not start`,
        description: error instanceof Error ? error.message : "Run failed",
        tone: "error",
      });
    }
  };

  return (
    <ResourceModule
      items={ofKind}
      getId={(t) => t.id}
      icon={<Zap size={18} />}
      emptyIcon={<EmptyIcon size={40} strokeWidth={1} />}
      title={L.routinesSection}
      headerCount={cronCount + webhookCount}
      backSectionLabel={ui.section}
      subHeader={
        <ModuleTabs
          ariaLabel={L.routinesSection}
          active={kind}
          onSelect={onKindChange}
          tabs={[
            {
              key: "cron",
              label: L.schedulesSection,
              icon: <CalendarClock size={16} />,
              count: cronCount,
            },
            {
              key: "webhook",
              label: L.webhooksSection,
              icon: <Webhook size={16} />,
              count: webhookCount,
            },
          ]}
        />
      }
      newLabel={`New ${ui.noun.toLowerCase()}`}
      emptyText={`Select a ${ui.noun.toLowerCase()} to see it, or create a new one.`}
      moduleClassName="schedules-module"
      renderList={({ selectedId, onSelect }) => (
        <ResourceList
          items={ofKind}
          getId={(t) => t.id}
          selectedId={selectedId}
          onSelect={onSelect}
          matches={matchesTrigger}
          label={ui.section}
          searchPlaceholder={`Search ${ui.section.toLowerCase()}...`}
          emptyTitle={loading && triggers.length === 0 ? "Loading…" : ui.empty}
          emptySub={
            loading && triggers.length === 0
              ? ""
              : kind === "cron"
                ? "Create one to run Pizza Bot or an agent on a schedule."
                : "Create one to run Pizza Bot or an agent from an inbound HTTP request."
          }
          noMatchSub={(q) => `No ${ui.section.toLowerCase()} match “${q}”`}
          getRowClassName={(t) => (t.enabled ? undefined : "disabled")}
          renderRow={(t) => {
            const effectiveTimezone = t.timezone ?? defaultTimezone;
            const next =
              kind === "cron" && t.cron
                ? nextCronRun(t.cron, new Date(), effectiveTimezone)
                : null;
            return (
              <>
                <span className="resource-row-main">
                  <span className="resource-row-line1">
                    <span className="resource-row-name">{triggerLabel(t)}</span>
                    <span className="resource-row-badges">
                      <CapabilityStatusDot
                        state={t.enabled ? "active" : "disabled"}
                        label={t.enabled ? "Enabled" : "Disabled"}
                      />
                    </span>
                  </span>
                  <span className="schedule-row-line2">
                    {next && <span>Next {formatCronRun(next, effectiveTimezone)}</span>}
                    <span>
                      {t.lastRunAt ? `Last ran ${relativeTime(t.lastRunAt)}` : "Never run"}
                    </span>
                  </span>
                </span>
                <span className="schedule-row-actions">
                  {t.enabled && (
                    <button
                      type="button"
                      className="thread-action"
                      aria-label="Run now"
                      title={`Run this ${ui.noun.toLowerCase()} now`}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleRun(t);
                      }}
                    >
                      <Play size={14} />
                    </button>
                  )}
                </span>
              </>
            );
          }}
        />
      )}
      renderDetail={(args) => (
        <TriggerDetail
          {...args}
          kind={kind}
          noun={ui.noun}
          apiBase={apiBase}
          defaultTimezone={defaultTimezone}
          graphs={graphs}
          graphsLoaded={graphsLoaded}
          agents={agents}
          revealedSecret={revealedSecret}
          setRevealedSecret={setRevealedSecret}
          onCreate={onCreate}
          onUpdate={onUpdate}
          onDelete={onDelete}
          onRun={handleRun}
          onOpenGraph={onOpenGraph}
        />
      )}
    />
  );
}

function TriggerDetail({
  selection,
  selected,
  setSelection,
  confirmAction,
  kind,
  noun,
  apiBase,
  defaultTimezone,
  graphs,
  graphsLoaded,
  agents,
  revealedSecret,
  setRevealedSecret,
  onCreate,
  onUpdate,
  onDelete,
  onRun,
  onOpenGraph,
}: ResourceDetailArgs<TriggerDef> & {
  kind: HostedKind;
  noun: string;
  apiBase: string;
  defaultTimezone?: string;
  graphs: GraphSpec[];
  graphsLoaded: boolean;
  agents: readonly AgentCatalogEntryInfo[];
  revealedSecret: { id: string; secret: string } | null;
  setRevealedSecret: (next: { id: string; secret: string } | null) => void;
  onCreate: (def: Partial<TriggerDef>) => Promise<TriggerDef>;
  onUpdate: (id: string, patch: Partial<TriggerDef>) => Promise<TriggerDef>;
  onDelete: (id: string) => Promise<boolean>;
  onRun: (t: TriggerDef) => Promise<void>;
  onOpenGraph: (graphId: string) => void;
}) {
  const showsRevealedSecret =
    revealedSecret !== null && selection?.mode === "view" && selection.id === revealedSecret.id;
  // The secret is shown once: leaving that webhook's view (back, edit, new, another row) discards it.
  useEffect(() => {
    if (revealedSecret && !showsRevealedSecret) setRevealedSecret(null);
  }, [revealedSecret, showsRevealedSecret, setRevealedSecret]);
  const revealedWebhookSecret = showsRevealedSecret ? revealedSecret.secret : undefined;
  const selectedTrigger =
    selected && revealedWebhookSecret
      ? { ...selected, webhookSecret: revealedWebhookSecret }
      : selected;

  const handleSave = async (patch: Partial<TriggerDef>) => {
    if (selection?.mode === "edit" && selected) {
      await onUpdate(selected.id, patch);
      setRevealedSecret(
        patch.webhookSecret ? { id: selected.id, secret: patch.webhookSecret } : null,
      );
      setSelection({ mode: "view", id: selected.id });
    } else {
      const created = await onCreate({ ...patch, kind });
      setRevealedSecret(
        patch.webhookSecret ? { id: created.id, secret: patch.webhookSecret } : null,
      );
      setSelection({ mode: "view", id: created.id });
    }
  };

  if (selection?.mode === "view" && selectedTrigger) {
    return (
      <TriggerView
        trigger={selectedTrigger}
        apiBase={apiBase}
        defaultTimezone={defaultTimezone}
        revealedWebhookSecret={revealedWebhookSecret}
        graphs={graphs}
        graphsLoaded={graphsLoaded}
        agents={agents}
        onOpenGraph={onOpenGraph}
        onEnabledChange={async (enabled) => {
          await onUpdate(selectedTrigger.id, { enabled });
        }}
        onRun={() => void onRun(selectedTrigger)}
        onEdit={() => setSelection({ mode: "edit", id: selectedTrigger.id })}
      />
    );
  }

  if (selection?.mode === "new" || (selection?.mode === "edit" && selectedTrigger)) {
    return (
      <ScheduleEditor
        // Remount for a new selection, not for each fresh object from polling.
        key={selection.mode === "edit" ? selection.id : "new"}
        kind={kind}
        defaultTimezone={defaultTimezone}
        graphs={graphs}
        graphsLoaded={graphsLoaded}
        agents={agents}
        trigger={selection.mode === "edit" ? selectedTrigger : null}
        onSave={handleSave}
        onDelete={
          selectedTrigger
            ? () =>
                void confirmAction(
                  `This ${noun.toLowerCase()} will be permanently deleted. This can’t be undone.`,
                  async () => {
                    const deleted = await onDelete(selectedTrigger.id);
                    if (!deleted) {
                      throw new Error(`This ${noun.toLowerCase()} could not be deleted.`);
                    }
                    setRevealedSecret(null);
                  },
                  {
                    title: `Delete ${noun.toLowerCase()}?`,
                    confirmLabel: "Delete",
                    destructive: true,
                  },
                )
            : undefined
        }
        onCancel={() =>
          setSelection(selected ? { mode: "view", id: selected.id } : null)
        }
      />
    );
  }

  return null;
}
