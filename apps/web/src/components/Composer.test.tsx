import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient, ModelsInfo } from "@/api-client";
import { composerDraftStore } from "../composer-draft-store.js";
import { HotkeyProvider } from "../hotkeys/index.js";
import { Composer } from "./Composer.js";

const models = {
  models: [
    {
      id: "bedrock:us.anthropic.claude-sonnet-4-5",
      provider: "bedrock",
      displayName: "US Anthropic Claude Sonnet 4.5 (Bedrock)",
    },
    {
      id: "bedrock:global.anthropic.claude-sonnet-4-5",
      provider: "bedrock",
      displayName: "Global Anthropic Claude Sonnet 4.5 (Bedrock)",
    },
  ],
  providerLabels: { bedrock: "Amazon Bedrock" },
} as unknown as ModelsInfo;

describe("Composer", () => {
  it("renders attachment remove buttons with type=button so removing a chip never submits the form", () => {
    const threadId = "composer-attach-test";
    composerDraftStore.set(threadId, {
      text: "hello",
      model: "bedrock:us.anthropic.claude-sonnet-4-5",
      attachments: [
        {
          id: "att-1",
          url: "attachment://att-1",
          filename: "report.pdf",
          mediaType: "application/pdf",
          sizeBytes: 128,
        },
      ],
    });
    try {
      const html = renderToStaticMarkup(
        <HotkeyProvider>
          <Composer
            threadId={threadId}
            onSend={vi.fn(async () => {})}
            models={models}
            initialModel="bedrock:us.anthropic.claude-sonnet-4-5"
            client={{} as ApiClient}
          />
        </HotkeyProvider>,
      );
      expect(html).toMatch(/<button[^>]*type="button"[^>]*aria-label="Remove report\.pdf"/);
    } finally {
      composerDraftStore.clear(threadId);
    }
  });

  it("keeps regional model prefixes visible in the compact trigger label", () => {
    const html = renderToStaticMarkup(
      <HotkeyProvider>
        <Composer
          threadId="composer-region-test"
          onSend={vi.fn(async () => {})}
          models={models}
          initialModel="bedrock:us.anthropic.claude-sonnet-4-5"
          client={{} as ApiClient}
        />
      </HotkeyProvider>,
    );
    expect(html).toContain("US Claude Sonnet 4.5");
  });

  it("formats the streaming steer shortcut for the active platform instead of hardcoding ⌘/Ctrl", () => {
    const html = renderToStaticMarkup(
      <HotkeyProvider>
        <Composer
          threadId="composer-shortcut-test"
          streaming
          onSend={vi.fn(async () => {})}
          models={models}
          initialModel="bedrock:us.anthropic.claude-sonnet-4-5"
          client={{} as ApiClient}
        />
      </HotkeyProvider>,
    );
    expect(html).not.toContain("⌘/Ctrl+Enter");
    expect(html).toMatch(/(⌘Enter|Ctrl\+Enter) to send now/);
  });
});
