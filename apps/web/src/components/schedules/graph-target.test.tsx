import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { GraphSpec, TriggerDef } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { AppToastProvider } from "../AppToast.js";
import { ScheduleEditor } from "./ScheduleEditor.js";
import { TriggerView } from "./TriggerView.js";

const digest: GraphSpec = {
  version: 1,
  id: "digest",
  name: "Morning digest",
  nodes: [{ id: "ask", type: "human", prompt: "Go?", output: "answer" }],
  edges: [
    { from: "start", to: "ask" },
    { from: "ask", to: "end" },
  ],
};

const trigger = (over: Partial<TriggerDef>): TriggerDef => ({
  id: "trg_1",
  kind: "cron",
  enabled: true,
  cron: "0 9 * * 1-5",
  createdAt: "2026-12-01T00:00:00.000Z",
  ...over,
});

const researcher: AgentCatalogEntryInfo = {
  id: "researcher",
  name: "Researcher",
  description: "Digs things up",
  enabled: true,
  status: "ready",
} as AgentCatalogEntryInfo;

const editor = (
  t: TriggerDef | null,
  kind: "cron" | "webhook" = "cron",
  graphs = [digest],
  agents: AgentCatalogEntryInfo[] = [researcher],
  graphsLoaded = true,
) =>
  renderToStaticMarkup(
    <AppToastProvider>
      <ScheduleEditor
        kind={kind}
        defaultTimezone="UTC"
        graphs={graphs}
        graphsLoaded={graphsLoaded}
        agents={agents}
        trigger={t}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />
    </AppToastProvider>,
  );

const view = (
  t: TriggerDef,
  graphs = [digest],
  agents: AgentCatalogEntryInfo[] = [researcher],
  graphsLoaded = true,
) =>
  renderToStaticMarkup(
    <AppToastProvider>
      <TriggerView
        trigger={t}
        apiBase="http://127.0.0.1:8787"
        graphs={graphs}
        graphsLoaded={graphsLoaded}
        agents={agents}
        onOpenGraph={vi.fn()}
        onEnabledChange={vi.fn()}
        onRun={vi.fn()}
        onEdit={vi.fn()}
      />
    </AppToastProvider>,
  );

describe("schedule editor graph target", () => {
  it("edits a graph schedule without requiring a seed prompt", () => {
    const html = editor(trigger({ graphId: "digest" }));
    expect(html).toMatch(/aria-pressed="true"[^>]*>A graph</);
    expect(html).toContain('<option value="digest" selected="">Morning digest</option>');
    expect(html).not.toContain("A seed prompt is required");
  });

  it("requires a seed prompt for a conversation schedule", () => {
    expect(editor(trigger({}))).toContain("A seed prompt is required");
  });

  it("flags a target graph that no longer exists once graphs have loaded", () => {
    expect(editor(trigger({ graphId: "gone" }))).toContain("gone (not available)");
    expect(editor(trigger({ graphId: "gone" }), "cron", [], [researcher], false)).not.toContain("not available");
  });

  it("offers plugin graphs by name and plugin, and keeps a removed one selected", () => {
    const triage: GraphSpec = { ...digest, id: "mail-tools/triage", name: "Triage" };
    expect(editor(trigger({ graphId: "digest" }), "cron", [digest, triage])).toContain(
      '<option value="mail-tools/triage">Triage (mail-tools plugin)</option>',
    );
    const html = editor(trigger({ graphId: "mail-tools/triage" }));
    expect(html).toMatch(/value="mail-tools\/triage"[^>]*selected=""[^>]*>mail-tools\/triage \(not available\)/);
    expect(html).toContain("mail-tools plugin that provided it");
  });

  it("says a plugin graph is gone when the plugin supplied the only graph", () => {
    const html = editor(trigger({ graphId: "mail-tools/triage" }), "cron", []);
    expect(html).toContain("mail-tools/triage (not available)");
    expect(html).toContain("mail-tools plugin that provided it");
    expect(html).not.toContain("No graphs yet");
  });

  it("explains that a webhook's body reaches the graph as input", () => {
    expect(editor(trigger({ kind: "webhook", graphId: "digest", hasWebhookSecret: true }), "webhook"))
      .toContain("<code>input.body</code>");
  });
});

