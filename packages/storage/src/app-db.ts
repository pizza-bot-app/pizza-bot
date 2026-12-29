/** Owns the shared app.sqlite handle used by all app-level stores. */
import path from "node:path";
import Database from "better-sqlite3";
import { TriggerStore } from "./triggers.js";
import { ThreadStore } from "./threads.js";
import { SearchStore } from "./search.js";
import { SettingsStore } from "./settings.js";
import { ProviderConfigStore } from "./provider-configs.js";
import { AttachmentStore } from "./attachments.js";
import { EvidenceStore } from "./evidence.js";
import { ApprovalVerdictStore, ThreadActivityStore } from "./thread-activity.js";
import { PushSubscriptionStore } from "./push-subscriptions.js";
import { CapabilityPreferencesStore } from "./capability-preferences.js";
import { LocalFolderStore } from "./local-folders.js";
import { ensurePrivateDirectory, ensurePrivateFile } from "./private-files.js";
import { FolderStore } from "./folders.js";
import { TodoStore } from "./todos.js";
import { backupBeforeUpgrade, type UpgradeBackupOptions } from "./upgrade-backup.js";

/** `close()` is the sole owner of the shared handle's lifecycle. */
export interface AppDatabase {
  db: Database.Database;
  triggers: TriggerStore;
  threadStore: ThreadStore;
  folders: FolderStore;
  todos: TodoStore;
  search: SearchStore;
  settings: SettingsStore;
  providerConfigs: ProviderConfigStore;
  threadActivity: ThreadActivityStore;
  pushSubscriptions: PushSubscriptionStore;
  approvalVerdicts: ApprovalVerdictStore;
  capabilityPreferences: CapabilityPreferencesStore;
  localFolders: LocalFolderStore;
  /** Attachment metadata is in SQLite; bytes remain in `attachmentsDir`. */
  attachments?: AttachmentStore;
  /** Evidence metadata is in SQLite; bodies remain in `evidenceDir`. */
  evidence?: EvidenceStore;
  close(): void;
}

/** `PRAGMA user_version` of a current app.sqlite; 0 means pre-2.0 or brand new. */
export const APP_DB_SCHEMA_VERSION = 2;

/**
 * All stores share this handle, including in `:memory:` mode. Each store applies
 * its own idempotent schema.
 */
export function openAppDatabase(
  dbPath: string,
  attachmentsDir?: string,
  upgradeBackup?: UpgradeBackupOptions,
  evidenceDir?: string,
): AppDatabase {
  // better-sqlite3 does not create the parent directory.
  const isMemory = dbPath === ":memory:" || dbPath.startsWith("file::memory:");
  if (!isMemory) ensurePrivateDirectory(path.dirname(dbPath));
  const db = new Database(dbPath);
  try {
    if (!isMemory) ensurePrivateFile(dbPath);
    const storedVersion = db.pragma("user_version", { simple: true }) as number;
    if (storedVersion > APP_DB_SCHEMA_VERSION) {
      throw new Error(
        `This data was last used by a newer version of Pizza Bot, and opening it here could damage it. ` +
          `Update Pizza Bot, or restore a backup made before the upgrade. ` +
          `(${dbPath} has schema version ${storedVersion}; this version supports up to ${APP_DB_SCHEMA_VERSION}.)`,
      );
    }
    if (upgradeBackup && storedVersion < APP_DB_SCHEMA_VERSION && hasTable(db, "threads")) {
      const backup = backupBeforeUpgrade(db, storedVersion, upgradeBackup);
      console.log(`[storage] backed up data before upgrading: ${backup}`);
    }
    // Configure WAL once on the shared handle; it cannot change inside a transaction.
    db.pragma("journal_mode = WAL");
    // One transaction, so a first start interrupted after ThreadStore creates
    // `threads` cannot leave a fresh file that later reads as pre-2.0.
    const stores = db.transaction(() => {
      const isPre2 = db.pragma("user_version", { simple: true }) === 0 && hasTable(db, "threads");
      const created = {
        folders: new FolderStore(db),
        todos: new TodoStore(db),
        triggers: new TriggerStore(db),
        threadStore: new ThreadStore(db),
        search: new SearchStore(db),
        settings: new SettingsStore(db),
        providerConfigs: new ProviderConfigStore(db),
        threadActivity: new ThreadActivityStore(db),
        approvalVerdicts: new ApprovalVerdictStore(db),
        pushSubscriptions: new PushSubscriptionStore(db),
        capabilityPreferences: new CapabilityPreferencesStore(db),
        localFolders: new LocalFolderStore(db),
        ...(attachmentsDir ? { attachments: new AttachmentStore(db, attachmentsDir) } : {}),
        ...(evidenceDir ? { evidence: new EvidenceStore(db, evidenceDir) } : {}),
      };
      migrateAppDatabase(db, isPre2);
      return created;
    }).immediate();
    return {
      db,
      ...stores,
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** Runs after the stores have created their tables, inside their transaction. */
function migrateAppDatabase(db: Database.Database, isPre2: boolean): void {
  const version = db.pragma("user_version", { simple: true }) as number;
  // Memories default on from 2.0. A 1.x install keeps its effective setting: only a
  // saved boolean survives, since 1.x read anything else as its default of off.
  if (version < 1 && isPre2 && typeof savedSetting(db, "enableMemories") !== "boolean") {
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('enableMemories', 'false', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(new Date().toISOString());
  }
  if (version < 2) migrateSelectedModels(db);
  if (version < APP_DB_SCHEMA_VERSION) db.pragma(`user_version = ${APP_DB_SCHEMA_VERSION}`);
}

/**
 * Turns per-provider "selected models" filters into favorites. The filter also
 * bounded automatic selection, so an install relying on that gets its current
 * model pinned rather than being moved to one the user had left out.
 */
function migrateSelectedModels(db: Database.Database): void {
  if (!hasTable(db, "provider_model_preferences")) return;
  const rows = db
    .prepare<[], { provider_id: string; preferences: string }>(
      "SELECT provider_id, preferences FROM provider_model_preferences ORDER BY provider_id",
    )
    .all();
  let filtered = false;
  const favorites = new Set<string>();
  for (const { provider_id, preferences } of rows) {
    const { mode, selected } = (parseJson(preferences) ?? {}) as { mode?: unknown; selected?: unknown };
    if (mode !== "selected" || !Array.isArray(selected)) continue;
    filtered = true;
    for (const id of selected) if (typeof id === "string") favorites.add(`${provider_id}:${id}`);
  }
  const now = new Date().toISOString();
  if (favorites.size > 0) {
    db.prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('favoriteModels', ?, ?) ON CONFLICT(key) DO NOTHING",
    ).run(JSON.stringify([...favorites]), now);
  }
  if (filtered) {
    db.prepare(
      `INSERT INTO app_defaults (key, value, updated_at)
       SELECT 'default_model', value, ? FROM app_defaults WHERE key = 'automatic_model'
       ON CONFLICT(key) DO NOTHING`,
    ).run(now);
  }
  db.exec("DROP TABLE provider_model_preferences");
}

function savedSetting(db: Database.Database, key: string): unknown {
  const row = db.prepare<[string], { value: string }>("SELECT value FROM app_settings WHERE key = ?").get(key);
  return row ? parseJson(row.value) : undefined;
}

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}
