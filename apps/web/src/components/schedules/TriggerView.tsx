import { PIZZA_BOT_AGENT, type GraphSpec, type TriggerDef } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { Bot, CalendarClock, Copy, MessageSquareText, Network, Play, Webhook } from "lucide-react";
import { CapabilityEnablement, CapabilityStatusDot } from "../CapabilityControls.js";
import { EditAction, ResourceSection, ResourceView } from "../ResourceView.js";
import { L } from "../../lexicon.js";
import { graphOptionLabel, missingGraphReason, triggerLabel } from "./trigger-label.js";
import { describeCron, formatCronRun, nextCronRun } from "../../lib/cron.js";
import { relativeTime } from "../../lib/conversation.js";
import {
  WEBHOOK_SECRET_PLACEHOLDER,
  webhookCurlExample,
  webhookInvokeUrl,
} from "./webhook-secret.js";
import { threadAgent } from "../../lib/thread-agent.js";
import { useAppToast } from "../AppToast.js";

const PIZZA_BOT_ASSISTANT = {
  id: PIZZA_BOT_AGENT.id,
  name: PIZZA_BOT_AGENT.name,
  avatar: PIZZA_BOT_AGENT.avatar,
  description: PIZZA_BOT_AGENT.description,
  suggestedPrompts: [],
};

