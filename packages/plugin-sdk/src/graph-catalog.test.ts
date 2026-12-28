import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pluginManifestSchema } from "@pizza-bot/plugin-api";
import { FsPluginLoader, PluginPathError } from "./loader.js";
import { loadGraphCatalog } from "./graph-catalog.js";
import { ContributionRegistry, PluginContributionCollisionError } from "./registry.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })));
});

const graph = (extra: Record<string, unknown> = {}) => ({
  name: "Triage",
  nodes: [{ id: "summarize", type: "llm", prompt: "Summarize {{input.text}}", output: "summary" }],
  edges: [
    { from: "start", to: "summarize" },
    { from: "summarize", to: "end" },
  ],
  ...extra,
});

async function plugin(name: string, files: Record<string, unknown>, graphs: unknown = "./graphs"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "plugin-graphs-"));
  roots.push(root);
  await mkdir(join(root, ".claude-plugin"), { recursive: true });
  await mkdir(join(root, "graphs"), { recursive: true });
  await writeFile(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name, graphs }));
  for (const [file, body] of Object.entries(files)) {
    await writeFile(join(root, "graphs", file), typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

async function load(root: string, into = new ContributionRegistry()): Promise<ContributionRegistry> {
  const loader = new FsPluginLoader();
  const manifest = await loader.readManifest(join(root, ".claude-plugin", "plugin.json"));
  await loader.load(manifest, root, into);
  return into;
}

describe("plugin graphs", () => {
  it("parses the graphs field in either shape", () => {
    expect(pluginManifestSchema.parse({ name: "p", graphs: "./graphs" }).graphs).toBe("./graphs");
    expect(pluginManifestSchema.parse({ name: "p", graphs: ["./a.json"] }).graphs).toEqual(["./a.json"]);
  });

  it("registers .json files under <plugin>/<local-id> and serves the spec under that id", async () => {
    const root = await plugin("mail-tools", {
      "triage.json": graph({ id: "triage" }),
      "unnamed.json": graph(),
      "notes.md": "ignored",
    });
    const registry = await load(root);
    expect([...registry.graphs.keys()].sort()).toEqual(["mail-tools/triage", "mail-tools/unnamed"]);

    const catalog = await loadGraphCatalog(registry);
    expect(catalog.get("mail-tools/triage")).toMatchObject({
      pluginName: "mail-tools",
      localId: "triage",
      spec: { id: "mail-tools/triage", name: "Triage" },
    });
    expect(catalog.get("mail-tools/unnamed")?.spec.id).toBe("mail-tools/unnamed");
  });

  it("keeps the same local id apart across plugins", async () => {
    const registry = await load(await plugin("a", { "triage.json": graph() }));
    await load(await plugin("b", { "triage.json": graph() }), registry);
    expect([...(await loadGraphCatalog(registry)).keys()].sort()).toEqual(["a/triage", "b/triage"]);
  });

  it("refuses the same graph twice from one plugin", async () => {
    const root = await plugin("a", { "triage.json": graph() }, ["./graphs", "./graphs/triage.json"]);
    await expect(load(root)).rejects.toBeInstanceOf(PluginContributionCollisionError);
  });

  it("refuses a declared file that is not JSON", async () => {
    const root = await plugin("a", { "triage.md": "x" }, "./graphs/triage.md");
    await expect(load(root)).rejects.toBeInstanceOf(PluginPathError);
  });

  it("skips invalid graphs and logs why, keeping valid siblings", async () => {
    const root = await plugin("a", {
      "good.json": graph(),
      "Bad Name.json": graph(),
      "mismatch.json": graph({ id: "other" }),
      "broken.json": "{",
      "empty.json": graph({ nodes: [] }),
    });
    const log: string[] = [];
    const catalog = await loadGraphCatalog(await load(root), (m) => log.push(m));
    expect([...catalog.keys()]).toEqual(["a/good"]);
    expect(log.filter((m) => m.startsWith("skipping graph"))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"a/Bad Name": the file name'),
        expect.stringContaining('"a/mismatch": id "other" does not match'),
        expect.stringContaining('"a/broken": invalid JSON'),
        expect.stringContaining('"a/empty": nodes'),
      ]),
    );
  });

  it("skips a graph whose qualified id is too long", async () => {
    const name = "p".repeat(100);
    const catalog = await loadGraphCatalog(await load(await plugin(name, { [`${"g".repeat(40)}.json`]: graph() })));
    expect(catalog.size).toBe(0);
  });

  it("migrates legacy plugin graphs with unsynchronized parallel merges in memory", async () => {
    const legacy = {
      name: "Legacy Parallel",
      nodes: [
        { id: "a", type: "transform", set: { x: 1 } },
        { id: "b", type: "transform", set: { y: 2 } },
        { id: "meet", type: "transform", set: { z: 3 } },
      ],
      edges: [
        { from: "start", to: "a" },
        { from: "start", to: "b" },
        { from: "a", to: "meet" },
        { from: "b", to: "meet" },
        { from: "meet", to: "end" },
      ],
    };
    const log: string[] = [];
    const catalog = await loadGraphCatalog(await load(await plugin("legacy-pkg", { "parallel.json": legacy })), (m) =>
      log.push(m),
    );
    const loaded = catalog.get("legacy-pkg/parallel");
    expect(loaded).toBeDefined();
    expect(loaded?.spec.nodes.some((n) => n.id === "join_meet" && n.type === "join")).toBe(true);
    expect(log).toContain('graph "legacy-pkg/parallel": migrated parallel merge in memory: inserted join_meet');
  });
});
