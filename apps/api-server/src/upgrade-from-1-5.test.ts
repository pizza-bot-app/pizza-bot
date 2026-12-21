import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { Hono } from "hono";
import { APP_DB_SCHEMA_VERSION } from "@pizza-bot/storage";
import { AgentHost } from "./agent-host.js";
import { buildApp } from "./index.js";
import {
  LEGACY_SKILL_FRONTMATTER,
  UNVERSIONED_GRAPHS,
  seedDataRoot15,
} from "./test-utils/data-root-1-5.js";

// The workspace stays at 1.5.0 until release prep; boot as the 2.0.0 host an
// upgrade lands on, so plugin engine ranges are judged as they will be then.
vi.mock("../package.json", async (importOriginal) => {
  const original = (await importOriginal<{ default: Record<string, unknown> }>()).default;
  return { default: { ...original, version: "2.0.0" } };
});

// Path overrides outrank `dataRoot`; with one set, startup migration would
// rewrite skills and agents outside the fixture.
const PATH_OVERRIDES = [
  "PIZZA_SKILLS_DIR",
  "PIZZA_AGENTS_DIR",
  "PIZZA_BUILTIN_SKILLS_DIR",
  "PIZZA_MEMORIES_DIR",
  "PIZZA_AGENT_MEMORY_DIR",
  "PIZZA_MCP_CONFIG",
  "PIZZA_EXTERNAL_PLUGINS_DIRS",
  "PIZZA_PLUGINS_DIR",
] as const;

