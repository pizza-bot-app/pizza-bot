import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TriggerDef } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { AppToastProvider } from "../AppToast.js";
import { HotkeyProvider } from "../../hotkeys/index.js";
import { ScheduleEditor } from "./ScheduleEditor.js";
import { TriggerModule, triggerMatcher } from "./TriggerModule.js";

const triggers: TriggerDef[] = [
  {
    id: "cron-1",
    kind: "cron",
    name: "Morning digest",
    enabled: true,
    cron: "0 9 * * *",
    prompt: "Summarize updates",
    createdAt: "2026-12-01T00:00:00.000Z",
  },
  {
    id: "hook-1",
    kind: "webhook",
    name: "Deploy hook",
    enabled: true,
    createdAt: "2026-12-01T00:00:00.000Z",
  },
];

describe("TriggerModule", () => {
  it("renders the Routines header, subpane tabs with counts, and a searchable schedule list", () => {
    const html = renderToStaticMarkup(
      <HotkeyProvider>
        <AppToastProvider>
          <TriggerModule
            kind="cron"
            onKindChange={vi.fn()}
            apiBase="http://127.0.0.1:8787"
            triggers={triggers}
            graphs={[]}
            agents={[]}
            onOpenGraph={vi.fn()}
            loading={false}
            onCreate={vi.fn()}
            onUpdate={vi.fn()}
            onDelete={vi.fn()}
            onRun={vi.fn()}
          />
        </AppToastProvider>
      </HotkeyProvider>,
    );
    expect(html).toContain(">Routines</h1>");
    expect(html).toContain('role="tablist" aria-label="Routines"');
    expect(html).toContain("Schedules");
    expect(html).toContain("Webhooks");
    expect(html).toContain("New schedule");
    expect(html).toContain('placeholder="Search schedules..."');
    expect(html).toContain('aria-label="Search schedules"');
    expect(html).toContain("Morning digest");
    expect(html).not.toContain("Deploy hook");
  });

  it("renders the detail empty state when there are no routines", () => {
    const html = renderToStaticMarkup(
      <HotkeyProvider>
        <AppToastProvider>
          <TriggerModule
            kind="cron"
            onKindChange={vi.fn()}
            apiBase="http://127.0.0.1:8787"
            triggers={[]}
            graphs={[]}
            agents={[]}
            onOpenGraph={vi.fn()}
            loading={false}
            onCreate={vi.fn()}
            onUpdate={vi.fn()}
            onDelete={vi.fn()}
            onRun={vi.fn()}
          />
        </AppToastProvider>
      </HotkeyProvider>,
    );
    expect(html).toContain('class="module-detail-empty"');
    expect(html).toContain("Select a schedule to see it, or create a new one.");
  });
});

describe("ScheduleEditor", () => {
  it("defers seed-prompt error styling on a fresh schedule and uses a switch for Enabled", () => {
    const html = renderToStaticMarkup(
      <AppToastProvider>
        <ScheduleEditor
          kind="cron"
          graphs={[]}
          agents={[]}
          trigger={null}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />
      </AppToastProvider>,
    );
    expect(html).not.toContain('aria-invalid="true"');
    expect(html).not.toContain("A seed prompt is required for scheduled runs.");
    expect(html).toContain("Required for scheduled runs.");
    expect(html).toContain('role="switch"');
  });

  it("does not show the replacement-secret warning on a new webhook", () => {
    const html = renderToStaticMarkup(
      <AppToastProvider>
        <ScheduleEditor
          kind="webhook"
          graphs={[]}
          agents={[]}
          trigger={null}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />
      </AppToastProvider>,
    );
    expect(html).not.toContain("replacement secret");
    expect(html).toContain("X-Trigger-Secret");
  });
});

describe("triggerMatcher", () => {
  it("matches a trigger by its agent's id or name", () => {
    const matches = triggerMatcher([{ id: "researcher", name: "Researcher" } as AgentCatalogEntryInfo]);
    const t: TriggerDef = { id: "trg_a", kind: "cron", enabled: true, agentId: "researcher", createdAt: "2026-12-01T00:00:00.000Z" };
    expect(matches(t, "researcher")).toBe(true);
    expect(matches(t, "search")).toBe(true);
    expect(matches({ ...t, agentId: undefined }, "research")).toBe(false);
  });
});
