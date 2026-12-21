import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SkillCatalogEntryInfo } from "@/api-client";
import { AppToastProvider } from "../AppToast.js";
import { HotkeyProvider } from "../../hotkeys/index.js";
import { SkillsModule } from "./SkillsModule.js";

const base = { description: "", source: "user", enabled: true } as const;

function renderList(skills: SkillCatalogEntryInfo[]): string {
  return renderToStaticMarkup(
    <HotkeyProvider>
      <AppToastProvider>
        <SkillsModule
          skills={{ skills }}
          onCreate={vi.fn()}
          onImport={vi.fn()}
          onUpdate={vi.fn()}
          onSetEnabled={vi.fn()}
          onDelete={vi.fn()}
          onGetBundle={vi.fn()}
          onGenerate={vi.fn()}
        />
      </AppToastProvider>
    </HotkeyProvider>,
  );
}

describe("SkillsModule list", () => {
  it("flags only the skills whose tool grants are ignored", () => {
    const html = renderList([
      { ...base, id: "legacy", name: "Legacy", ignoredToolGrants: { keys: ["tools"], tools: ["mcp:fs:*"], interruptOn: [] } },
      { ...base, id: "plain", name: "Plain" },
    ]);
    expect(html.match(/aria-label="Declares tool grants that are ignored"/g)).toHaveLength(1);
    expect(html.indexOf("Declares tool grants that are ignored")).toBeLessThan(html.indexOf(">Plain<"));
    expect(html).toContain("<title>Declares tool grants that are ignored</title>");
  });
});
