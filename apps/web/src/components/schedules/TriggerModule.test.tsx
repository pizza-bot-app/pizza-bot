import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TriggerDef } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { AppToastProvider } from "../AppToast.js";
import { HotkeyProvider } from "../../hotkeys/index.js";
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
  it("renders the Automations header, subpane tabs with counts, and a searchable schedule list", () => {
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
    expect(html).toContain(">Automations</h1>");
    expect(html).toContain('role="tablist" aria-label="Automations"');
    expect(html).toContain("Schedules");
    expect(html).toContain("Webhooks");
    expect(html).toContain('placeholder="Search schedules..."');
    expect(html).toContain("Morning digest");
    expect(html).not.toContain("Deploy hook");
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
