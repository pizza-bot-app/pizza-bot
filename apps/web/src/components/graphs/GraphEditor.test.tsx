import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { GraphSpec } from "@pizza-bot/core";
import { AppToastProvider } from "../AppToast.js";
import { GraphEditor } from "./GraphEditor.js";
import { ApiError } from "@/api-client";
import { checkGraphText, duplicateGraph, formatGraphJson, graphSpecOf, saveDuplicate } from "./graph-editor.js";

const spec: GraphSpec = {
  version: 1,
  id: "digest",
  name: "Digest",
  nodes: [{ id: "summarize", type: "llm", prompt: "Summarize {{input.text}}", output: "summary" }],
  edges: [
    { from: "start", to: "summarize" },
    { from: "summarize", to: "end" },
  ],
};
const none = new Set<string>();

describe("duplicateGraph", () => {
  const triage = { ...spec, id: "mail-tools/triage", name: "Triage", source: "plugin", pluginName: "mail-tools" } as const;

  it("copies a plugin graph to a flat user id that passes the editor's own check", () => {
    const copy = duplicateGraph(triage, none);
    expect(copy).toEqual({ ...spec, id: "triage", name: "Triage (copy)" });
    expect(checkGraphText(formatGraphJson(copy), { takenIds: none }).errors).toEqual([]);
  });

  it("picks a free id when the local id is taken", () => {
    expect(duplicateGraph(triage, new Set(["triage"])).id).toBe("triage-copy");
    expect(duplicateGraph(triage, new Set(["triage", "triage-copy"])).id).toBe("triage-copy-2");
  });

  it("moves to the next free id when the server already holds one the listing missed", async () => {
    const stored = new Set(["triage"]);
    const create = vi.fn(async (copy: GraphSpec) => {
      if (stored.has(copy.id)) throw new ApiError("create graph", 409, "Conflict", "a graph named it already exists", "exists");
      stored.add(copy.id);
    });
    expect((await saveDuplicate(triage, none, create)).id).toBe("triage-copy");
    expect((await saveDuplicate(triage, none, create)).id).toBe("triage-copy-2");
    expect(create).toHaveBeenCalledTimes(5);
  });

  it("gives two concurrent copies different ids", async () => {
    const stored = new Set<string>();
    const create = async (copy: GraphSpec) => {
      await Promise.resolve();
      if (stored.has(copy.id)) throw new ApiError("create graph", 409, "Conflict");
      stored.add(copy.id);
    };
    const [a, b] = await Promise.all([saveDuplicate(triage, none, create), saveDuplicate(triage, none, create)]);
    expect(new Set([a.id, b.id])).toEqual(new Set(["triage", "triage-copy"]));
  });

  it("reports a failure that is not an id conflict", async () => {
    const create = vi.fn(async () => {
      throw new ApiError("create graph", 400, "Bad Request", "invalid");
    });
    await expect(saveDuplicate(triage, none, create)).rejects.toMatchObject({ status: 400 });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("strips listing provenance from a spec", () => {
    expect(graphSpecOf({ ...spec, source: "user" })).toEqual(spec);
  });
});

describe("checkGraphText", () => {
  it("accepts a valid spec and says nothing about empty text", () => {
    expect(checkGraphText(formatGraphJson(spec), { takenIds: none })).toEqual({ spec, errors: [] });
    expect(checkGraphText("  ", { takenIds: none })).toEqual({ spec: null, errors: [] });
  });

  it("reports malformed JSON and the server's own validation errors", () => {
    expect(checkGraphText("{", { takenIds: none }).errors[0]).toMatch(/^Not valid JSON/);
    const dangling = { ...spec, edges: [spec.edges[0]] };
    expect(checkGraphText(JSON.stringify(dangling), { takenIds: none }).errors).toEqual([
      'node "summarize" has no outgoing edge',
    ]);
  });

  it("refuses a new graph that would overwrite a saved one", () => {
    expect(checkGraphText(JSON.stringify(spec), { takenIds: new Set(["digest"]) }).errors).toEqual([
      'a graph with id "digest" already exists',
    ]);
  });

  it("keeps an edited graph's id, which names its file", () => {
    const taken = new Set(["digest"]);
    expect(checkGraphText(JSON.stringify(spec), { fixedId: "digest", takenIds: taken }).spec).toEqual(spec);
    expect(checkGraphText(JSON.stringify({ ...spec, id: "other" }), { fixedId: "digest", takenIds: taken }).errors)
      .toEqual(['id must stay "digest"']);
  });
});

describe("GraphEditor", () => {
  const render = (graph: GraphSpec | null, onDelete?: () => void) =>
    renderToStaticMarkup(
      <AppToastProvider>
        <div style={{ width: 800, height: 600 }}>
          <GraphEditor
            graph={graph}
            takenIds={none}
            onSave={vi.fn()}
            onGenerate={vi.fn()}
            {...(onDelete ? { onDelete } : {})}
            onCancel={vi.fn()}
          />
        </div>
      </AppToastProvider>,
    );

  it("offers generation for a new graph and has nothing to preview yet", () => {
    const html = render(null);
    expect(html).toContain("New graph");
    expect(html).toContain("Generate with AI");
    expect(html).toContain("Generate a draft or write a spec to see its steps.");
  });

  it("edits an existing graph's spec with a preview and no generator", () => {
    const html = render(spec);
    expect(html).toContain("Edit Digest");
    expect(html).not.toContain("Generate with AI");
    expect(html).toContain("&quot;id&quot;: &quot;digest&quot;");
    expect(html).not.toContain("Generate a draft or write a spec");
  });

  it("offers Delete only for a saved graph", () => {
    expect(render(spec, vi.fn())).toContain("resource-editor-delete");
    expect(render(null, vi.fn())).not.toContain("resource-editor-delete");
    expect(render(spec)).not.toContain("resource-editor-delete");
  });
});