beforeAll(() => {
  for (const name of PATH_OVERRIDES) vi.stubEnv(name, undefined);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

function removeDir(dir: string | undefined): void {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function userVersion(dbPath: string): unknown {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.pragma("user_version", { simple: true });
  } finally {
    db.close();
  }
}

async function getJson(app: Hono, path: string): Promise<unknown> {
  const response = await app.request(path);
  expect(response.status, path).toBe(200);
  return response.json();
}

describe("booting 2.0 on a 1.5 data root", () => {
  let root: string;
  let linkedSource: string;
  let shippedPlugins: string;
  let host: AgentHost | undefined;
  let app: Hono;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "upgrade-1-5-root-"));
    linkedSource = join(mkdtempSync(join(tmpdir(), "upgrade-1-5-linked-")), "linked-deploy");
    shippedPlugins = mkdtempSync(join(tmpdir(), "upgrade-1-5-shipped-"));
    seedDataRoot15(root, linkedSource);
    host = await AgentHost.create({ dataRoot: root, pluginsDir: shippedPlugins });
    app = buildApp(host);
  }, 60_000);

  afterAll(async () => {
    await host?.close();
    removeDir(root);
    removeDir(linkedSource && dirname(linkedSource));
    removeDir(shippedPlugins);
  });

  it("migrates app.sqlite and keeps threads, folders, triggers, and preferences", async () => {
    expect(host!.readiness).toBe("ready");
    expect(userVersion(join(root, "app.sqlite"))).toBe(APP_DB_SCHEMA_VERSION);

    const threads = (await getJson(app, "/threads/list")) as unknown[];
    expect(threads).toHaveLength(3);
    expect(threads).toEqual(expect.arrayContaining([
      expect.objectContaining({
        threadId: "thread-1-5-chat",
        title: "Plan the pizza party",
        pinned: true,
        modelId: "bedrock:global.anthropic.claude-sonnet-4-5",
        lastMessage: "Order two margheritas.",
      }),
      expect.objectContaining({ threadId: "thread-1-5-foldered", folderId: "folder-1-5-work" }),
      expect.objectContaining({ threadId: "thread-1-5-trigger", source: "trigger" }),
    ]));
    expect(await getJson(app, "/folders")).toEqual([
      expect.objectContaining({ folderId: "folder-1-5-work", name: "Work" }),
    ]);

    const triggers = (await getJson(app, "/triggers")) as unknown[];
    expect(triggers).toHaveLength(2);
    expect(triggers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "trigger-1-5-cron",
        kind: "cron",
        enabled: false,
        cron: "0 9 * * 1",
        timezone: "UTC",
        lastThreadId: "thread-1-5-trigger",
      }),
      expect.objectContaining({ id: "trigger-1-5-webhook", kind: "webhook", enabled: true, hasWebhookSecret: true }),
    ]));
    expect(host!.triggers.verifyWebhookSecret("trigger-1-5-webhook", "fixture-secret")).toBe(true);

    const { skills } = (await getJson(app, "/skills")) as { skills: Array<{ id: string; enabled: boolean }> };
    expect(skills.find((skill) => skill.id === "meeting-notes")?.enabled).toBe(false);
    expect(skills.find((skill) => skill.id === "inbox-digest")).toBeUndefined();
    const { servers } = (await getJson(app, "/mcp-servers")) as {
      servers: Array<{ id: string; enabled: boolean; status: string }>;
    };
    expect(servers.find((server) => server.id === "filesystem")).toMatchObject({
      enabled: false,
      status: "disabled",
    });
  });

  it("turns selected models into favorites and pins the automatic default", async () => {
    expect(await getJson(app, "/settings")).toMatchObject({
      favoriteModels: ["bedrock:global.anthropic.claude-sonnet-4-5"],
    });
    expect(await getJson(app, "/providers/default")).toEqual({
      default: "bedrock:global.anthropic.claude-sonnet-4-5",
    });
  });

  it("keeps Memory off for the 1.x install and drops the Automations switch", async () => {
    const settings = (await getJson(app, "/settings")) as Record<string, unknown>;
    expect(settings).toMatchObject({ enableMemories: false, theme: "dark" });
    expect(await host!.memoriesDirectory()).toBe(false);
    expect(settings).not.toHaveProperty("enableAutomations");
  });

  it("moves legacy skill grants into an agent and leaves a linked skill alone", async () => {
    const migratedSkill = readFileSync(join(root, "skills", "release-check", "SKILL.md"), "utf8");
    expect(migratedSkill).toMatch(/^---\r?\nname: release-check\r?\n/);
    expect(migratedSkill).not.toMatch(/^(tools|interruptOn):/m);

    const { agents } = (await getJson(app, "/agents")) as { agents: Array<Record<string, unknown>> };
    expect(agents).toEqual([
      expect.objectContaining({
        id: "release-check",
        source: "user",
        enabled: true,
        skills: ["release-check"],
        declaredTools: ["mcp:release-tools:check", "mcp:release-tools:publish"],
        interruptOn: { "mcp:release-tools:publish": { allowedDecisions: ["approve", "reject"] } },
      }),
    ]);

    const link = join(root, "skills", "linked-deploy");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(linkedSource, "SKILL.md"), "utf8")).toBe(
      LEGACY_SKILL_FRONTMATTER("linked-deploy", "deploy-tools"),
    );
    expect(existsSync(join(root, "agents", "linked-deploy.md"))).toBe(false);
    const { skills } = (await getJson(app, "/skills")) as { skills: Array<Record<string, unknown>> };
    expect(skills.find((skill) => skill.id === "linked-deploy")).toMatchObject({
      linked: true,
      enabled: true,
      ignoredToolGrants: {
        keys: ["tools", "interruptOn"],
        tools: ["mcp:deploy-tools:check", "mcp:deploy-tools:publish"],
        interruptOn: ["mcp:deploy-tools:publish"],
      },
    });
  });

  it("lists unversioned graph specs as version 1", async () => {
    const listing = (await getJson(app, "/graphs")) as { graphs: Array<Record<string, unknown>>; invalid: unknown[] };
    expect(listing.invalid).toEqual([]);
    expect(listing.graphs).toEqual(
      Object.values(UNVERSIONED_GRAPHS).map((spec) => ({ ...spec, version: 1, source: "user" })),
    );
  });

  it("reports the 1.x plugin as incompatible with the reason", async () => {
    const { plugins } = (await getJson(app, "/plugins")) as { plugins: Array<Record<string, unknown>> };
    expect(plugins).toEqual([
      expect.objectContaining({
        name: "legacy-workspace",
        status: "incompatible",
        engine: ">=1.0.0 <2.0.0",
        detail: "Requires Pizza Bot >=1.0.0 <2.0.0; this host is 2.0.0",
        contributions: { agents: 0, skills: 0, mcpServers: 0, graphs: 0 },
      }),
    ]);
  });

  it("backs up the 1.x database and skills before converting them", () => {
    const [backup, ...others] = readdirSync(join(root, "backups"));
    expect(others).toEqual([]);
    expect(userVersion(join(root, "backups", backup!, "app.sqlite"))).toBe(0);
    expect(readFileSync(join(root, "backups", backup!, "skills", "release-check", "SKILL.md"), "utf8")).toBe(
      LEGACY_SKILL_FRONTMATTER("release-check", "release-tools"),
    );
  });

  it("rejects a 1.x client handshake", async () => {
    const body = (await (await app.request("/")).json()) as { service: string; apiVersion: string };
    expect(body).toMatchObject({ service: "pizza-bot", apiVersion: "2" });
    // The 1.x desktop shell's probe refuses any backend whose apiVersion is not its own.
    const accepted1x = body.service === "pizza-bot" && body.apiVersion === "1";
    expect(accepted1x).toBe(false);
    // A 1.x web client's command endpoint is gone rather than half-served.
    const command = await app.request("/threads/t1/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method: "run.start", params: {} }),
    });
    expect(command.status).toBe(404);
  });

  it("leaves the upgraded root unchanged on the next start", async () => {
    const agentFile = join(root, "agents", "release-check.md");
    const agentBefore = readFileSync(agentFile, "utf8");
    await host!.close();
    host = undefined;
    host = await AgentHost.create({ dataRoot: root, pluginsDir: shippedPlugins });
    app = buildApp(host);

    expect(userVersion(join(root, "app.sqlite"))).toBe(APP_DB_SCHEMA_VERSION);
    expect(await getJson(app, "/settings")).toMatchObject({ enableMemories: false });
    expect(readFileSync(agentFile, "utf8")).toBe(agentBefore);
    const { agents } = (await getJson(app, "/agents")) as { agents: Array<{ id: string }> };
    expect(agents.map((agent) => agent.id)).toEqual(["release-check"]);
  }, 60_000);
});

describe("booting 2.0 on a fresh data root", () => {
  let root: string;
  let shippedPlugins: string;
  let host: AgentHost | undefined;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "upgrade-fresh-root-"));
    shippedPlugins = mkdtempSync(join(tmpdir(), "upgrade-fresh-shipped-"));
    host = await AgentHost.create({ dataRoot: root, pluginsDir: shippedPlugins });
  }, 60_000);

  afterAll(async () => {
    await host?.close();
    removeDir(root);
    removeDir(shippedPlugins);
  });

  it("defaults Memory on and stamps the schema version", () => {
    expect(host!.settings.get().enableMemories).toBe(true);
    expect(userVersion(join(root, "app.sqlite"))).toBe(APP_DB_SCHEMA_VERSION);
  });
});
