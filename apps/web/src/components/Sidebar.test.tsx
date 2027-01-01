import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "@/api-client";
import { HotkeyProvider } from "../hotkeys/index.js";
import { AppToastProvider } from "./AppToast.js";
import { Sidebar } from "./Sidebar.js";

describe("Sidebar folders header", () => {
  it("renders a collapsible Folders header with Create folder and without the filter-more button", () => {
    const html = renderToStaticMarkup(
      <HotkeyProvider>
        <AppToastProvider>
          <Sidebar
            client={{} as ApiClient}
            openedThreads={new Set()}
            activeThreadId={null}
            onSelect={vi.fn()}
            onNewChat={vi.fn()}
            onOpenThread={vi.fn()}
            onDeleted={vi.fn()}
          />
        </AppToastProvider>
      </HotkeyProvider>,
    );

    expect(html).not.toContain("sidebar-filter-more");
    expect(html).not.toContain("Hide folder filters");
    expect(html).not.toContain("Show folder filters");
    expect(html).toContain('class="sidebar-folders collapsed"');
    expect(html).toContain('class="sidebar-folders-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Create folder"');
    expect(html).not.toContain('id="sidebar-folder-list"');
  });
});
