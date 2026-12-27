import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@pizza-bot/core";
import type { StatusInfo } from "@/api-client";
import { VersionMismatchBanner } from "./VersionMismatchBanner.js";

const render = (status?: Partial<StatusInfo>) =>
  renderToStaticMarkup(<VersionMismatchBanner status={status as StatusInfo | undefined} />);

describe("VersionMismatchBanner", () => {
  it("shows nothing before the first status or when versions match", () => {
    expect(render()).toBe("");
    expect(render({ protocolVersion: PROTOCOL_VERSION })).toBe("");
  });

  it("warns about a newer server and about one too old to report a version", () => {
    expect(render({ protocolVersion: PROTOCOL_VERSION + 1 })).toContain("different versions");
    expect(render({})).toContain("different versions");
  });
});
