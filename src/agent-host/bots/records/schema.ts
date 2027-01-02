// The tables of the Bots' database, which `kettu-core` (native/core) is given as it opens the file.

/** What brings a database from each version to the next, from none to this one. */
export const BOT_RECORDS_SCHEMA: readonly string[] = [
  `CREATE TABLE lists (
    seq INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    owner TEXT NOT NULL,
    id TEXT NOT NULL,
    at INTEGER NOT NULL,
    json TEXT NOT NULL,
    UNIQUE (kind, owner, id)
  );
  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    host_id TEXT,
    session_id TEXT,
    task_id TEXT NOT NULL,
    open INTEGER NOT NULL,
    archived INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    parent_id TEXT,
    source_session TEXT,
    thread_id TEXT,
    outside INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX requests_by_bot ON requests (bot_id, created_at, id);
  CREATE INDEX requests_by_time ON requests (created_at);
  CREATE INDEX requests_by_session ON requests (session_id) WHERE session_id IS NOT NULL;
  CREATE INDEX requests_by_task ON requests (task_id);
  CREATE INDEX requests_open ON requests (id) WHERE open = 1;
  CREATE INDEX requests_unarchived ON requests (bot_id) WHERE archived = 0;
  CREATE INDEX requests_by_thread ON requests (bot_id, thread_id)
    WHERE thread_id IS NOT NULL AND archived = 0;
  CREATE TABLE webhook_calls (
    webhook_id TEXT NOT NULL,
    id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY (webhook_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX webhook_calls_by_time ON webhook_calls (webhook_id, at, id);
  CREATE INDEX webhook_calls_by_bot ON webhook_calls (bot_id);
`,
]
