import { describe, expect, it } from "vitest";
import { isAllowedRendererNavigation } from "./navigation-policy.js";
import { DESKTOP_RENDERER_ENTRY } from "./renderer-protocol.js";

describe("renderer navigation policy", () => {
  it("allows reloads and in-document state on the renderer entry", () => {
    expect(
      isAllowedRendererNavigation(
        `${DESKTOP_RENDERER_ENTRY}?view=inbox#thread`,
        DESKTOP_RENDERER_ENTRY,
      ),
    ).toBe(true);
    expect(
      isAllowedRendererNavigation(
        "app://PIZZA-BOT/index.html#settings",
        DESKTOP_RENDERER_ENTRY,
      ),
    ).toBe(true);
  });

  it("rejects arbitrary web, other app hosts/paths, and local-file navigation", () => {
    expect(isAllowedRendererNavigation("https://evil.example/", DESKTOP_RENDERER_ENTRY)).toBe(false);
    expect(isAllowedRendererNavigation("app://other/index.html", DESKTOP_RENDERER_ENTRY)).toBe(false);
    expect(isAllowedRendererNavigation("app://pizza-bot/other.html", DESKTOP_RENDERER_ENTRY)).toBe(false);
    expect(isAllowedRendererNavigation("file:///tmp/evil.html", DESKTOP_RENDERER_ENTRY)).toBe(false);
  });
});
