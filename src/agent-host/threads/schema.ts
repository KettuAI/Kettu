// The thread database's tables, and what brings a file of an earlier version up to them. `kettu-core`
// (native/core) is given them as it opens the file.

import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import {
  ARTIFACT_COMMENT_BATCHES_MIGRATION,
  ARTIFACT_COMMENT_SENT_BATCH_MIGRATION,
} from './artifact-comment-batches-db'
import { STORAGE_V2_MIGRATION } from './entry-codec'
import { RUNTIME_TABLES } from './runtime-db'

/** `Schema` in native/core/internal/threads/db.go is the same. */
export const SCHEMA_VERSION = 20

// `turn` is the position of the entry that opened the entry's turn, so a page that starts at a
// turn is one range of the primary key.
const THREADS = `
  CREATE TABLE threads (
    session_id     TEXT PRIMARY KEY,
    agent_id       TEXT NOT NULL,
    acp_session_id TEXT NOT NULL,
    session_json   TEXT NOT NULL,
    next_pos       INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE entries (
    session_id TEXT NOT NULL REFERENCES threads (session_id) ON DELETE CASCADE,
    pos        INTEGER NOT NULL,
    turn       INTEGER NOT NULL,
    entry_id   TEXT NOT NULL,
    kind       TEXT NOT NULL,
    json       TEXT NOT NULL,
    PRIMARY KEY (session_id, pos)
  ) STRICT, WITHOUT ROWID;
  CREATE UNIQUE INDEX entries_by_id ON entries (session_id, entry_id);
  CREATE INDEX entries_by_kind ON entries (session_id, kind, pos);
  CREATE TABLE blobs (
    session_id TEXT NOT NULL REFERENCES threads (session_id) ON DELETE CASCADE,
    hash       TEXT NOT NULL,
    mime       TEXT NOT NULL,
    data       BLOB NOT NULL,
    PRIMARY KEY (session_id, hash)
  ) STRICT, WITHOUT ROWID;
`

// Artifacts do not reference threads, so deleting a session keeps its artifacts. `project` is the
// project's folder or the session's scratch folder; `hash` named the version's one content file
// until version 5 of the schema gave versions several.
const ARTIFACTS = `
  CREATE TABLE artifacts (
    id         TEXT PRIMARY KEY,
    project    TEXT NOT NULL,
    title      TEXT NOT NULL,
    head       INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  ) STRICT;
  CREATE INDEX artifacts_by_project ON artifacts (project, updated_at);
  CREATE TABLE artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    n           INTEGER NOT NULL,
    hash        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    pages       INTEGER NOT NULL,
    author      TEXT,
    note        TEXT,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, n)
  ) STRICT, WITHOUT ROWID;
`

// Runs do not reference threads, so a run keeps its record when its session is deleted.
const ROUTINE_RUNS = `
  CREATE TABLE routine_runs (
    routine_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    run_id     TEXT NOT NULL,
    session_id TEXT,
    status     TEXT NOT NULL,
    json       TEXT NOT NULL,
    PRIMARY KEY (routine_id, seq)
  ) STRICT, WITHOUT ROWID;
  CREATE UNIQUE INDEX routine_runs_by_id ON routine_runs (run_id);
`

// The message outline's titles, by the position of their user message.
const OUTLINE_TITLES = `
  CREATE TABLE outline_titles (
    session_id TEXT NOT NULL REFERENCES threads (session_id) ON DELETE CASCADE,
    pos        INTEGER NOT NULL,
    title      TEXT NOT NULL,
    PRIMARY KEY (session_id, pos)
  ) STRICT, WITHOUT ROWID;
`

// Each version's files by their paths, `hash` naming the content file of each. A version before
// this had one file, which is its `index.html` now.
const ARTIFACT_FILES = `
  CREATE TABLE artifact_files (
    artifact_id TEXT NOT NULL,
    n           INTEGER NOT NULL,
    path        TEXT NOT NULL,
    hash        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, n, path),
    FOREIGN KEY (artifact_id, n) REFERENCES artifact_versions (artifact_id, n) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX artifact_files_by_hash ON artifact_files (hash);
  INSERT INTO artifact_files (artifact_id, n, path, hash, size)
    SELECT artifact_id, n, '${ARTIFACT_ENTRY}', hash, size FROM artifact_versions;
  ALTER TABLE artifact_versions DROP COLUMN hash;
`

// Comment threads on an artifact, kept with it and apart from its versions; deleting the artifact
// for good removes them. `anchor` is the thread's anchor as JSON, `person` and `session_id` each
// comment's author.
const ARTIFACT_COMMENTS = `
  CREATE TABLE artifact_threads (
    artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    id          TEXT NOT NULL,
    anchor      TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    resolved_at INTEGER,
    sent_at     INTEGER,
    sent_to     TEXT,
    PRIMARY KEY (artifact_id, id)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE artifact_comments (
    artifact_id TEXT NOT NULL,
    thread_id   TEXT NOT NULL,
    n           INTEGER NOT NULL,
    person      TEXT NOT NULL,
    session_id  TEXT,
    body        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, thread_id, n),
    FOREIGN KEY (artifact_id, thread_id)
      REFERENCES artifact_threads (artifact_id, id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
`