describe("trigger view graph target", () => {
  it("names the graph a schedule runs instead of an empty seed prompt", () => {
    const html = view(trigger({ graphId: "digest" }));
    expect(html).toContain("Runs graph");
    expect(html).toContain("Morning digest");
    expect(html).toContain("Start a run of Morning digest");
    expect(html).not.toContain("Seed prompt");
  });

  it("still shows a graph schedule's seed prompt when it has one", () => {
    expect(view(trigger({ graphId: "digest", prompt: "Focus on email" }))).toContain("Focus on email");
  });

  it("warns when the graph is gone, but not while graphs are still loading", () => {
    expect(view(trigger({ graphId: "gone" }))).toContain("doesn’t exist");
    expect(view(trigger({ graphId: "gone" }), [], [researcher], false)).not.toContain("doesn’t exist");
  });

  it("names a plugin graph's plugin, and says when the plugin is gone", () => {
    const triage: GraphSpec = { ...digest, id: "mail-tools/triage", name: "Triage" };
    expect(view(trigger({ graphId: "mail-tools/triage" }), [digest, triage])).toContain("Triage (mail-tools plugin)");
    const gone = view(trigger({ graphId: "mail-tools/triage" }));
    expect(gone).toContain("the mail-tools plugin that provided it is not installed");
    expect(gone).toContain("runs will fail");
  });

  it("says a plugin graph is gone when the plugin supplied the only graph", () => {
    const html = view(trigger({ graphId: "mail-tools/triage" }), []);
    expect(html).toContain("the mail-tools plugin that provided it is not installed");
    expect(html).toContain("runs will fail");
  });

  it("keeps conversation schedules as they are", () => {
    const html = view(trigger({ prompt: "Summarize my inbox" }));
    expect(html).toContain("Start a conversation");
    expect(html).not.toContain("Runs graph");
  });
});

describe("schedule agent target", () => {
  it("defaults a conversation to Pizza Bot and offers enabled agents", () => {
    const html = editor(null);
    expect(html).toContain('<option value="" selected="">Pizza Bot</option>');
    expect(html).toContain('<option value="researcher">Researcher</option>');
    expect(html).toContain("starts a conversation with Pizza Bot");
  });

  it("keeps a saved agent that is gone, and warns that runs will fail", () => {
    const html = editor(trigger({ prompt: "go", agentId: "ghost" }));
    expect(html).toMatch(/value="ghost"[^>]*selected=""/);
    expect(html).toContain("can’t run right now");
  });

  it("names a saved agent that is turned off and says it is disabled", () => {
    const html = editor(trigger({ prompt: "go", agentId: "researcher" }), "cron", [digest], [
      { ...researcher, enabled: false, status: "disabled" },
    ]);
    expect(html).toContain("Researcher (Disabled)");
  });

  it("does not warn about a saved agent before the agent list loads", () => {
    expect(editor(trigger({ prompt: "go", agentId: "researcher" }), "cron", [digest], [])).not.toContain(
      "can’t run right now",
    );
    expect(view(trigger({ prompt: "go", agentId: "researcher" }), [digest], [])).not.toContain("Runs will fail");
  });

  it("hides the agent picker for a graph target", () => {
    expect(editor(trigger({ graphId: "digest" }))).not.toContain(">Agent<");
  });

  it("names the agent a trigger talks to", () => {
    const html = view(trigger({ prompt: "go", agentId: "researcher" }));
    expect(html).toContain("Start a conversation with Researcher");
    expect(html).not.toContain("Runs will fail");
    const missing = view(trigger({ prompt: "go", agentId: "ghost" }));
    expect(missing).toContain("Runs will fail");
    expect(missing).not.toContain("..");
  });
});
