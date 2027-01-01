package store

// SchemaVersion is what this program reads and writes; a file of a later one is left alone.
const SchemaVersion = 11

// claudeKeys are Claude Code's rows, whose sessions are looked up one by one; `claudf` is the next
// key after them.
const claudeKeys = "source = 'log' AND key >= 'claude' AND key < 'claudf'"

// schema is a new database, without what gapSchema adds.
const schema = `
	CREATE TABLE usage (
	  key         TEXT PRIMARY KEY,
	  source      TEXT NOT NULL,
	  agent_id    TEXT NOT NULL,
	  session_id  TEXT,
	  project     TEXT,
	  model       TEXT NOT NULL,
	  at          INTEGER NOT NULL,
	  input       INTEGER NOT NULL,
	  output      INTEGER NOT NULL,
	  reasoning   INTEGER,
	  cache_read  INTEGER NOT NULL,
	  cache_write INTEGER NOT NULL,
	  cache_write_1h INTEGER NOT NULL,
	  turn        INTEGER NOT NULL,
	  cost        REAL,
	  model_turn  INTEGER NOT NULL DEFAULT 0,
	  usage_unknown INTEGER NOT NULL DEFAULT 0
	) STRICT, WITHOUT ROWID;
	CREATE INDEX usage_by_agent ON usage (source, agent_id);
	CREATE TABLE buckets (
	  quarter     INTEGER NOT NULL,
	  source      TEXT NOT NULL,
	  agent_id    TEXT NOT NULL,
	  model       TEXT NOT NULL,
	  project     TEXT NOT NULL,
	  reported    INTEGER NOT NULL DEFAULT 0,
	  rows        INTEGER NOT NULL,
	  input       INTEGER NOT NULL,
	  output      INTEGER NOT NULL,
	  reasoning   INTEGER NOT NULL,
	  cache_read  INTEGER NOT NULL,
	  cache_write INTEGER NOT NULL,
	  cache_write_1h INTEGER NOT NULL,
	  turns       INTEGER NOT NULL,
	  cost        REAL NOT NULL DEFAULT 0,
	  model_turns INTEGER NOT NULL DEFAULT 0,
	  unknown_requests INTEGER NOT NULL DEFAULT 0,
	  PRIMARY KEY (quarter, source, agent_id, model, project, reported)
	) STRICT, WITHOUT ROWID;
	CREATE TABLE cursors (
	  id        TEXT PRIMARY KEY,
	  agent_id  TEXT NOT NULL,
	  size      INTEGER NOT NULL,
	  mtime_ns  INTEGER NOT NULL,
	  offset    INTEGER NOT NULL,
	  tail      INTEGER,
	  state     TEXT,
	  seen_at   INTEGER NOT NULL
	) STRICT;
	CREATE INDEX cursors_by_agent ON cursors (agent_id);
`

// gapSchema is what version 9 added, to find what Claude Code's messages leave out of a session.
const gapSchema = `
	CREATE INDEX IF NOT EXISTS usage_claude_session ON usage (session_id) WHERE source = 'log' AND key >= 'claude' AND key < 'claudf';
	CREATE INDEX IF NOT EXISTS usage_kettu_session ON usage (session_id) WHERE source = 'kettu';
	-- The running totals in a session's log.
	CREATE TABLE IF NOT EXISTS totals (
	  session_id TEXT NOT NULL,
	  seq        INTEGER NOT NULL,
	  agent_id   TEXT NOT NULL,
	  project    TEXT,
	  at         INTEGER NOT NULL,
	  until      INTEGER,
	  start      INTEGER,
	  base       INTEGER NOT NULL,
	  models     TEXT NOT NULL,
	  PRIMARY KEY (session_id, seq)
	) STRICT, WITHOUT ROWID;
	-- Sessions with messages stored under another one, which a fork copied them to.
	CREATE TABLE IF NOT EXISTS kin (
	  session_id TEXT NOT NULL,
	  other      TEXT NOT NULL,
	  PRIMARY KEY (session_id, other)
	) STRICT, WITHOUT ROWID;
	-- Sessions whose usage changed since their gaps were last worked out.
	CREATE TABLE IF NOT EXISTS unsettled (
	  session_id TEXT PRIMARY KEY,
	  agent_id   TEXT NOT NULL
	) STRICT, WITHOUT ROWID;
`
