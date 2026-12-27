/** Web Push subscriptions, each with its own device's alert preferences, and the server's VAPID key pair. */
import Database from "better-sqlite3";

export interface PushPreferences {
  notifyOnUnread: boolean;
  notifyOnActionRequired: boolean;
}

export interface PushSubscriptionRecord extends PushPreferences {
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The https origin the device subscribed from; the default VAPID subject. */
  origin: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertPushSubscription extends Partial<PushPreferences> {
  endpoint: string;
  p256dh: string;
  auth: string;
  origin: string;
}

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

interface PushSubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
  origin: string;
  notify_unread: number;
  notify_action: number;
  created_at: string;
  updated_at: string;
}

export class PushSubscriptionStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint      TEXT PRIMARY KEY,
        p256dh        TEXT NOT NULL,
        auth          TEXT NOT NULL,
        origin        TEXT NOT NULL,
        notify_unread INTEGER NOT NULL CHECK (notify_unread IN (0, 1)),
        notify_action INTEGER NOT NULL CHECK (notify_action IN (0, 1)),
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_vapid_keys (
        id          INTEGER PRIMARY KEY CHECK (id = 1),
        public_key  TEXT NOT NULL,
        private_key TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
    `);
  }

  /** A re-subscription keeps the device's preferences unless the caller names new ones. */
  upsert(input: UpsertPushSubscription): PushSubscriptionRecord {
    const now = new Date().toISOString();
    const existing = this.get(input.endpoint);
    this.db
      .prepare(
        `INSERT INTO push_subscriptions
           (endpoint, p256dh, auth, origin, notify_unread, notify_action, created_at, updated_at)
         VALUES
           (@endpoint, @p256dh, @auth, @origin, @notify_unread, @notify_action, @now, @now)
         ON CONFLICT(endpoint) DO UPDATE SET
           p256dh = @p256dh, auth = @auth, origin = @origin,
           notify_unread = @notify_unread, notify_action = @notify_action,
           updated_at = @now`,
      )
      .run({
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        origin: input.origin,
        notify_unread: flag(input.notifyOnUnread ?? existing?.notifyOnUnread ?? true),
        notify_action: flag(
          input.notifyOnActionRequired ?? existing?.notifyOnActionRequired ?? true,
        ),
        now,
      });
    return this.get(input.endpoint)!;
  }

  updatePreferences(
    endpoint: string,
    patch: Partial<PushPreferences>,
  ): PushSubscriptionRecord | undefined {
    const existing = this.get(endpoint);
    if (!existing) return undefined;
    this.db
      .prepare(
        `UPDATE push_subscriptions
         SET notify_unread = @notify_unread, notify_action = @notify_action, updated_at = @now
         WHERE endpoint = @endpoint`,
      )
      .run({
        endpoint,
        notify_unread: flag(patch.notifyOnUnread ?? existing.notifyOnUnread),
        notify_action: flag(patch.notifyOnActionRequired ?? existing.notifyOnActionRequired),
        now: new Date().toISOString(),
      });
    return this.get(endpoint);
  }

  get(endpoint: string): PushSubscriptionRecord | undefined {
    const row = this.db
      .prepare<[string], PushSubscriptionRow>(
        "SELECT * FROM push_subscriptions WHERE endpoint = ?",
      )
      .get(endpoint);
    return row ? toRecord(row) : undefined;
  }

  list(): PushSubscriptionRecord[] {
    return this.db
      .prepare<[], PushSubscriptionRow>(
        "SELECT * FROM push_subscriptions ORDER BY created_at ASC",
      )
      .all()
      .map(toRecord);
  }

  delete(endpoint: string): boolean {
    return (
      this.db
        .prepare<[string]>("DELETE FROM push_subscriptions WHERE endpoint = ?")
        .run(endpoint).changes > 0
    );
  }

  /** Generates the pair on first use; rotating it would orphan every subscription. */
  vapidKeys(generate: () => VapidKeyPair): VapidKeyPair {
    const read = () =>
      this.db
        .prepare<[], { public_key: string; private_key: string }>(
          "SELECT public_key, private_key FROM push_vapid_keys WHERE id = 1",
        )
        .get();
    const row = read();
    if (row) return { publicKey: row.public_key, privateKey: row.private_key };
    const keys = generate();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO push_vapid_keys (id, public_key, private_key, created_at)
         VALUES (1, ?, ?, ?)`,
      )
      .run(keys.publicKey, keys.privateKey, new Date().toISOString());
    const stored = read()!;
    return { publicKey: stored.public_key, privateKey: stored.private_key };
  }
}

function flag(value: boolean): number {
  return value ? 1 : 0;
}

function toRecord(row: PushSubscriptionRow): PushSubscriptionRecord {
  return {
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    origin: row.origin,
    notifyOnUnread: row.notify_unread === 1,
    notifyOnActionRequired: row.notify_action === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