// The type and content format of each version of an artifact made from a type; a version without
// a row is a plain artifact's.
const ARTIFACT_TYPES = `
  CREATE TABLE artifact_types (
    artifact_id TEXT NOT NULL,
    n           INTEGER NOT NULL,
    type        TEXT NOT NULL,
    format      INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, n),
    FOREIGN KEY (artifact_id, n) REFERENCES artifact_versions (artifact_id, n) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
`

// Workflow tasks, each with its rounds, lanes and arrows in one JSON record that only the agent host
// writes. They do not reference threads, so a task keeps its record when a step's session goes.
const WORKFLOW_TASKS = `
  CREATE TABLE workflow_tasks (
    task_id      TEXT PRIMARY KEY,
    project_path TEXT NOT NULL,
    status       TEXT NOT NULL,
    updated_at   INTEGER NOT NULL,
    json         TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
`

// Who sent each message Kettu marked as not the user's, in the order they were added, so a thread
// rebuilt from the agent's own history gets them back. They do not reference threads, so writing a
// thread whole keeps them. The messages stored before the table came are its first rows, read
// through the kind index so a large database reads only its user messages, not every entry.
const ORIGINS = `
  CREATE TABLE origins (
    session_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    text       TEXT NOT NULL,
    json       TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  ) STRICT, WITHOUT ROWID;
  INSERT INTO origins (session_id, seq, text, json)
    SELECT e.session_id, e.pos,
      COALESCE((SELECT group_concat(json_extract(part.value, '$.text'), char(10))
        FROM json_each(e.json, '$.content') AS part
        WHERE json_extract(part.value, '$.type') = 'text'), ''),
      json_remove(e.json, '$.kind', '$.id', '$.content', '$.at', '$.steered')
    FROM threads t CROSS JOIN entries e INDEXED BY entries_by_kind
      ON e.session_id = t.session_id AND e.kind = 'user'
    WHERE json_extract(e.json, '$.from') IS NOT NULL
      OR json_extract(e.json, '$.device') IS NOT NULL
      OR json_extract(e.json, '$.approval') IS NOT NULL
      OR json_extract(e.json, '$.kettu') IS NOT NULL;
`

// The entries an edit from a message took out of a thread, at the positions they had, until the
// next send drops them or Put back returns them.
const SET_ASIDE = `
  CREATE TABLE set_aside (
    session_id TEXT NOT NULL REFERENCES threads (session_id) ON DELETE CASCADE,
    pos        INTEGER NOT NULL,
    entry_id   TEXT NOT NULL,
    json       TEXT NOT NULL,
    PRIMARY KEY (session_id, pos)
  ) STRICT, WITHOUT ROWID;
`

// The newest version of each artifact its owner had open in a viewer, kept with the artifact and
// outside its versions; null until they open it. The artifacts made before it count as seen, so an
// upgrade marks nothing as changed.
const ARTIFACT_SEEN = `
  ALTER TABLE artifacts ADD COLUMN seen INTEGER;
  UPDATE artifacts SET seen = head;
`

/**
 * How much of the input of the token counts at `at` in `json` is the cache's, read as the ACP
 * mapper's `cachedInInput` reads a report: from what makes the total add up.
 */
function cachedInStored(json: string, at: string): string {
  const count = (key: string) => `COALESCE(json_extract(${json}, '${at}.${key}'), 0)`
  const [input, output, thought] = [count('input'), count('output'), count('thought')]
  const [read, write] = [count('cacheRead'), count('cacheWrite')]
  const fits = (apart: string) =>
    `json_extract(${json}, '${at}.total') IN (${input} + ${output} + ${apart}, ${input} + ${output} + ${apart} + ${thought})`
  return `(CASE
    WHEN ${read} + ${write} = 0 OR ${fits(`${read} + ${write}`)} THEN 0
    WHEN ${read} + ${write} <= ${input} AND ${fits('0')} THEN ${read} + ${write}
    WHEN ${read} <= ${input} AND ${fits(write)} THEN ${read}
    WHEN ${write} <= ${input} AND ${fits(read)} THEN ${write}
    ELSE 0 END)`
}

/** Takes the cache out of the input of the token counts at `at` in `table`'s `json` column. */
function cacheApart(table: string, json: string, at: string): string {
  const held = cachedInStored(json, at)
  return `
  UPDATE ${table} SET ${json} = json_set(${json}, '${at}.input', json_extract(${json}, '${at}.input') - ${held})
  WHERE json_type(${json}, '${at}') = 'object' AND ${held} > 0;`
}

// Token counts keep the cache apart from their input. Pi's, DeepSeek Harness's and Cline's, and
// some ACP agents', held it in their input too, which counted it twice.
const TOKENS_APART =
  cacheApart('threads', 'session_json', '$.usage.tokens') +
  cacheApart('routine_runs', 'json', '$.usage')

