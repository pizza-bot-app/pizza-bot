import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SettingsModule } from "./SettingsModule.js";

function renderSettings(
  maxToolCalls: number,
  maxSubagentToolCalls: number,
  groundingJudge = "off",
  models: Array<{ id: string; displayName: string; provider: string }> = [],
  decisionModels: Array<{ id: string; displayName: string; provider: string }> = [],
): string {
  return renderToStaticMarkup(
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
      providers={[]}
      models={{ models, decisionModels } as never}
      allModels={{ models: [] } as never}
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
      groundingJudge={groundingJudge}
      onGroundingJudgeChange={vi.fn()}
      notificationsAvailable={false}
      notifyOnRunCompletion={false}
      notifyOnActionRequired={false}
      onNotificationToggle={vi.fn()}
      category="general"
      onCategoryChange={vi.fn()}
      runningCount={0}
    />,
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

describe("SettingsModule claim checking", () => {
  it("ships off, and offers an automatic small model beside every selectable model", () => {
    const html = renderSettings(40, 80, "off", [
      { id: "anthropic:claude-haiku-4-5", displayName: "Claude Haiku 4.5", provider: "anthropic" },
    ]);

    expect(html).toContain('<option value="off" selected="">Off</option>');
    expect(html).toContain('<option value="auto">Automatic (small model)</option>');
    expect(html).toContain('<option value="anthropic:claude-haiku-4-5">Claude Haiku 4.5</option>');
  });

  it("groups decision models apart from chat models, and lists a saved one once", () => {
    const html = renderSettings(
      40,
      80,
      "llamacpp:lev",
      [{ id: "anthropic:claude-haiku-4-5", displayName: "Claude Haiku 4.5", provider: "anthropic" }],
      [{ id: "llamacpp:lev", displayName: "lev", provider: "llamacpp" }],
    );

    expect(html).toContain('<optgroup label="Decision models"><option value="llamacpp:lev" selected="">lev</option></optgroup>');
    expect(html).toContain('<optgroup label="Chat models"><option value="anthropic:claude-haiku-4-5">');
    expect(html.match(/value="llamacpp:lev"/g)).toHaveLength(1);
  });

  it("keeps a saved judge selectable when its provider no longer lists it", () => {
    const html = renderSettings(40, 80, "ollama:qwen3.5:4b");

    expect(html).toContain('<option value="ollama:qwen3.5:4b" selected="">ollama:qwen3.5:4b</option>');
  });
});
