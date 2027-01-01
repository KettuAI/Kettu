package store

// upgrade1 is run on version 1, which kept no split of the cache writes and no turns. Claude Code's
// rows are dropped, since its reader is the one that fills the hour's cache writes, and Kettu's
// buckets are summed again so their turns match.
const upgrade1 = `
	ALTER TABLE usage ADD COLUMN cache_write_1h INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE usage ADD COLUMN turn INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE buckets ADD COLUMN cache_write_1h INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE buckets ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;
	DELETE FROM usage WHERE source = 'log' AND agent_id = 'claude-code';
	DELETE FROM buckets WHERE source = 'log' AND agent_id = 'claude-code';
	DELETE FROM cursors WHERE agent_id = 'claude-code';
	UPDATE usage SET turn = 1 WHERE key IN (
	  SELECT MIN(key) FROM usage WHERE source = 'kettu'
	  GROUP BY substr(key, 1, length(key) - length(model))
	);
`

// upgrade2 is run on version 2, which took the input of these harnesses' rows as it was reported,
// cache included, while every other row and the page count the cache apart from it.
const upgrade2 = `
	UPDATE usage SET input = input - cache_read - cache_write
	WHERE source = 'kettu'
	  AND substr(agent_id, 1, instr(agent_id || '~', '~') - 1)
	    IN ('pi', 'deepseek', 'cline', 'gemini', 'mistral-vibe', 'qoder', 'qoder-cn')
	  AND cache_read + cache_write > 0 AND input >= cache_read + cache_write;
`

// kettuBuckets3 sums Kettu's buckets again from its rows, as they were before version 4.
const kettuBuckets3 = `
	DELETE FROM buckets WHERE source = 'kettu';
	INSERT INTO buckets (quarter, source, agent_id, model, project, rows, input, output, reasoning,
	  cache_read, cache_write, cache_write_1h, turns)
	SELECT CAST(at / 900000 AS INTEGER), source, agent_id, model, COALESCE(project, ''),
	  COUNT(*), SUM(input), SUM(output), COALESCE(SUM(reasoning), 0), SUM(cache_read),
	  SUM(cache_write), SUM(cache_write_1h), SUM(turn)
	FROM usage WHERE source = 'kettu'
	GROUP BY CAST(at / 900000 AS INTEGER), source, agent_id, model, COALESCE(project, '');
`

// upgrade3 is run on version 3, which stored no cost its log reported: every row and bucket goes on
// being priced from the model price list.
const upgrade3 = `
	ALTER TABLE usage ADD COLUMN cost REAL;
	CREATE TABLE buckets_v4 (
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
	  PRIMARY KEY (quarter, source, agent_id, model, project, reported)
	) STRICT, WITHOUT ROWID;
	INSERT INTO buckets_v4 (quarter, source, agent_id, model, project, reported, rows, input, output,
	  reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
	SELECT quarter, source, agent_id, model, project, 0, rows, input, output,
	  reasoning, cache_read, cache_write, cache_write_1h, turns, 0
	FROM buckets;
	DROP TABLE buckets;
	ALTER TABLE buckets_v4 RENAME TO buckets;
`

// upgrade7 is run on version 7, which for a while kept a gateway's requests and columns of theirs.
// They are dropped, and the buckets are summed again with the rows that were hidden behind them.
const upgrade7 = `
	DROP TABLE IF EXISTS gateway_requests;
	DELETE FROM cursors WHERE agent_id = 'gateway' OR id LIKE 'gateway:%';
	CREATE TABLE usage_v8 (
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
	  cost        REAL
	) STRICT, WITHOUT ROWID;
	INSERT INTO usage_v8 (key, source, agent_id, session_id, project, model, at, input, output,
	  reasoning, cache_read, cache_write, cache_write_1h, turn, cost)
	SELECT key, source, agent_id, session_id, project, model, at, input, output,
	  reasoning, cache_read, cache_write, cache_write_1h, turn, cost
	FROM usage
	WHERE source IN ('kettu', 'log');
	DROP TABLE usage;
	ALTER TABLE usage_v8 RENAME TO usage;
	CREATE INDEX usage_by_agent ON usage (source, agent_id);
	CREATE TABLE buckets_v8 (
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
	  PRIMARY KEY (quarter, source, agent_id, model, project, reported)
	) STRICT, WITHOUT ROWID;
	INSERT INTO buckets_v8 (quarter, source, agent_id, model, project, reported, rows, input,
	  output, reasoning, cache_read, cache_write, cache_write_1h, turns, cost)
	SELECT
	  CASE WHEN at >= 0 THEN CAST(at / 900000 AS INTEGER)
	       ELSE CAST((at - 899999) / 900000 AS INTEGER) END,
	  source,
	  agent_id,
	  model,
	  COALESCE(project, ''),
	  CASE WHEN cost IS NULL THEN 0 ELSE 1 END,
	  COUNT(*),
	  SUM(input),
	  SUM(output),
	  COALESCE(SUM(reasoning), 0),
	  SUM(cache_read),
	  SUM(cache_write),
	  SUM(cache_write_1h),
	  SUM(turn),
	  COALESCE(SUM(cost), 0)
	FROM usage
	GROUP BY
	  CASE WHEN at >= 0 THEN CAST(at / 900000 AS INTEGER)
	       ELSE CAST((at - 899999) / 900000 AS INTEGER) END,
	  source,
	  agent_id,
	  model,
	  COALESCE(project, ''),
	  CASE WHEN cost IS NULL THEN 0 ELSE 1 END;
	DROP TABLE buckets;
	ALTER TABLE buckets_v8 RENAME TO buckets;

`