// The Kettu account owning each artifact, or NULL for purely local unowned artifacts. Existing
// rows start NULL so unowned local artifacts are never claimed by whichever account signs in next;
// reliable legacy Kettu publish ownership is backfilled from published-artifacts.json at startup.
const ARTIFACT_OWNER = `
  ALTER TABLE artifacts ADD COLUMN owner_account_id TEXT;
  CREATE INDEX artifacts_by_owner ON artifacts (owner_account_id);
`

// Per-message sent tracking on artifact comments so unsent user drafts can be identified and
// deleted individually without disturbing sent history or agent replies. Existing rows are
// backfilled from thread-level sent metadata and prior agent replies.
const ARTIFACT_COMMENT_SENT = `
  ALTER TABLE artifact_comments ADD COLUMN sent_at INTEGER;
  ALTER TABLE artifact_comments ADD COLUMN sent_to TEXT;
  UPDATE artifact_comments
  SET
    sent_at = (
      SELECT t.sent_at
      FROM artifact_threads t
      WHERE t.artifact_id = artifact_comments.artifact_id
        AND t.id = artifact_comments.thread_id
    ),
    sent_to = (
      SELECT t.sent_to
      FROM artifact_threads t
      WHERE t.artifact_id = artifact_comments.artifact_id
        AND t.id = artifact_comments.thread_id
    )
  WHERE session_id IS NULL
    AND EXISTS (
      SELECT 1 FROM artifact_threads t
      WHERE t.artifact_id = artifact_comments.artifact_id
        AND t.id = artifact_comments.thread_id
        AND t.sent_at IS NOT NULL
    );
  UPDATE artifact_comments
  SET
    sent_at = (
      SELECT a.created_at
      FROM artifact_comments a
      WHERE a.artifact_id = artifact_comments.artifact_id
        AND a.thread_id = artifact_comments.thread_id
        AND a.session_id IS NOT NULL
        AND a.n > artifact_comments.n
      ORDER BY a.n ASC
      LIMIT 1
    ),
    sent_to = (
      SELECT a.session_id
      FROM artifact_comments a
      WHERE a.artifact_id = artifact_comments.artifact_id
        AND a.thread_id = artifact_comments.thread_id
        AND a.session_id IS NOT NULL
        AND a.n > artifact_comments.n
      ORDER BY a.n ASC
      LIMIT 1
    )
  WHERE session_id IS NULL
    AND sent_at IS NULL
    AND EXISTS (
      SELECT 1 FROM artifact_comments a
      WHERE a.artifact_id = artifact_comments.artifact_id
        AND a.thread_id = artifact_comments.thread_id
        AND a.session_id IS NOT NULL
        AND a.n > artifact_comments.n
    );
`

// Resumable background maintenance state, such as incremental diff compaction cursor and status.
const MAINTENANCE_STATE = `
  CREATE TABLE maintenance_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
`

/**
 * What brings a database of the version before each key up to it; a new one runs them all. No
 * session opens until they are done: new data about entries goes beside them (entry-table.ts).
 */
const MIGRATIONS: Record<number, string> = {
  2: ARTIFACTS,
  3: ROUTINE_RUNS,
  4: OUTLINE_TITLES,
  5: ARTIFACT_FILES,
  6: ARTIFACT_COMMENTS,
  7: RUNTIME_TABLES,
  8: ARTIFACT_TYPES,
  9: WORKFLOW_TASKS,
  10: ORIGINS,
  11: SET_ASIDE,
  12: ARTIFACT_SEEN,
  13: TOKENS_APART,
  14: ARTIFACT_OWNER,
  15: ARTIFACT_COMMENT_SENT,
  16: `
CREATE TABLE autofix_watches (
  pr_url TEXT PRIMARY KEY,
  project_path TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  head_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  phase TEXT NOT NULL,
  last_head_sha TEXT,
  last_review_id TEXT,
  last_trigger_digest TEXT,
  pushed_sha TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  halt_reason TEXT,
  summary TEXT,
  session_id TEXT,
  worktree_isolated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_autofix_project ON autofix_watches(project_path);
CREATE INDEX idx_autofix_phase ON autofix_watches(phase);`,
  17: MAINTENANCE_STATE,
  18: ARTIFACT_COMMENT_BATCHES_MIGRATION,
  19: ARTIFACT_COMMENT_SENT_BATCH_MIGRATION,
  20: STORAGE_V2_MIGRATION,
}

/** What brings a database from each version to the next, from none to this one. */
export function schemaSteps(): string[] {
  return Array.from({ length: SCHEMA_VERSION }, (_, i) => (i === 0 ? THREADS : MIGRATIONS[i + 1]!))
}

/** The tables of a database at schema `version`, as a new one made then had them. */
export function schemaAt(version: number): string {
  return schemaSteps().slice(0, version).join('')
}
