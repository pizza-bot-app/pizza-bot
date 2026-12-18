import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ModelsInfo } from "@/api-client";
import { WorkThreadNotice } from "./ChatPane.js";
import { pinnedModelLabel } from "./Composer.js";

describe("WorkThreadNotice", () => {
  it("points the user back to the Todo to steer the agent", () => {
    const html = renderToStaticMarkup(<WorkThreadNotice agentName="Researcher" owned onOpenTodo={vi.fn()} />);
    expect(html).toContain("This is Researcher&#x27;s work on a Todo. Comment on the Todo to steer Researcher.");
    expect(html).toContain("Open the Todo");
    expect(html).toContain('role="note"');
  });

  it("offers Stop only while a check-in runs", () => {
    const idle = renderToStaticMarkup(<WorkThreadNotice agentName="Researcher" owned onOpenTodo={vi.fn()} />);
    expect(idle).not.toContain(">Stop<");
    const running = renderToStaticMarkup(
      <WorkThreadNotice agentName="Researcher" owned onOpenTodo={vi.fn()} onStop={vi.fn()} />,
    );
    expect(running).toContain("Stop</button>");
  });

  it("stops offering to steer an agent that handed the Todo on", () => {
    const html = renderToStaticMarkup(<WorkThreadNotice agentName="Researcher" owned={false} onOpenTodo={vi.fn()} />);
    expect(html).toContain("This is Researcher&#x27;s earlier work on a Todo it no longer owns.");
    expect(html).not.toContain("steer");
  });
});

describe("pinnedModelLabel", () => {
  const models = {
    models: [{ id: "bedrock:opus", displayName: "Claude Opus 5", provider: "bedrock" }],
  } as unknown as ModelsInfo;

  it("names a known model and falls back to the id", () => {
    expect(pinnedModelLabel("bedrock:opus", models)).not.toBe("bedrock:opus");
    expect(pinnedModelLabel("litellm:mock", models)).toBe("litellm:mock");
  });
});
