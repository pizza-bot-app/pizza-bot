import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ModelsInfo, ProviderView, StatusInfo } from "@/api-client";
import { HotkeyProvider } from "../../hotkeys/index.js";
import { AppToastProvider } from "../AppToast.js";
import { SettingsModule, type SettingsCategory } from "./SettingsModule.js";

function renderSettings(
  maxToolCalls: number,
  maxSubagentToolCalls: number,
  options: {
    category?: SettingsCategory;
    providers?: ProviderView[];
    allModels?: ModelsInfo;
    providerStatuses?: StatusInfo["inference"]["providers"];
  } = {},
): string {
  return renderToStaticMarkup(
    <HotkeyProvider>
      <AppToastProvider>
        <SettingsModule
          client={{} as never}
          theme="dark"
          onThemeChange={vi.fn()}
          palette="golden"
          onPaletteChange={vi.fn()}
          persona=""
          personaStatus="idle"
          onPersonaChange={vi.fn()}
          onPersonaSave={vi.fn()}
          providers={options.providers ?? []}
          providerStatuses={options.providerStatuses}
          models={{ models: [], default: "", automatic: null }}
          allModels={options.allModels ?? { models: [], default: "", automatic: null }}
          defaultModel={null}
          onProviderSave={async () => undefined}
          onProviderRemove={async () => undefined}
          onLoadProviderFieldOptions={async () => ({ options: [] })}
          onRetryModels={async () => undefined}
          favoriteModels={{ ids: [], toggle: vi.fn() }}
          onSetDefaultModel={async () => undefined}
          enableMemories={false}
          onFeatureToggle={vi.fn()}
          maxToolCalls={maxToolCalls}
          maxSubagentToolCalls={maxSubagentToolCalls}
          onToolCallLimitChange={vi.fn()}
          notificationsAvailable={false}
          notifyOnRunCompletion={false}
          notifyOnActionRequired={false}
          onNotificationToggle={vi.fn()}
          category={options.category ?? "general"}
          onCategoryChange={vi.fn()}
          runningCount={0}
        />
      </AppToastProvider>
    </HotkeyProvider>,
  );
}

describe("SettingsModule tool-call limit", () => {
  it("shows separate limits for the orchestrator and subagents", () => {
    const html = renderSettings(40, 80);

    expect(html).toContain('aria-label="Orchestrator tool calls per turn"');
    expect(html).toContain('aria-label="Subagent tool calls per task"');
    expect(html.match(/placeholder="No limit"/g)).toHaveLength(2);
    expect(html.match(/Leave empty for no limit\./g)).toHaveLength(2);
  });

  // A number input reports "" for text it cannot parse, which the field must not read
  // as the empty "no limit" state.
  it("takes the raw draft rather than delegating parsing to a number input", () => {
    const html = renderSettings(40, 80);

    expect(html).not.toContain('type="number"');
    expect(html.match(/inputMode="numeric"/g)).toHaveLength(2);
  });

  it("shows an empty field when a limit is disabled", () => {
    const html = renderSettings(-1, -1);

    expect(html).toMatch(
      /<input(?=[^>]*aria-label="Orchestrator tool calls per turn")(?=[^>]*value="")[^>]*>/,
    );
    expect(html).toMatch(
      /<input(?=[^>]*aria-label="Subagent tool calls per task")(?=[^>]*value="")[^>]*>/,
    );
  });

  it("reports no validation error until a draft is rejected", () => {
    const html = renderSettings(40, 80);

    expect(html).not.toContain("aria-invalid=\"true\"");
    expect(html).not.toContain("Enter a whole number");
  });

  it("renders the curated accent presets and custom color picker", () => {
    const html = renderSettings(40, 80);

    expect(html).toContain('aria-label="Accent color"');
    expect(html).toContain("Golden");
    expect(html).toContain("Parlor");
    expect(html).toContain("Tomato");
    expect(html).toContain("Sage");
    expect(html).toContain("Cobalt");
    expect(html).toContain("Neutral");
    expect(html).toContain('type="color"');
    expect(html).toMatch(/class="palette-pill active"[^>]*aria-pressed="true"/);
  });
});

describe("SettingsModule provider navigation", () => {
  it("nests provider sub-navigation under Providers and above Files with active providers first", () => {
    const html = renderSettings(40, 80, {
      category: "providers",
      providers: [
        { id: "anthropic", label: "Anthropic", configurable: true, availableWithoutConfig: false },
        { id: "google", label: "Google", configurable: true, availableWithoutConfig: false },
      ],
      allModels: {
        default: "google:gemini",
        automatic: null,
        models: [{ id: "google:gemini", displayName: "Gemini", provider: "google" }],
        providers: [
          {
            provider: "anthropic",
            status: "error",
            code: "credentials",
            modelCount: 0,
            stale: false,
            message: "Missing credentials",
            retryable: false,
          },
          { provider: "google", status: "ready", modelCount: 1, stale: false },
        ],
      },
      providerStatuses: [
        { name: "anthropic", label: "Anthropic", status: "unconfigured", modelCount: 0 },
        { name: "google", label: "Google", status: "connected", modelCount: 1 },
      ],
    });

    const navMatch = html.match(/<nav class="settings-nav"[^>]*>([\s\S]*?)<\/nav>/);
    expect(navMatch).not.toBeNull();
    const navHtml = navMatch![1]!;

    const providersIdx = navHtml.indexOf("<span>Providers</span>");
    const subNavIdx = navHtml.indexOf('class="settings-provider-nav"');
    const overviewIdx = navHtml.indexOf("<span>Overview</span>");
    const googleIdx = navHtml.indexOf('aria-label="Google: Available"');
    const anthropicIdx = navHtml.indexOf('aria-label="Anthropic: Not configured"');
    const filesIdx = navHtml.indexOf("<span>Files</span>");

    expect(providersIdx).toBeGreaterThan(-1);
    expect(subNavIdx).toBeGreaterThan(providersIdx);
    expect(overviewIdx).toBeGreaterThan(subNavIdx);
    expect(googleIdx).toBeGreaterThan(overviewIdx);
    expect(anthropicIdx).toBeGreaterThan(googleIdx);
    expect(filesIdx).toBeGreaterThan(anthropicIdx);
    expect(html).toContain('aria-label="Active"');
    expect(html).toContain('aria-label="More providers"');
    expect(html).toContain('aria-label="Search providers"');
  });
});
