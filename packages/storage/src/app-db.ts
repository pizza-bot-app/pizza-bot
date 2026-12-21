/** Owns the shared app.sqlite handle used by all app-level stores. */
import path from "node:path";
import Database from "better-sqlite3";
import { TriggerStore } from "./triggers.js";
import { ThreadStore } from "./threads.js";
import { SearchStore } from "./search.js";
import { SettingsStore } from "./settings.js";
import { ProviderConfigStore } from "./provider-configs.js";
import { AttachmentStore } from "./attachments.js";
import { ThreadActivityStore } from "./thread-activity.js";
import { PushSubscriptionStore } from "./push-subscriptions.js";
import { CapabilityPreferencesStore } from "./capability-preferences.js";
import { LocalFolderStore } from "./local-folders.js";
import { ensurePrivateDirectory, ensurePrivateFile } from "./private-files.js";
import { FolderStore } from "./folders.js";
import { TodoStore } from "./todos.js";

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
  capabilityPreferences: CapabilityPreferencesStore;
  localFolders: LocalFolderStore;
  /** Attachment metadata is in SQLite; bytes remain in `attachmentsDir`. */
  attachments?: AttachmentStore;
  close(): void;
}

/** `PRAGMA user_version` of a current app.sqlite; 0 means pre-2.0 or brand new. */
export const APP_DB_SCHEMA_VERSION = 1;

/**
 * All stores share this handle, including in `:memory:` mode. Each store applies
 * its own idempotent schema.
 */
export function openAppDatabase(dbPath: string, attachmentsDir?: string): AppDatabase {
  // better-sqlite3 does not create the parent directory.
  const isMemory = dbPath === ":memory:" || dbPath.startsWith("file::memory:");
  if (!isMemory) ensurePrivateDirectory(path.dirname(dbPath));
  const db = new Database(dbPath);
  if (!isMemory) ensurePrivateFile(dbPath);
  // Configure WAL once on the shared handle.
  db.pragma("journal_mode = WAL");
  // Read before the stores run, since ThreadStore creates `threads` on a fresh file.
  const isPre2 = db.pragma("user_version", { simple: true }) === 0 && hasTable(db, "threads");
  const stores = {
    folders: new FolderStore(db),
    todos: new TodoStore(db),
    triggers: new TriggerStore(db),
    threadStore: new ThreadStore(db),
    search: new SearchStore(db),
    settings: new SettingsStore(db),
    providerConfigs: new ProviderConfigStore(db),
    threadActivity: new ThreadActivityStore(db),
    pushSubscriptions: new PushSubscriptionStore(db),
    capabilityPreferences: new CapabilityPreferencesStore(db),
    localFolders: new LocalFolderStore(db),
    ...(attachmentsDir ? { attachments: new AttachmentStore(db, attachmentsDir) } : {}),
  };
  migrateAppDatabase(db, isPre2);
  return {
    db,
    ...stores,
    close() {
      db.close();
    },
  };
}

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** Runs after the stores have created their tables. */
function migrateAppDatabase(db: Database.Database, isPre2: boolean): void {
  if (db.pragma("user_version", { simple: true }) !== 0) return;
  db.transaction(() => {
    // Memories default on from 2.0; an existing install keeps them off unless it chose otherwise.
    if (isPre2) {
      db.prepare(
        "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('enableMemories', 'false', ?)",
      ).run(new Date().toISOString());
    }
    db.pragma(`user_version = ${APP_DB_SCHEMA_VERSION}`);
  })();
}
