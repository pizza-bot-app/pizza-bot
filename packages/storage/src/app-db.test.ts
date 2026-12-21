import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { APP_DB_SCHEMA_VERSION, openAppDatabase } from "./app-db.js";
import { ThreadStore } from "./threads.js";

const searchInit = vi.hoisted(() => ({ fail: false }));
vi.mock("./search.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./search.js")>();
  class FailableSearchStore extends actual.SearchStore {
    constructor(...args: ConstructorParameters<typeof actual.SearchStore>) {
      if (searchInit.fail) throw new Error("search init failed");
      super(...args);
    }
  }
  return { ...actual, SearchStore: FailableSearchStore };
});

const tmpFiles: string[] = [];
function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pizza-appdb-"));
  tmpFiles.push(dir);
  return path.join(dir, "app.sqlite");
}
afterEach(() => {
  for (const d of tmpFiles.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("openAppDatabase: single shared handle", () => {
  it("backs all three stores with the ONE handle it opened", () => {
    const app = openAppDatabase(tmpDb());
    const handleOf = (s: object) => (s as unknown as { db: unknown }).db;
    expect(handleOf(app.triggers)).toBe(app.db);
    expect(handleOf(app.threadStore)).toBe(app.db);
    expect(handleOf(app.search)).toBe(app.db);
    expect(handleOf(app.settings)).toBe(app.db);
    expect(handleOf(app.capabilityPreferences)).toBe(app.db);
    app.close();
  });

  it("restricts the data directory and database to the current user", () => {
    const dbPath = tmpDb();
    const directory = path.dirname(dbPath);
    fs.chmodSync(directory, 0o755);

    const app = openAppDatabase(dbPath);

    if (process.platform !== "win32") {
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    }
    app.close();
  });

  it("closes the shared handle exactly once (owner owns it)", () => {
    const app = openAppDatabase(tmpDb());
    expect(app.db.open).toBe(true);
    app.triggers.close();
    app.threadStore.close();
    app.search.close();
    expect(app.db.open).toBe(true);
    app.close();
    expect(app.db.open).toBe(false);
  });

  it("lets all three stores coexist + read each other's writes on disk", () => {
    const app = openAppDatabase(tmpDb());
    app.triggers.create({ id: "t1", kind: "cron", enabled: true, cron: "0 * * * *" });
    app.threadStore.create({ threadId: "th1", title: "shared" });
    app.search.reindexThread("th1", [{ id: "m1", content: "shared handle works", getType: () => "human" }]);

    expect(app.triggers.get("t1")?.cron).toBe("0 * * * *");
    expect(app.threadStore.get("th1")?.title).toBe("shared");
    expect(app.search.search("shared").map((h) => h.threadId)).toEqual(["th1"]);
    app.close();
  });

  it(":memory: now shares ONE db so the three stores coexist in-process", () => {
    const app = openAppDatabase(":memory:");
    app.triggers.create({ id: "t1", kind: "webhook", enabled: true, webhookSecret: "s" });
    app.threadStore.create({ threadId: "th1", title: "in-memory" });
    app.search.reindexThread("th1", [{ id: "m1", content: "memory coexistence", getType: () => "ai" }]);

    expect(app.triggers.get("t1")?.hasWebhookSecret).toBe(true);
    expect(app.triggers.verifyWebhookSecret("t1", "s")).toBe(true);
    expect(app.threadStore.get("th1")?.title).toBe("in-memory");
    expect(app.search.search("coexistence")).toHaveLength(1);
    const names = app.db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table','virtual') OR name = 'messages_fts'")
      .all()
      .map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["triggers", "trigger_occurrences", "threads", "messages_fts"]));
    app.close();
  });
});

describe("openAppDatabase: schema version and the 2.0 settings migration", () => {
  function seedPre2(dbPath: string, seed: (db: Database.Database) => void): void {
    const db = new Database(dbPath);
    seed(db);
    db.close();
  }
  const userVersion = (app: { db: Database.Database }) => app.db.pragma("user_version", { simple: true });

  it("stamps a fresh database and leaves Memories at the 2.0 default", () => {
    const app = openAppDatabase(tmpDb());
    expect(userVersion(app)).toBe(APP_DB_SCHEMA_VERSION);
    expect(app.settings.get().enableMemories).toBe(true);
    app.close();
  });

  it("keeps Memories off for a pre-2.0 database that has threads but no settings table", () => {
    const dbPath = tmpDb();
    seedPre2(dbPath, (db) => new ThreadStore(db).create({ threadId: "th1", title: "from 1.x" }));

    const app = openAppDatabase(dbPath);

    expect(userVersion(app)).toBe(APP_DB_SCHEMA_VERSION);
    expect(app.settings.get().enableMemories).toBe(false);
    expect(app.threadStore.get("th1")?.title).toBe("from 1.x");
    app.close();
  });

  it("never overwrites a choice a pre-2.0 install saved", () => {
    const dbPath = tmpDb();
    const app1 = openAppDatabase(dbPath);
    app1.settings.patch({ enableMemories: true });
    app1.db.pragma("user_version = 0");
    app1.close();

    const app = openAppDatabase(dbPath);
    expect(app.settings.get().enableMemories).toBe(true);
    app.close();
  });

  it("does not migrate again once stamped, so a later opt-in sticks", () => {
    const dbPath = tmpDb();
    seedPre2(dbPath, (db) => new ThreadStore(db).create({ threadId: "th1", title: "from 1.x" }));
    const first = openAppDatabase(dbPath);
    first.settings.patch({ enableMemories: true });
    first.close();

    const app = openAppDatabase(dbPath);
    expect(app.settings.get().enableMemories).toBe(true);
    app.close();
  });

  it("keeps a fresh install fresh when its first start fails after threads exist", () => {
    const dbPath = tmpDb();
    searchInit.fail = true;
    try {
      expect(() => openAppDatabase(dbPath)).toThrow("search init failed");
    } finally {
      searchInit.fail = false;
    }

    const app = openAppDatabase(dbPath);
    expect(userVersion(app)).toBe(APP_DB_SCHEMA_VERSION);
    expect(app.settings.get().enableMemories).toBe(true);
    app.close();
  });

  it.each([
    ["a JSON string", JSON.stringify("true")],
    ["malformed JSON", "not json"],
  ])("keeps Memories off when a pre-2.0 install saved %s", (_label, stored) => {
    const dbPath = tmpDb();
    seedPre2(dbPath, (db) => {
      new ThreadStore(db);
      db.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
      db.prepare("INSERT INTO app_settings VALUES ('enableMemories', ?, '2026-01-01')").run(stored);
    });

    const app = openAppDatabase(dbPath);
    expect(app.settings.get().enableMemories).toBe(false);
    app.close();
  });

  it("keeps a saved false through the upgrade", () => {
    const dbPath = tmpDb();
    const app1 = openAppDatabase(dbPath);
    app1.settings.patch({ enableMemories: false });
    app1.db.pragma("user_version = 0");
    app1.close();

    const app = openAppDatabase(dbPath);
    expect(app.settings.get().enableMemories).toBe(false);
    app.close();
  });

  it("treats a version-0 database without threads as fresh", () => {
    const dbPath = tmpDb();
    seedPre2(dbPath, (db) => db.exec("CREATE TABLE unrelated (x INTEGER)"));
    const app = openAppDatabase(dbPath);
    expect(app.settings.get().enableMemories).toBe(true);
    app.close();
  });
});

describe("openAppDatabase: selected models become favorites", () => {
  function seedVersion1(rows: Record<string, unknown>, defaults: Record<string, string> = {}): string {
    const dbPath = tmpDb();
    const app = openAppDatabase(dbPath);
    app.db.exec(
      "CREATE TABLE provider_model_preferences (provider_id TEXT PRIMARY KEY, preferences TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
    const insert = app.db.prepare("INSERT INTO provider_model_preferences VALUES (?, ?, '2026-01-01')");
    for (const [id, value] of Object.entries(rows)) {
      insert.run(id, typeof value === "string" ? value : JSON.stringify(value));
    }
    if (defaults.automatic) app.providerConfigs.setAutomaticModel(defaults.automatic);
    if (defaults.explicit) app.providerConfigs.setDefaultModel(defaults.explicit);
    app.db.pragma("user_version = 1");
    app.close();
    return dbPath;
  }

  it("imports active selections and pins the automatic model they bounded", () => {
    const dbPath = seedVersion1(
      {
        bedrock: { mode: "selected", selected: ["amazon.nova-pro-v1:0", "claude-sonnet-5"] },
        openai: { mode: "all", selected: ["gpt-5"] },
        google: "not json",
      },
      { automatic: "bedrock:claude-sonnet-5" },
    );

    const app = openAppDatabase(dbPath);
    expect(app.settings.get().favoriteModels).toEqual([
      "bedrock:amazon.nova-pro-v1:0",
      "bedrock:claude-sonnet-5",
    ]);
    expect(app.providerConfigs.getDefaultModel()).toBe("bedrock:claude-sonnet-5");
    app.settings.setFavoriteModel("bedrock:claude-sonnet-5", false);
    app.close();

    const reopened = openAppDatabase(dbPath);
    expect(reopened.settings.get().favoriteModels).toEqual(["bedrock:amazon.nova-pro-v1:0"]);
    reopened.close();
  });

  it("keeps an explicit default", () => {
    const app = openAppDatabase(
      seedVersion1(
        { bedrock: { mode: "selected", selected: ["a"] } },
        { automatic: "bedrock:a", explicit: "openai:gpt-5" },
      ),
    );
    expect(app.providerConfigs.getDefaultModel()).toBe("openai:gpt-5");
    app.close();
  });

  it("leaves automatic selection alone when no filter was active", () => {
    const app = openAppDatabase(
      seedVersion1({ bedrock: { mode: "all", selected: ["a"] } }, { automatic: "bedrock:a" }),
    );
    expect(app.settings.get().favoriteModels).toEqual([]);
    expect(app.providerConfigs.getDefaultModel()).toBeUndefined();
    app.close();
  });
});