export function TriggerView({
  trigger,
  apiBase,
  defaultTimezone,
  revealedWebhookSecret,
  graphs,
  agents,
  onOpenGraph,
  onEnabledChange,
  onRun,
  onEdit,
}: {
  trigger: TriggerDef;
  apiBase: string;
  defaultTimezone?: string;
  revealedWebhookSecret?: string;
  graphs: GraphSpec[];
  agents: readonly AgentCatalogEntryInfo[];
  onOpenGraph: (graphId: string) => void;
  onEnabledChange: (enabled: boolean) => Promise<void>;
  onRun: () => void;
  onEdit: () => void;
}) {
  const notify = useAppToast();
  const copyCurl = (curl: string) => {
    // navigator.clipboard is absent outside secure contexts.
    (navigator.clipboard?.writeText(curl) ?? Promise.reject(new Error("Clipboard access is unavailable.")))
      .catch((error: unknown) =>
      notify({
        title: "Couldn’t copy to the clipboard",
        description: error instanceof Error ? error.message : undefined,
        tone: "error",
      }));
  };
  const isCron = trigger.kind === "cron";
  const noun = isCron ? L.schedule : L.webhook;
  const timezone = trigger.timezone ?? defaultTimezone;
  const next = isCron && trigger.cron ? nextCronRun(trigger.cron, new Date(), timezone) : null;
  const lastRun = trigger.lastRunAt ? `Last ran ${relativeTime(trigger.lastRunAt)}` : "Never run";
  const invokeUrl = isCron ? null : webhookInvokeUrl(apiBase, trigger.id);
  const graph = trigger.graphId ? graphs.find((g) => g.id === trigger.graphId) : undefined;
  // The agent list may still be loading; only a loaded list can show the agent is gone.
  const agent = !trigger.agentId
    ? undefined
    : agents.length === 0
      ? { name: trigger.agentId, unavailable: undefined }
      : threadAgent(trigger.agentId, agents, PIZZA_BOT_ASSISTANT);
  const curl = invokeUrl
    ? webhookCurlExample(invokeUrl, revealedWebhookSecret ?? WEBHOOK_SECRET_PLACEHOLDER)
    : null;

  return (
    <ResourceView
      glyph={isCron ? <CalendarClock size={28} strokeWidth={1.5} /> : <Webhook size={28} strokeWidth={1.5} />}
      name={triggerLabel(trigger)}
      status={
        <>
          <CapabilityStatusDot
            state={trigger.enabled ? "active" : "disabled"}
            label={trigger.enabled ? "Enabled" : "Disabled"}
          />{" "}
          {[trigger.enabled ? "Enabled" : "Disabled", next && `Next ${formatCronRun(next, timezone)}`, lastRun]
            .filter(Boolean)
            .join(" · ")}
        </>
      }
      provenance={
        isCron ? (
          <span>
            {trigger.name && trigger.cron ? `${describeCron(trigger.cron)} · ` : ""}
            <code>{trigger.cron}</code>
            {timezone ? ` · ${timezone}` : ""}
          </span>
        ) : (
          <code>{trigger.id}</code>
        )
      }
      headerAction={<EditAction onEdit={onEdit} />}
    >
      <CapabilityEnablement enabled={trigger.enabled} noun={noun} onChange={onEnabledChange} />
      <section className="resource-inline-action">
        <div className="resource-inline-action-copy">
          <div className="resource-inline-action-title">Run now</div>
          <div className="resource-inline-action-detail">
            {!trigger.enabled
              ? `Enable this ${noun.toLowerCase()} to run it.`
              : trigger.graphId
                ? `Start a run of ${graph?.name ?? trigger.graphId} from this ${noun.toLowerCase()} immediately.`
                : `Start a conversation with ${agent?.name ?? PIZZA_BOT_AGENT.name} from this ${noun.toLowerCase()} immediately.`}
          </div>
        </div>
        <button type="button" className="btn-secondary" onClick={onRun} disabled={!trigger.enabled}>
          <Play size={14} /> Run now
        </button>
      </section>
      {trigger.graphId ? (
        <ResourceSection title="Runs graph" icon={<Network size={14} />}>
          {graph ? (
            <button type="button" className="resource-card-link trigger-graph-link" onClick={() => onOpenGraph(graph.id)}>
              {graphOptionLabel(graph)}
              <code>{graph.id}</code>
            </button>
          ) : graphs.length === 0 ? (
            // The graph list may still be loading; only a loaded list can show the graph is gone.
            <code>{trigger.graphId}</code>
          ) : (
            <p className="resource-card-empty">
              Graph <code>{trigger.graphId}</code> is unavailable because {missingGraphReason(trigger.graphId)}, so
              runs will fail. Choose another one from Edit.
            </p>
          )}
          {!isCron && (
            <p className="resource-card-empty">
              The request body reaches the graph as <code>input.body</code>.
            </p>
          )}
        </ResourceSection>
      ) : null}
      {agent ? (
        <ResourceSection title="Agent" icon={<Bot size={14} />}>
          <p>{agent.name}</p>
          {agent.unavailable && (
            <p className="resource-card-empty">
              {agent.unavailable.replace(/\.$/, "")}. Runs will fail until it can reply; choose another one from Edit.
            </p>
          )}
        </ResourceSection>
      ) : null}
      {trigger.graphId && !trigger.prompt ? null : (
        <ResourceSection title="Seed prompt" icon={<MessageSquareText size={14} />}>
          {trigger.prompt ? (
            <pre className="skill-card-body">{trigger.prompt}</pre>
          ) : (
            <p className="resource-card-empty">
              No seed prompt. The request body must include a <code>prompt</code>.
            </p>
          )}
        </ResourceSection>
      )}
      {invokeUrl && curl && (
        <ResourceSection
          title="How to trigger"
          icon={<Webhook size={14} />}
          aside={
            <button
              type="button"
              className="icon-btn"
              title="Copy curl command"
              aria-label="Copy curl command"
              onClick={() => copyCurl(curl)}
            >
              <Copy size={15} />
            </button>
          }
        >
          <pre className="skill-card-body">{curl}</pre>
          <p className="resource-card-empty">
            {revealedWebhookSecret ? (
              "Copy this secret now. It won’t be shown again."
            ) : (
              <>
                Replace <code>{WEBHOOK_SECRET_PLACEHOLDER}</code> with your saved secret, or set a new one
                from Edit.
              </>
            )}
          </p>
        </ResourceSection>
      )}
    </ResourceView>
  );
}
