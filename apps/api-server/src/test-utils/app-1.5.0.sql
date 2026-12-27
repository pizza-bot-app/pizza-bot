-- app.sqlite as Pizza Bot v1.5.0 leaves it (PRAGMA user_version = 0), captured by running
-- origin/main's openAppDatabase and stores; schema rows are its sqlite_master in creation order.
CREATE TABLE folders (
        folder_id  TEXT PRIMARY KEY,
        name       TEXT NOT NULL COLLATE NOCASE UNIQUE,
        sort_order INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
CREATE INDEX idx_folders_sort
        ON folders (sort_order, name);
CREATE TABLE triggers (
        id             TEXT PRIMARY KEY,
        kind           TEXT NOT NULL,
        prompt         TEXT,
        enabled        INTEGER NOT NULL DEFAULT 1,
        cron           TEXT,
        timezone       TEXT,
        webhook_secret TEXT,
        created_at     TEXT NOT NULL,
        last_run_at    TEXT,
        last_thread_id TEXT
      , name TEXT);
CREATE TABLE trigger_occurrences (
        id              TEXT PRIMARY KEY,
        trigger_id      TEXT NOT NULL,
        scheduled_at    TEXT NOT NULL,
        reason          TEXT NOT NULL,
        status          TEXT NOT NULL,
        attempt         INTEGER NOT NULL DEFAULT 0,
        prompt_override TEXT,
        thread_id       TEXT,
        run_id          TEXT,
        run_status      TEXT,
        last_error      TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
CREATE INDEX idx_trigger_occurrences_trigger
        ON trigger_occurrences (trigger_id, scheduled_at);
CREATE INDEX idx_trigger_occurrences_recoverable
        ON trigger_occurrences (scheduled_at)
        WHERE status IN ('pending', 'running');
CREATE UNIQUE INDEX idx_trigger_occurrences_cron_schedule
        ON trigger_occurrences (trigger_id, scheduled_at)
        WHERE reason IN ('cron', 'cron-recovery');
CREATE UNIQUE INDEX idx_trigger_occurrences_run
        ON trigger_occurrences (run_id)
        WHERE run_id IS NOT NULL;
CREATE TABLE threads (
        thread_id            TEXT PRIMARY KEY,
        title                TEXT NOT NULL,
        folder_id            TEXT,
        parent_thread_id     TEXT,
        parent_checkpoint_id TEXT,
        source               TEXT NOT NULL DEFAULT 'user',
        pinned               INTEGER NOT NULL DEFAULT 0,
        unread               INTEGER NOT NULL DEFAULT 0,
        awaiting_action      INTEGER NOT NULL DEFAULT 0,
        model_id             TEXT,
        created_at           TEXT NOT NULL,
        last_activity_at     TEXT NOT NULL,
        last_message         TEXT,
        last_message_role    TEXT
      );
CREATE INDEX idx_threads_activity
        ON threads (pinned DESC, last_activity_at DESC);
CREATE INDEX idx_threads_source  ON threads (source);
CREATE INDEX idx_threads_folder ON threads (folder_id);
CREATE VIRTUAL TABLE messages_fts USING fts5(
        thread_id UNINDEXED,
        message_id UNINDEXED,
        role,
        text,
        tokenize = 'porter'
      );
CREATE TABLE app_settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE provider_configs (
        provider_id TEXT PRIMARY KEY,
        config      TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
CREATE TABLE app_defaults (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE provider_model_preferences (
        provider_id TEXT PRIMARY KEY,
        preferences TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
CREATE TABLE thread_activity_events (
        seq           INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id      TEXT NOT NULL UNIQUE,
        thread_id     TEXT NOT NULL,
        run_id        TEXT NOT NULL,
        outcome       TEXT NOT NULL,
        interrupt_ids TEXT NOT NULL,
        thread_title  TEXT NOT NULL,
        created_at    TEXT NOT NULL
      );
CREATE INDEX idx_thread_activity_events_thread
        ON thread_activity_events (thread_id, seq);
CREATE TABLE capability_preferences (
        kind       TEXT NOT NULL,
        source     TEXT NOT NULL,
        id         TEXT NOT NULL,
        enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (kind, source, id)
      );
CREATE TABLE local_folders (
        id         TEXT PRIMARY KEY,
        label      TEXT NOT NULL,
        path       TEXT NOT NULL UNIQUE,
        read_only  INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
CREATE TABLE attachments (
        id          TEXT PRIMARY KEY,
        thread_id   TEXT,
        filename    TEXT NOT NULL,
        media_type  TEXT NOT NULL,
        size_bytes  INTEGER NOT NULL,
        rel_path    TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
CREATE INDEX idx_attachments_thread ON attachments (thread_id);
INSERT INTO folders(folder_id,name,sort_order,created_at) VALUES('folder-1-5-work','Work',0,'2026-06-01T12:00:00.000Z');
INSERT INTO threads(thread_id,title,folder_id,parent_thread_id,parent_checkpoint_id,source,pinned,unread,awaiting_action,model_id,created_at,last_activity_at,last_message,last_message_role) VALUES('thread-1-5-chat','Plan the pizza party',NULL,NULL,NULL,'user',1,0,0,'bedrock:global.anthropic.claude-sonnet-4-5','2026-06-01T12:00:00.000Z','2026-06-01T12:00:00.000Z','Order two margheritas.','user');
INSERT INTO threads(thread_id,title,folder_id,parent_thread_id,parent_checkpoint_id,source,pinned,unread,awaiting_action,model_id,created_at,last_activity_at,last_message,last_message_role) VALUES('thread-1-5-foldered','Quarterly notes','folder-1-5-work',NULL,NULL,'user',0,0,0,NULL,'2026-06-01T12:00:00.000Z','2026-06-01T12:00:00.000Z',NULL,NULL);
INSERT INTO threads(thread_id,title,folder_id,parent_thread_id,parent_checkpoint_id,source,pinned,unread,awaiting_action,model_id,created_at,last_activity_at,last_message,last_message_role) VALUES('thread-1-5-trigger','Morning digest',NULL,NULL,NULL,'trigger',0,0,0,NULL,'2026-06-01T12:00:00.000Z','2026-06-01T12:00:00.000Z',NULL,NULL);
INSERT INTO triggers(id,kind,prompt,enabled,cron,timezone,webhook_secret,created_at,last_run_at,last_thread_id,name) VALUES('trigger-1-5-cron','cron','Summarize my inbox.',0,'0 9 * * 1','UTC',NULL,'2026-06-01T12:00:00.000Z','2026-06-01T12:00:00.000Z','thread-1-5-trigger','Morning digest');
INSERT INTO triggers(id,kind,prompt,enabled,cron,timezone,webhook_secret,created_at,last_run_at,last_thread_id,name) VALUES('trigger-1-5-webhook','webhook','A deploy finished.',1,NULL,NULL,'sha256$NQh3ToncXs1zcFBH+CmXJw==$Ny/syndCjEGrH5jqFW1EeSNmDfMhTAN13gY3iC2LD74=','2026-06-01T12:00:00.000Z',NULL,NULL,'Deploy hook');
INSERT INTO capability_preferences(kind,source,id,enabled,updated_at) VALUES('skill','user','meeting-notes',0,'2026-06-01T12:00:00.000Z');
INSERT INTO capability_preferences(kind,source,id,enabled,updated_at) VALUES('mcp','user','filesystem',0,'2026-06-01T12:00:00.000Z');
INSERT INTO app_settings("key",value,updated_at) VALUES('theme','"dark"','2026-06-01T12:00:00.000Z');
INSERT INTO app_settings("key",value,updated_at) VALUES('enableAutomations','false','2026-06-01T12:00:00.000Z');
INSERT INTO provider_model_preferences(provider_id,preferences,updated_at) VALUES('bedrock','{"mode":"selected","selected":["global.anthropic.claude-sonnet-4-5"]}','2026-06-01T12:00:00.000Z');
INSERT INTO app_defaults("key",value,updated_at) VALUES('automatic_model','"bedrock:global.anthropic.claude-sonnet-4-5"','2026-06-01T12:00:00.000Z');
