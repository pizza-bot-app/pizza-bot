import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { GraphSpec, TriggerDef } from "@pizza-bot/core";
import { AppToastProvider } from "../AppToast.js";
import { ScheduleEditor } from "./ScheduleEditor.js";
import { TriggerView } from "./TriggerView.js";

const digest: GraphSpec = {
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

const editor = (t: TriggerDef | null, kind: "cron" | "webhook" = "cron", graphs = [digest]) =>
  renderToStaticMarkup(
    <AppToastProvider>
      <ScheduleEditor
        kind={kind}
        defaultTimezone="UTC"
        graphs={graphs}
        trigger={t}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />
    </AppToastProvider>,
  );

const view = (t: TriggerDef, graphs = [digest]) =>
  renderToStaticMarkup(
    <AppToastProvider>
      <TriggerView
        trigger={t}
        apiBase="http://127.0.0.1:8787"
        graphs={graphs}
        onOpenGraph={vi.fn()}
        onEnabledChange={vi.fn()}
        onRun={vi.fn()}
        onEdit={vi.fn()}
        onBack={vi.fn()}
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
    expect(editor(trigger({ graphId: "gone" }))).toContain("gone (not found)");
    expect(editor(trigger({ graphId: "gone" }), "cron", [])).not.toContain("not found");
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
    expect(view(trigger({ graphId: "gone" }), [])).not.toContain("doesn’t exist");
  });

  it("keeps conversation schedules as they are", () => {
    const html = view(trigger({ prompt: "Summarize my inbox" }));
    expect(html).toContain("Start a conversation");
    expect(html).not.toContain("Runs graph");
  });
});
