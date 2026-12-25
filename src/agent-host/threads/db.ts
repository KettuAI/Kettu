// The thread database: every session's entries in one SQLite file, read a page at a time.
// node:sqlite is synchronous, so this runs in the thread worker, never on the host's event loop.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, statfsSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { gunzipSync, gzipSync } from 'node:zlib'
import { AUTOFIX_PHASES, type AutoFixPhase, type AutoFixWatch } from '@shared/autofix'
import { RUNTIME_VERSION } from '@shared/artifact-capabilities'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { CANVAS_FILE } from '@shared/canvas-doc'
import {
  COMMENTS_PER_THREAD,
  THREADS_PER_ARTIFACT,
  type CommentAnchor,
  type CommentThread,
} from '@shared/artifact-comments'
import { type ArtifactState, NO_SESSION } from '@shared/artifacts'
import { type ArtifactTypeInfo, isArtifactTypeName } from '@shared/artifact-types'
import type { SessionOutputs } from '@shared/agent-host'
import type { ArtifactBrief } from '@shared/host-control'
import { githubReferenceFromLink, schemelessGitHubLinks } from '@shared/git'
import { OUTLINE_TEXT } from '@shared/outline'
import { cutText } from '@shared/whole-text'
import {
  isRoutineRun,
  RECENT_RUNS,
  RUN_DIGEST_OUTPUT_CHARS,
  runDigest,
  type RoutineRun,
  type RunDigest,
} from '@shared/routines'
import {
  isThreadEntry,
  isValidEntryId,
  stripLegacyBotContext,
  stripLegacyBotContextFromEntry,
  type AgentId,
  type SessionUsage,
  type SessionUsageCost,
  type ThreadEntry,
} from '@shared/thread'
import {
  estimateSessionCostFromTurns,
  hasReportedSessionCost,
  resolveSessionUsageCost,
  type TurnCostSample,
} from '@shared/turn-usage'
import { titleWithoutAhead } from '../session-updates'
import { digestEntry } from './digest'
import {
  contentHash,
  moveContent,
  putContent,
  removeContent,
  sweepContent,
} from '../artifacts/content'
import type {
  ArtifactCalls,
  ArtifactListing,
  ArtifactRecord,
  StoredFile,
  VersionRecord,
} from '../artifacts/model'
import type { RuntimeCall } from '../artifacts/runtime/calls'
import type { RoutineCall, RoutineCalls, RoutineRunStats } from '../routines/calls'
import { indexedMessage, type IndexedMessage } from '../search/messages'
import { isDiskFullError } from '../disk-full'
import { transaction } from '../sqlite'
import { foldWal, foldWalToClose } from '../wal'
import { taskRecordOf, type TaskCall, type TaskCalls } from '../workflow/model'
import type { AutoFixCall, AutoFixCalls } from '../autofix/calls'
import { sideChatBlobs } from './side-chat'
import {
  CARRIED_MEDIA_KINDS,
  storedBlobs,
  EMPTY_SESSION,
  INLINE_MEDIA_LIMIT,
  type ImageMode,
  mapRefs,
  PAGE_ENTRIES,
  PAGE_LIMIT,
  parseStoredSession,
  turnOf,
  type OutlineRow,
  type PageWindowOptions,
  type PositionedEntry,
  type StoredBlob,
  type StoredEntry,
  type StoredHistory,
  type StoredOutline,
  type StoredOutputs,
  type StoredSession,
  type StoredThread,
  type ThreadHead,
  type ThreadPage,
  type ThreadPageWindow,
  type ThreadWrite,
  WINDOW_TURNS,
} from './model'
import { originOf, type MessageOrigin, type StoredOrigin } from './origins'
import type { HostMessage } from '../i18n'
import type { EncodedThreadLoad, ThreadDbStatus, ThreadErrorCode } from './protocol'
import { sentRefsOf, sentRefsPage, type SentRefsPage } from './sent-refs'
import { TRANSFER_THRESHOLD_BYTES } from './transfer'
import {
  declarationAt,
  prepareRuntime,
  putDeclaration,
  RUNTIME_TABLES,
  runtimeCall,
  type RuntimeStatements,
} from './runtime-db'

import {
  ARTIFACT_COMMENT_BATCHES_MIGRATION,
  ARTIFACT_COMMENT_SENT_BATCH_MIGRATION,
  deleteCommentInDb,
  markThreadsSentInDb,
  prepareCommentBatches,
  runCommentBatchCall,
  type CommentBatchStatements,
} from './artifact-comment-batches-db'
export const SCHEMA_VERSION = 19

/**
 * Minimum JSON character length (SQLite's 4 KB page size) before settled tool, thought, and agent
 * entries without stored blob references use transparent gzip+base64 storage (`KTGZ:` prefix),
 * compatible with STRICT TEXT columns and legacy plaintext rows.
 */
export const COMPRESS_ENTRY_MIN_CHARS = 4 * 1024
const ENTRY_GZIP_PREFIX = 'KTGZ:'

function parseStoredSessionJson(raw: unknown): StoredSession | null {
  if (raw === null || raw === undefined) return null
  try {
    return parseStoredSession(JSON.parse(String(raw)))
  } catch {
    return null
  }
}

function isRefWithStoredBlob(ref: Record<string, unknown>): boolean {
  if (typeof ref.blob === 'string' && ref.blob !== '') return true
  if (ref.kind === 'attachment' && typeof ref.attachment === 'object' && ref.attachment !== null) {
    const blob = (ref.attachment as { blob?: unknown }).blob
    if (typeof blob === 'string' && blob !== '') return true
  }
  return false
}

function hasStoredBlobRef(entry: Record<string, unknown>): boolean {
  let found = false
  mapRefs(entry, (ref) => {
    if (!found && isRefWithStoredBlob(ref)) found = true
    return ref
  })
  return found
}

// Stored `audio` and `video` refs carry `blob` instead of inline `data` until `entryOf()`
// rehydrates them; validate them without mutating `value` so `blob` stays available to `storedBlobs`.
function isStoredThreadEntry(value: unknown): value is ThreadEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const checkable = mapRefs(value as Record<string, unknown>, (ref) => {
    if (
      (ref.kind === 'audio' || ref.kind === 'video') &&
      typeof ref.blob === 'string' &&
      ref.blob !== '' &&
      ref.data === undefined
    ) {
      return { ...ref, data: '' }
    }
    return ref
  })
  return isThreadEntry(checkable)
}

function hasValidEntryShape(value: unknown): value is ThreadEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const kind = (value as { kind?: unknown }).kind
  return typeof kind === 'string' && kind !== ''
}

function isCompressibleEntry(entry: Record<string, unknown>): boolean {
  if (entry.kind === 'tool') return true
  if (entry.kind === 'agent' || entry.kind === 'thought') return entry.streaming === false
  return false
}

function encodeStoredEntryJson(
  entry: Record<string, unknown>,
  json: string,
  knownHasStoredBlob?: boolean,
): string {
  if (
    !isCompressibleEntry(entry) ||
    json.length < COMPRESS_ENTRY_MIN_CHARS ||
    (knownHasStoredBlob ?? hasStoredBlobRef(entry))
  ) {
    return json
  }
  const raw = Buffer.from(json, 'utf8')
  const compressed = gzipSync(raw, { level: 3 })
  const encoded = `${ENTRY_GZIP_PREFIX}${compressed.toString('base64')}`
  return encoded.length < json.length * 0.85 ? encoded : json
}

function decodeStoredEntryJson(value: SQLOutputValue | undefined): string | null {
  if (typeof value !== 'string') return null
  if (!value.startsWith(ENTRY_GZIP_PREFIX)) return value
  try {
    return gunzipSync(Buffer.from(value.slice(ENTRY_GZIP_PREFIX.length), 'base64')).toString('utf8')
  } catch {
    return null
  }
}

function entryMentionsText(value: unknown, text: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (entry.kind === 'agent') {
    return typeof entry.markdown === 'string' && entry.markdown.includes(text)
  }
  if (entry.kind !== 'tool' || entry.toolKind === 'delete') return false
  const content = Array.isArray(entry.content) ? entry.content : []
  for (const item of content) {
    if (typeof item !== 'object' || item === null) continue
    const part = item as { type?: unknown; ref?: unknown }
    if (
      part.type === 'ref' &&
      typeof part.ref === 'object' &&
      part.ref !== null &&
      (part.ref as { kind?: unknown }).kind === 'image'
    ) {
      return false
    }
  }
  const locations = Array.isArray(entry.locations) ? entry.locations : []
  for (const loc of locations) {
    if (typeof loc === 'object' && loc !== null && (loc as { path?: unknown }).path === text) {
      return true
    }
  }
  for (const item of content) {
    if (
      typeof item === 'object' &&
      item !== null &&
      (item as { type?: unknown }).type === 'diff' &&
      (item as { path?: unknown }).path === text
    ) {
      return true
    }
  }
  return false
}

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

/** What brings a database of the version before each key up to it; a new one runs them all. */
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
}

/** The tables of a database at schema `version`, as a new one made then had them. */
export function schemaAt(version: number): string {
  let schema = THREADS
  for (let next = 2; next <= version; next++) schema += MIGRATIONS[next] ?? ''
  return schema
}

// SQLite's primary result codes, the low byte of node:sqlite's `errcode`.
const SQLITE_IOERR = 10
const SQLITE_CORRUPT = 11
const SQLITE_FULL = 13
const SQLITE_CONSTRAINT = 19
const SQLITE_NOTADB = 26
// Above every position; SQLite compares it as a 64-bit integer.
const END = Number.MAX_SAFE_INTEGER
// What a session's card shows at most: the references it counts and the start of its last reply.
const OUTPUT_REFERENCES = 50
const OUTPUT_REPLY = 600
// A github.com address in a reply, in ASCII so CJK punctuation right after it stays out.
const GITHUB_LINK = /https:\/\/(?:www\.)?github\.com\/[\w\-./?#=&%~+:@!$*,;]+/g

/** The canonical pull request and issue addresses a reply links, in their order. */
function githubLinks(markdown: string): string[] {
  const links: { at: number; url: string }[] = []
  for (const match of markdown.matchAll(GITHUB_LINK)) {
    const ref = githubReferenceFromLink(match[0].replace(/[.,;:!?]+$/, ''))
    if (ref) links.push({ at: match.index, url: ref.url })
  }
  for (const link of schemelessGitHubLinks(markdown)) {
    const ref = githubReferenceFromLink(link.url)
    if (ref) links.push({ at: link.from, url: ref.url })
  }
  return links.sort((a, b) => a.at - b.at).map((link) => link.url)
}

/** `loadEncoded()` 单个分片的目标字节上限（2 MiB）：流式按片封口为独立 JSON 数组，避免 worker 与宿主侧出现巨型连续字符串。 */
const LOAD_CHUNK_TARGET_BYTES = 2 * 1024 * 1024
/** Threads last written before this may still hold the artifact links of #156. */
const LINKS_BEFORE = Date.UTC(2026, 11, 1)

type EncodedLoad =
  { kind: 'raw'; payload: EncodedThreadLoad } | { kind: 'parsed'; thread: StoredThread }

/**
 * Where a window starts, from the `turn` of each row, newest first: the start of the turn that
 * holds the PAGE_LIMIT-th entry back, or of the WINDOW_TURNS-th turn back, whichever is earlier;
 * 0 when the thread is not longer than that.
 */
function windowStart(rows: Iterable<Row>): number {
  let count = 0
  let turns = 0
  let last: number | null = null
  let start = Infinity
  for (const row of rows) {
    const turn = Number(row.turn)
    if (turn !== last) {
      turns++
      last = turn
    }
    count++
    start = Math.min(start, turn)
    if (count >= PAGE_LIMIT && turns >= WINDOW_TURNS) return start
  }
  return 0
}
const OPEN_BRACKET_BYTES = Buffer.from('[', 'utf8')
const CLOSE_BRACKET_BYTES = Buffer.from(']', 'utf8')
const COMMA_BYTES = Buffer.from(',', 'utf8')
const utf8Decoder = new TextDecoder()

/** 将多个字节片段合并为独占底层 `ArrayBuffer` 的 `Uint8Array`，便于零拷贝 Transferable 传输。 */
function sealUtf8Chunk(parts: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** 解析单个 JSON 数组分片并执行条目校验与历史 Bot 上下文清洗。 */
function parseEncodedChunkEntries(
  chunk: Uint8Array,
  sessionId: string,
  log: ThreadDbLog,
): PositionedEntry[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(utf8Decoder.decode(chunk))
  } catch {
    log('error', `Entries of session ${sessionId} do not parse`)
    return null
  }
  if (!Array.isArray(parsed)) {
    log('error', `Entries of session ${sessionId} do not parse`)
    return null
  }
  const out: PositionedEntry[] = []
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i] as Partial<PositionedEntry> | null | undefined
    if (!item || typeof item.pos !== 'number' || !isThreadEntry(item.entry)) {
      log('error', `Entry ${String(item?.pos ?? i)} of session ${sessionId} does not parse`)
      return null
    }
    const cleaned = stripLegacyBotContextFromEntry(item.entry)
    out.push(cleaned !== item.entry ? { pos: item.pos, entry: cleaned } : (item as PositionedEntry))
  }
  return out
}

export type ThreadDbLog = (level: 'info' | 'warn' | 'error', message: string) => void

export type CompressibleEntryKind = 'tool' | 'thought' | 'agent'

export interface DiffCompactionBatchResult {
  scanned: number
  compacted: number
  lastPos: number | null
  doneSession: boolean
  rawBytesSaved: number
  storedBytesSaved: number
}

export interface KtgzBackfillBatchResult {
  scanned: number
  compressed: number
  lastPos: number | null
  doneKind: boolean
  storedBytesSaved: number
}

export interface ReclaimPagesResult {
  autoVacuum: number
  before: number
  after: number
}

export class ThreadDbError extends Error {
  constructor(
    message: string,
    readonly code: ThreadErrorCode,
    readonly data?: ArtifactState,
    /** The message for the user, which the worker cannot word in their language itself. */
    readonly text?: HostMessage,
  ) {
    super(message)
    this.name = 'ThreadDbError'
  }
}

function resultCode(error: unknown): number | null {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  return typeof errcode === 'number' ? errcode & 0xff : null
}

const isCorrupt = (error: unknown): boolean => {
  const code = resultCode(error)
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB
}

// Less free space than this makes an I/O error a full disk's.
const LOW_SPACE_BYTES = 64 * 1024 * 1024

/** Whether the failure is for want of room: SQLite's own, ENOSPC, or an I/O error on a disk nearly full. */
function isFull(error: unknown, folder: string): boolean {
  if (isDiskFullError(error)) return true
  const code = resultCode(error)
  if (code === SQLITE_FULL) return true
  if (code !== SQLITE_IOERR) return false
  try {
    const { bavail, bsize } = statfsSync(folder)
    return bavail * bsize < LOW_SPACE_BYTES
  } catch {
    return false
  }
}

type Row = Record<string, SQLOutputValue>

// An artifact with its latest version; it shows under the session that made that version, or
// under its creator when the user made it.
const LISTING = `
  SELECT a.id, a.title, a.project, COALESCE(v.author, a.session_id) AS shown_under, a.head,
    v.pages, v.size, a.created_at, a.updated_at, a.deleted_at, a.seen,
    (SELECT COUNT(*) FROM artifact_files f WHERE f.artifact_id = a.id AND f.n = a.head) AS files,
    EXISTS (SELECT 1 FROM artifact_files f
      WHERE f.artifact_id = a.id AND f.n = a.head AND f.path = '${CANVAS_FILE}') AS canvas
  FROM artifacts a JOIN artifact_versions v ON v.artifact_id = a.id AND v.n = a.head`

const optionalText = (value: SQLOutputValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value)

function artifactVisible(ownerAccountId: string | null, accountId: string | null): boolean {
  return ownerAccountId === null || (accountId !== null && ownerAccountId === accountId)
}

function artifactRecord(row: Row): ArtifactRecord {
  return {
    id: String(row.id),
    project: String(row.project),
    title: String(row.title),
    head: Number(row.head),
    sessionId: String(row.session_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
    seen: row.seen === null || row.seen === undefined ? null : Number(row.seen),
    ownerAccountId: optionalText(row.owner_account_id),
  }
}

function versionRecord(row: Row): VersionRecord {
  const batchId = optionalText(row.batch_id)
  return {
    version: Number(row.n),
    size: Number(row.size),
    pages: Number(row.pages),
    author: optionalText(row.author),
    note: optionalText(row.note),
    createdAt: Number(row.created_at),
    ...(batchId !== null ? { batchId } : {}),
  }
}

function storedFile(row: Row): StoredFile {
  return { path: String(row.path), hash: String(row.hash), size: Number(row.size) }
}

function listing(row: Row): ArtifactListing {
  return {
    id: String(row.id),
    title: String(row.title),
    project: String(row.project),
    sessionId: String(row.shown_under),
    version: Number(row.head),
    pages: Number(row.pages),
    canvas: Number(row.canvas) === 1,
    files: Number(row.files),
    size: Number(row.size),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null ? null : Number(row.deleted_at),
    seen: row.seen === null ? null : Number(row.seen),
    type: null,
  }
}

/**
 * A version's type row, or null for a plain artifact's version. A type a newer Kettu wrote is
 * refused: taken for a plain page, the artifact would lose it with the next version.
 */
function typeOf(id: string, row: Row | undefined): ArtifactTypeInfo | null {
  if (!row) return null
  const name = String(row.type)
  if (!isArtifactTypeName(name)) {
    throw new ThreadDbError(
      `${id} is a ${name}, which this version of Kettu does not know`,
      'invalid',
      undefined,
      { key: 'artifacts.newerType', params: { id } },
    )
  }
  return { name, format: Number(row.format) }
}

const stateOf = (artifact: ArtifactRecord): ArtifactState => ({
  version: artifact.head,
  deleted: artifact.deletedAt !== null,
})

function prepareAll(db: DatabaseSync) {
  // Plain `?` marks only: Node 22 binds no positional arguments to numbered ones such as `?1`.
  const sql = (text: string): StatementSync => db.prepare(text)
  return {
    thread: sql(
      'SELECT agent_id, acp_session_id, session_json, next_pos, updated_at FROM threads WHERE session_id = ?',
    ),
    pageStart: sql(`
      SELECT MIN(turn) AS start FROM (
        SELECT turn FROM entries WHERE session_id = ? AND pos < ? ORDER BY pos DESC LIMIT ?)`),
    pageFloor: sql(
      'SELECT pos FROM entries WHERE session_id = ? AND pos < ? ORDER BY pos DESC LIMIT 1 OFFSET ?',
    ),
    range: sql(
      'SELECT pos, json FROM entries WHERE session_id = ? AND pos >= ? AND pos < ? ORDER BY pos',
    ),
    forwardTurns: sql(
      'SELECT pos, turn FROM entries WHERE session_id = ? AND pos >= ? AND pos < ? ORDER BY pos ASC LIMIT ?',
    ),
    tailTurns: sql('SELECT turn FROM entries WHERE session_id = ? ORDER BY pos DESC'),
    lightBefore: sql(
      "SELECT pos, json FROM entries WHERE session_id = ? AND pos < ? AND kind NOT IN ('agent', 'thought', 'tool') ORDER BY pos",
    ),
    idsBefore: sql(
      'SELECT entry_id, pos FROM entries INDEXED BY entries_by_id WHERE session_id = ?',
    ),
    reverseKinds: sql('SELECT pos, kind, json FROM entries WHERE session_id = ? ORDER BY pos DESC'),
    ofKind: sql(
      'SELECT pos, json FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = ? ORDER BY pos DESC',
    ),
    turnStarts: sql(`
      SELECT pos, json FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'user'
      UNION ALL
      SELECT pos, json FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'takeover'
      ORDER BY pos`),
    firstConversationTurn: sql(
      "SELECT turn FROM entries WHERE session_id = ? AND kind IN ('user', 'agent') ORDER BY pos ASC LIMIT 1",
    ),
    recentConversationTurns: sql(
      "SELECT DISTINCT turn FROM entries WHERE session_id = ? AND kind IN ('user', 'agent') ORDER BY pos DESC LIMIT ?",
    ),
    conversationInTurn: sql(
      "SELECT pos, json FROM entries WHERE session_id = ? AND turn = ? AND kind IN ('user', 'agent') ORDER BY pos ASC",
    ),
    previous: sql(
      'SELECT pos, kind, turn FROM entries WHERE session_id = ? AND pos < ? ORDER BY pos DESC LIMIT 1',
    ),
    latestPlan: sql(
      "SELECT pos, json FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'plan' ORDER BY pos DESC LIMIT 1",
    ),
    byId: sql('SELECT pos FROM entries WHERE session_id = ? AND entry_id = ?'),
    idAtPos: sql('SELECT entry_id FROM entries WHERE session_id = ? AND pos = ?'),
    entryById: sql('SELECT pos, json FROM entries WHERE session_id = ? AND entry_id = ?'),
    turnFrom: sql(
      'SELECT turn FROM entries WHERE session_id = ? AND pos >= ? ORDER BY pos LIMIT 1',
    ),
    // A message's text as `outlineText` reads it, in two parts: the length, then the session.
    // Legacy Bot prompts that start with `<kettu-bot-context>` are read uncut here so JS can strip
    // a preamble longer than `OUTLINE_TEXT` before slicing the actual user message.
    userMessages: sql(`
      SELECT e.pos, e.entry_id, t.title, json_extract(e.json, '$.at') AS at,
        json_extract(e.json, '$.steered') AS steered,
        CASE WHEN instr(e.json, '<kettu-bot-context>') > 0
          THEN (SELECT group_concat(json_extract(part.value, '$.text'), char(10))
            FROM json_each(e.json, '$.content') AS part
            WHERE json_extract(part.value, '$.type') = 'text')
          ELSE substr((SELECT group_concat(json_extract(part.value, '$.text'), char(10))
            FROM json_each(e.json, '$.content') AS part
            WHERE json_extract(part.value, '$.type') = 'text'), 1, ?)
        END AS text,
        (SELECT group_concat(COALESCE(
            json_extract(part.value, '$.ref.attachment.name'),
            json_extract(part.value, '$.ref.name')), ', ')
          FROM json_each(e.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'ref') AS names
      FROM entries e INDEXED BY entries_by_kind LEFT JOIN outline_titles t ON t.session_id = e.session_id AND t.pos = e.pos
      WHERE e.session_id = ? AND e.kind = 'user'
        AND json_extract(e.json, '$.from') IS NULL
        AND json_extract(e.json, '$.approval') IS NULL
        AND json_extract(e.json, '$.kettu') IS NULL ORDER BY e.pos`),
    // Searchable entries in a range of positions, parsed with the same extractor used for live writes.
    messagesIn: sql(`
      SELECT pos, json FROM entries
      WHERE session_id = ? AND pos >= ? AND pos < ?
        AND kind IN ('user', 'agent', 'tool', 'thought', 'genui', 'decision')
      ORDER BY pos`),
    writtenAt: sql(
      "SELECT pos FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind IN ('user', 'agent')",
    ),
    threadState: sql('SELECT next_pos, updated_at FROM threads WHERE session_id = ?'),
    threadMarks: sql('SELECT session_id, updated_at FROM threads'),
    storedThreads: sql('SELECT count(*) AS n FROM threads'),
    // What a session made, latest first, for its card in the sidebar.
    artifactWrites: sql(`
      SELECT json_extract(json, '$.artifactId') AS id, json_extract(json, '$.title') AS title,
        json_extract(json, '$.action') AS action
      FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'artifact' ORDER BY pos DESC`),
    linkingReplies: sql(`
      SELECT
        CASE
          WHEN substr(json, 1, 5) = 'KTGZ:' THEN NULL
          ELSE json_extract(json, '$.markdown')
        END AS markdown,
        CASE
          WHEN substr(json, 1, 5) = 'KTGZ:' THEN json
          ELSE NULL
        END AS compressed
      FROM entries INDEXED BY entries_by_kind
      WHERE session_id = ? AND kind = 'agent'
        AND (substr(json, 1, 5) = 'KTGZ:' OR instr(json, 'github.com/') > 0)
      ORDER BY pos DESC`),
    // Sidebar card preview keeps the session's most recent non-blank reply across turns.
    lastReply: sql(`
      SELECT
        CASE
          WHEN substr(json, 1, 5) = 'KTGZ:' THEN NULL
          ELSE substr(json_extract(json, '$.markdown'), 1, ?)
        END AS markdown,
        CASE
          WHEN substr(json, 1, 5) = 'KTGZ:' THEN json
          ELSE NULL
        END AS compressed
      FROM entries INDEXED BY entries_by_kind
      WHERE session_id = ? AND kind = 'agent'
        AND (
          substr(json, 1, 5) = 'KTGZ:'
          OR trim(json_extract(json, '$.markdown'), char(9, 10, 13, 32)) <> ''
        )
      ORDER BY pos DESC`),
    lastTurnMs: sql(`
      SELECT json_extract(json, '$.durationMs') AS ms FROM entries INDEXED BY entries_by_kind
      WHERE session_id = ? AND kind = 'turn_end' ORDER BY pos DESC LIMIT 1`),
    // 提取会话所有带 `usage` 的 `turn_end` 标量费用字段，供 `usages()` 在缺少协议费用时兜底汇总。
    turnUsageCosts: sql(`
      SELECT
        json_extract(json, '$.usage.costUsd') AS cost_usd,
        json_extract(json, '$.usage.partialCost') AS partial_cost
      FROM entries INDEXED BY entries_by_kind
      WHERE session_id = ? AND kind = 'turn_end'
        AND json_type(json, '$.usage') = 'object'`),
    titles: sql('SELECT pos, title FROM outline_titles WHERE session_id = ?'),
    userAt: sql("SELECT 1 FROM entries WHERE session_id = ? AND pos = ? AND kind = 'user'"),
    putTitle: sql(`
      INSERT INTO outline_titles (session_id, pos, title) VALUES (?, ?, ?)
      ON CONFLICT (session_id, pos) DO UPDATE SET title = excluded.title`),
    insertEntry: sql(
      'INSERT INTO entries (session_id, pos, turn, entry_id, kind, json) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    updateEntry: sql('UPDATE entries SET json = ? WHERE session_id = ? AND pos = ?'),
    upsertThread: sql(`
      INSERT INTO threads (session_id, agent_id, acp_session_id, session_json, next_pos, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET
        agent_id = excluded.agent_id,
        acp_session_id = excluded.acp_session_id,
        session_json = excluded.session_json,
        next_pos = excluded.next_pos,
        updated_at = excluded.updated_at`),
    deleteThread: sql('DELETE FROM threads WHERE session_id = ?'),
    cutFrom: sql('DELETE FROM entries WHERE session_id = ? AND pos >= ?'),
    setAside: sql('SELECT pos, json FROM set_aside WHERE session_id = ? ORDER BY pos'),
    clearSetAside: sql('DELETE FROM set_aside WHERE session_id = ?'),
    insertSetAside: sql(
      'INSERT INTO set_aside (session_id, pos, entry_id, json) VALUES (?, ?, ?, ?)',
    ),
    // `entries.json`, as in `mentions`; a hash is 64 hex digits, so no other text holds one.
    namesBlob: sql(
      'SELECT 1 FROM entries WHERE session_id = ? AND instr(entries.json, ?) > 0 LIMIT 1',
    ),
    deleteBlob: sql('DELETE FROM blobs WHERE session_id = ? AND hash = ?'),
    deleteTitle: sql('DELETE FROM outline_titles WHERE session_id = ? AND pos = ?'),
    origins: sql('SELECT text, json FROM origins WHERE session_id = ? ORDER BY seq'),
    putOrigin: sql(`
      INSERT INTO origins (session_id, seq, text, json)
      SELECT ?, COALESCE(MAX(seq), -1) + 1, ?, ? FROM origins WHERE session_id = ?`),
    deleteOrigins: sql('DELETE FROM origins WHERE session_id = ?'),
    insertBlob: sql(
      'INSERT OR IGNORE INTO blobs (session_id, hash, mime, data) VALUES (?, ?, ?, ?)',
    ),
    blob: sql('SELECT mime, data FROM blobs WHERE session_id = ? AND hash = ?'),
    hasBlob: sql('SELECT 1 AS found FROM blobs WHERE session_id = ? AND hash = ?'),
    // `entries.json`, since json_each has a hidden column of that name.
    // Scan newest first and skip KTGZ-compressed rows (handled in JS via compressedMentionCandidates).
    mentionsFast:
      sql(`SELECT 1 FROM entries WHERE session_id = ? AND substr(entries.json, 1, 5) <> 'KTGZ:' AND instr(entries.json, ?) > 0 AND (
      (kind = 'agent' AND instr(json_extract(json, '$.markdown'), ?) > 0)
      OR (kind = 'user' AND EXISTS (
        SELECT 1 FROM json_each(entries.json, '$.content') AS part
        WHERE json_extract(part.value, '$.type') = 'text'
          AND instr(json_extract(part.value, '$.text'), ?) > 0
      ))
      OR (kind = 'tool'
        AND json_extract(entries.json, '$.toolKind') IS NOT 'delete'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(entries.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'ref'
            AND json_extract(part.value, '$.ref.kind') = 'image'
        )
        AND (
          EXISTS (
            SELECT 1 FROM json_each(entries.json, '$.locations') AS loc
            WHERE json_extract(loc.value, '$.path') = ?
          )
          OR EXISTS (
            SELECT 1 FROM json_each(entries.json, '$.content') AS part
            WHERE json_extract(part.value, '$.type') = 'diff'
              AND json_extract(part.value, '$.path') = ?
          )
        )
      )
    ) ORDER BY pos DESC LIMIT 1`),
    mentions:
      sql(`SELECT 1 FROM entries WHERE session_id = ? AND substr(entries.json, 1, 5) <> 'KTGZ:' AND (
      (kind = 'agent' AND instr(json_extract(json, '$.markdown'), ?) > 0)
      OR (kind = 'user' AND EXISTS (
        SELECT 1 FROM json_each(entries.json, '$.content') AS part
        WHERE json_extract(part.value, '$.type') = 'text'
          AND instr(json_extract(part.value, '$.text'), ?) > 0
      ))
      OR (kind = 'tool'
        AND json_extract(entries.json, '$.toolKind') IS NOT 'delete'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(entries.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'ref'
            AND json_extract(part.value, '$.ref.kind') = 'image'
        )
        AND (
          EXISTS (
            SELECT 1 FROM json_each(entries.json, '$.locations') AS loc
            WHERE json_extract(loc.value, '$.path') = ?
          )
          OR EXISTS (
            SELECT 1 FROM json_each(entries.json, '$.content') AS part
            WHERE json_extract(part.value, '$.type') = 'diff'
              AND json_extract(part.value, '$.path') = ?
          )
        )
      )
    ) ORDER BY pos DESC LIMIT 1`),
    compressedMentionCandidates: sql(`
      SELECT json FROM entries
      WHERE session_id = ? AND kind IN ('agent', 'tool') AND substr(json, 1, 5) = 'KTGZ:'
      ORDER BY pos DESC`),
    artifact: sql(
      'SELECT id, project, title, head, session_id, created_at, updated_at, deleted_at, seen, owner_account_id FROM artifacts WHERE id = ?',
    ),
    artifactOwner: sql('SELECT owner_account_id FROM artifacts WHERE id = ?'),
    version: sql(
      'SELECT n, size, pages, author, note, created_at, batch_id FROM artifact_versions WHERE artifact_id = ? AND n = ?',
    ),
    versions: sql(
      'SELECT n, size, pages, author, note, created_at, batch_id FROM artifact_versions WHERE artifact_id = ? ORDER BY n DESC',
    ),
    files: sql(
      'SELECT path, hash, size FROM artifact_files WHERE artifact_id = ? AND n = ? ORDER BY path',
    ),
    listed: sql(
      `${LISTING} WHERE a.deleted_at IS NULL AND (a.owner_account_id IS NULL OR a.owner_account_id = ?) ORDER BY a.updated_at DESC, a.id DESC`,
    ),
    listedIn: sql(
      `${LISTING} WHERE a.project = ? AND a.deleted_at IS NULL AND (a.owner_account_id IS NULL OR a.owner_account_id = ?) ORDER BY a.updated_at DESC, a.id DESC`,
    ),
    listedDeleted: sql(
      `${LISTING} WHERE a.deleted_at IS NOT NULL AND (a.owner_account_id IS NULL OR a.owner_account_id = ?) ORDER BY a.deleted_at DESC, a.id DESC`,
    ),
    hiddenArtifacts: sql(
      'SELECT id FROM artifacts WHERE owner_account_id IS NOT NULL AND (? IS NULL OR owner_account_id != ?)',
    ),
    artifactBriefs: sql(
      'SELECT id, head, created_at, updated_at, deleted_at, owner_account_id FROM artifacts',
    ),
    insertArtifact: sql(`
      INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at, seen, owner_account_id)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`),
    claimOwner: sql(
      'UPDATE artifacts SET owner_account_id = ? WHERE id = ? AND owner_account_id IS NULL',
    ),
    setSeen: sql('UPDATE artifacts SET seen = ? WHERE id = ?'),
    insertVersion: sql(`
      INSERT INTO artifact_versions (artifact_id, n, size, pages, author, note, created_at, batch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    insertFile: sql(
      'INSERT INTO artifact_files (artifact_id, n, path, hash, size) VALUES (?, ?, ?, ?, ?)',
    ),
    copyFiles: sql(`
      INSERT INTO artifact_files (artifact_id, n, path, hash, size)
      SELECT artifact_id, ?, path, hash, size FROM artifact_files WHERE artifact_id = ? AND n = ?`),
    setHead: sql('UPDATE artifacts SET head = ?, updated_at = ? WHERE id = ?'),
    setTitle: sql('UPDATE artifacts SET title = ? WHERE id = ?'),
    setDeleted: sql('UPDATE artifacts SET deleted_at = ? WHERE id = ?'),
    deleteArtifact: sql('DELETE FROM artifacts WHERE id = ?'),
    expire: sql('DELETE FROM artifacts WHERE deleted_at IS NOT NULL AND deleted_at < ?'),
    hashesOf: sql('SELECT DISTINCT hash FROM artifact_files WHERE artifact_id = ?'),
    named: sql('SELECT 1 AS named FROM artifact_files WHERE hash = ? LIMIT 1'),
    allHashes: sql('SELECT DISTINCT hash FROM artifact_files'),
    threadsOf: sql(
      'SELECT id, anchor, resolved_at, sent_at, sent_to, changed_at, changed_by, batch_id, before_version, after_version FROM artifact_threads WHERE artifact_id = ? ORDER BY created_at, id',
    ),
    threadOf: sql(
      'SELECT id, anchor, resolved_at, sent_at, sent_to, changed_at, changed_by, batch_id, before_version, after_version FROM artifact_threads WHERE artifact_id = ? AND id = ?',
    ),
    threadCount: sql('SELECT COUNT(*) AS n FROM artifact_threads WHERE artifact_id = ?'),
    commentsOf: sql(
      'SELECT thread_id, n, person, session_id, body, created_at, sent_at FROM artifact_comments WHERE artifact_id = ? ORDER BY thread_id, n',
    ),
    commentsIn: sql(
      'SELECT thread_id, n, person, session_id, body, created_at, sent_at FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? ORDER BY n',
    ),
    commentAt: sql(
      'SELECT n, person, session_id, body, created_at, sent_at, sent_to FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND n = ?',
    ),
    insertThread: sql(
      'INSERT INTO artifact_threads (artifact_id, id, anchor, created_at) VALUES (?, ?, ?, ?)',
    ),
    insertComment: sql(`
      INSERT INTO artifact_comments (artifact_id, thread_id, n, person, session_id, body, created_at)
      VALUES (?, ?, COALESCE((SELECT MAX(n) FROM artifact_comments WHERE artifact_id = ? AND thread_id = ?), -1) + 1, ?, ?, ?, ?)`),
    deleteCommentAt: sql(
      'DELETE FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND n = ?',
    ),
    markCommentsSent: sql(
      'UPDATE artifact_comments SET sent_at = ?, sent_to = ? WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND sent_at IS NULL',
    ),
    markCommentSent: sql(
      'UPDATE artifact_comments SET sent_at = ?, sent_to = ? WHERE artifact_id = ? AND thread_id = ? AND n = ? AND session_id IS NULL AND sent_at IS NULL',
    ),
    markCommentSentAt: sql(
      'UPDATE artifact_comments SET sent_at = ?, sent_to = ? WHERE artifact_id = ? AND thread_id = ? AND n = ? AND created_at = ? AND session_id IS NULL AND sent_at IS NULL',
    ),
    hasUnsentComment: sql(
      'SELECT 1 AS has_unsent FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND sent_at IS NULL LIMIT 1',
    ),
    lastSentComment: sql(
      'SELECT sent_at, sent_to FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND sent_at IS NOT NULL ORDER BY sent_at DESC, n DESC LIMIT 1',
    ),
    lastAgentComment: sql(
      'SELECT created_at, session_id FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND session_id IS NOT NULL ORDER BY n DESC LIMIT 1',
    ),
    setResolved: sql(
      'UPDATE artifact_threads SET resolved_at = ?, changed_at = NULL, changed_by = NULL WHERE artifact_id = ? AND id = ?',
    ),
    reopenThread: sql(
      'UPDATE artifact_threads SET resolved_at = NULL, sent_at = NULL, sent_to = NULL, changed_at = NULL, changed_by = NULL, batch_id = NULL WHERE artifact_id = ? AND id = ?',
    ),
    setSent: sql(
      'UPDATE artifact_threads SET sent_at = ?, sent_to = ? WHERE artifact_id = ? AND id = ?',
    ),
    deleteArtifactThread: sql('DELETE FROM artifact_threads WHERE artifact_id = ? AND id = ?'),
    setAnchor: sql('UPDATE artifact_threads SET anchor = ? WHERE artifact_id = ? AND id = ?'),
    versionType: sql('SELECT type, format FROM artifact_types WHERE artifact_id = ? AND n = ?'),
    insertType: sql(
      'INSERT INTO artifact_types (artifact_id, n, type, format) VALUES (?, ?, ?, ?)',
    ),
    copyType: sql(`
      INSERT INTO artifact_types (artifact_id, n, type, format)
      SELECT artifact_id, ?, type, format FROM artifact_types WHERE artifact_id = ? AND n = ?`),
    headTypes: sql(`
      SELECT t.artifact_id, t.type FROM artifact_types t
      JOIN artifacts a ON a.id = t.artifact_id AND t.n = a.head`),
    runSeq: sql('SELECT seq FROM routine_runs WHERE run_id = ?'),
    runJson: sql('SELECT json FROM routine_runs WHERE run_id = ?'),
    lastSeq: sql('SELECT MAX(seq) AS seq FROM routine_runs WHERE routine_id = ?'),
    insertRun: sql(
      'INSERT INTO routine_runs (routine_id, seq, run_id, session_id, status, json) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    updateRun: sql('UPDATE routine_runs SET session_id = ?, status = ?, json = ? WHERE run_id = ?'),
    pageRuns: sql(
      'SELECT seq, json FROM routine_runs WHERE routine_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
    ),
    lastRun: sql('SELECT json FROM routine_runs WHERE routine_id = ? ORDER BY seq DESC LIMIT 1'),
    // The strip's runs: SQLite drops the bulky fields, so a page of 64 KB answers is never parsed.
    recentRuns: sql(`
      SELECT json_remove(json, '$.output', '$.usage', '$.changedFiles', '$.error.detail') AS json,
        substr(json_extract(json, '$.output'), 1, ?) AS output
      FROM routine_runs WHERE routine_id = ? ORDER BY seq DESC LIMIT ?`),
    activeRun: sql(
      "SELECT json FROM routine_runs WHERE routine_id = ? AND status IN ('queued', 'starting', 'running', 'waiting') ORDER BY seq DESC LIMIT 1",
    ),
    activeRuns: sql(
      "SELECT json FROM routine_runs WHERE status IN ('queued', 'starting', 'running', 'waiting') ORDER BY routine_id, seq",
    ),
    runCount: sql('SELECT COUNT(*) AS n FROM routine_runs WHERE routine_id = ?'),
    sessionCount: sql(
      'SELECT COUNT(*) AS n FROM routine_runs WHERE routine_id = ? AND session_id IS NOT NULL',
    ),
    unseenFailed: sql(
      "SELECT COUNT(*) AS n FROM routine_runs WHERE routine_id = ? AND status IN ('failed', 'timed_out') AND json_extract(json, '$.seen') = 0",
    ),
    unseenEnded: sql(
      "SELECT COUNT(*) AS n FROM routine_runs WHERE routine_id = ? AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted') AND json_extract(json, '$.seen') = 0",
    ),
    beyond: sql(
      'SELECT run_id, session_id FROM routine_runs WHERE routine_id = ? AND session_id IS NOT NULL ORDER BY seq DESC LIMIT -1 OFFSET ?',
    ),
    runsOfSession: sql(
      'SELECT seq, run_id, routine_id, json FROM routine_runs WHERE session_id = ?',
    ),
    unseenRuns: sql(
      "SELECT seq, run_id, json FROM routine_runs WHERE routine_id = ? AND json_extract(json, '$.seen') = 0 AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')",
    ),
    deleteRoutineRuns: sql('DELETE FROM routine_runs WHERE routine_id = ?'),
    putTask: sql(`
      INSERT INTO workflow_tasks (task_id, project_path, status, updated_at, json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (task_id) DO UPDATE SET
        project_path = excluded.project_path, status = excluded.status,
        updated_at = excluded.updated_at, json = excluded.json`),
    allTasks: sql('SELECT task_id, json FROM workflow_tasks ORDER BY updated_at'),
    deleteTask: sql('DELETE FROM workflow_tasks WHERE task_id = ?'),
    putAutoFixWatch: sql(`
      INSERT INTO autofix_watches (
        pr_url, project_path, owner, repo, number, head_branch, base_branch,
        phase, last_head_sha, last_review_id, last_trigger_digest, pushed_sha,
        fail_count, attempt_count, halt_reason, summary, session_id,
        worktree_isolated, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (pr_url) DO UPDATE SET
        project_path = excluded.project_path,
        owner = excluded.owner,
        repo = excluded.repo,
        number = excluded.number,
        head_branch = excluded.head_branch,
        base_branch = excluded.base_branch,
        phase = excluded.phase,
        last_head_sha = excluded.last_head_sha,
        last_review_id = excluded.last_review_id,
        last_trigger_digest = excluded.last_trigger_digest,
        pushed_sha = excluded.pushed_sha,
        fail_count = excluded.fail_count,
        attempt_count = excluded.attempt_count,
        halt_reason = excluded.halt_reason,
        summary = excluded.summary,
        session_id = excluded.session_id,
        worktree_isolated = excluded.worktree_isolated,
        updated_at = excluded.updated_at`),
    getAutoFixWatch: sql('SELECT * FROM autofix_watches WHERE pr_url = ?'),
    allAutoFixWatches: sql('SELECT * FROM autofix_watches ORDER BY updated_at DESC'),
    activeAutoFixWatches: sql(
      "SELECT * FROM autofix_watches WHERE phase != 'idle' ORDER BY updated_at DESC",
    ),
    deleteAutoFixWatch: sql('DELETE FROM autofix_watches WHERE pr_url = ?'),
    getMaintenance: sql('SELECT value, updated_at FROM maintenance_state WHERE key = ?'),
    putMaintenance: sql(`
      INSERT INTO maintenance_state (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    deleteMaintenance: sql('DELETE FROM maintenance_state WHERE key = ?'),
    firstSessions: sql('SELECT session_id FROM threads ORDER BY session_id ASC LIMIT ?'),
    sessionsAfter: sql(
      'SELECT session_id FROM threads WHERE session_id > ? ORDER BY session_id ASC LIMIT ?',
    ),
    largeToolEntries: sql(`
      SELECT pos, json
      FROM entries INDEXED BY entries_by_kind
      WHERE session_id = ? AND kind = 'tool' AND pos > ?
        AND (octet_length(json) > ? OR substr(json, 1, 5) = 'KTGZ:')
      ORDER BY pos ASC
      LIMIT ?`),
    uncompressedEntries: sql(`
      SELECT pos, json
      FROM entries INDEXED BY entries_by_kind
      WHERE session_id = ? AND kind = ? AND pos > ?
        AND substr(json, 1, 5) <> 'KTGZ:'
        AND octet_length(json) >= ?
      ORDER BY pos ASC
      LIMIT ?`),
    updateEntryExact: sql(
      'UPDATE entries SET json = ? WHERE session_id = ? AND pos = ? AND json = ?',
    ),
  }
}

type Statements = ReturnType<typeof prepareAll>

/** SQLite 连接统一页缓存（32 MiB）与内存临时表，显著降低超长会话反复扫盘抖动。 */
const THREAD_DB_CACHE_PRAGMAS = 'PRAGMA cache_size = -32000; PRAGMA temp_store = MEMORY;'
/** 只读内存映射上限（256 MiB），平台不支持时静默忽略。 */
const THREAD_DB_MMAP_PRAGMA = 'PRAGMA mmap_size = 268435456;'
/** `outputs()` 链接扫描结果有界 LRU 容量，按 `(sessionId, updated_at)` 强一致命中。 */
const OUTPUTS_REF_CACHE_MAX = 128
/** 判断文本是否不含 JSON 字符串转义字符（`"`、`\` 或控制字符 `< 0x20`），为真时可用 `instr(entries.json, ?)` 做无漏报前置短路。 */
function isJsonLiteralSafe(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x22 || code === 0x5c) return false
  }
  return true
}

export class ThreadDb {
  private db: DatabaseSync | null = null
  private sql: Statements | null = null
  private runtimeSql: { db: DatabaseSync; sql: RuntimeStatements } | null = null
  private batchSql: { db: DatabaseSync; sql: CommentBatchStatements } | null = null
  /** 按会话缓存 `linkingReplies` 提取结果，仅当 `threads.updated_at` 未变化时命中。 */
  private readonly outputsRefCache = new Map<string, { updatedAt: number; references: string[] }>()
  status: ThreadDbStatus = 'ok'
  /** False once the content folder could not follow a damaged database aside. */
  private sweeps = true
  /** How many times a damaged file was moved aside and an empty one started. */
  recoveries = 0
  /** Opened only to read, beside the connection that writes and recovers. */
  private reader = false

  private constructor(
    private readonly file: string,
    private readonly log: ThreadDbLog,
    private readonly now: () => number,
    private readonly contentDir: string | null,
  ) {}

  /**
   * Opens the file, creating it, or moving a damaged one aside and starting empty. Artifacts keep
   * their files' bytes in `contentDir`; without one, no artifact can be written.
   */
  static open(
    file: string,
    log: ThreadDbLog,
    now: () => number = Date.now,
    contentDir: string | null = null,
  ): ThreadDb {
    const store = new ThreadDb(file, log, now, contentDir)
    mkdirSync(path.dirname(file), { recursive: true })
    try {
      store.connect()
    } catch (error) {
      if (!isCorrupt(error)) throw error
      store.recover(error)
    }
    return store
  }

  /**
   * Opens the file another connection created and migrated, only to read the threads: it never
   * creates, migrates or moves the file aside, and fails when it is not at this schema version.
   */
  static openReader(file: string, log: ThreadDbLog): ThreadDb {
    const store = new ThreadDb(file, log, Date.now, null)
    store.reader = true
    const db = new DatabaseSync(file)
    try {
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (version !== SCHEMA_VERSION) {
        throw new Error(
          `${path.basename(file)} is at schema version ${version}, not ${SCHEMA_VERSION}`,
        )
      }
      db.exec(`PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; ${THREAD_DB_CACHE_PRAGMAS}`)
      try {
        db.exec(THREAD_DB_MMAP_PRAGMA)
      } catch {
        // 受限文件系统不支持 mmap 时自动回退到普通页缓存。
      }
      store.sql = prepareAll(db)
      store.db = db
    } catch (error) {
      db.close()
      throw error
    }
    return store
  }

  /** Returns SQLite `EXPLAIN QUERY PLAN` detail rows for a prepared statement. */
  explainQueryPlan(name: keyof Statements): string[] {
    if (!this.db || !this.sql) return []
    const statement = this.sql[name]
    return this.db
      .prepare(`EXPLAIN QUERY PLAN ${statement.sourceSQL}`)
      .all()
      .map((row) => String(row.detail))
  }

  private connect(): void {
    const db = new DatabaseSync(this.file)
    try {
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (version > SCHEMA_VERSION) {
        db.close()
        this.status = 'newer'
        this.log(
          'warn',
          `${path.basename(this.file)} has schema version ${version}, newer than this app understands (${SCHEMA_VERSION}); threads and artifacts are neither read nor written this run`,
        )
        return
      }
      if (version === 0) {
        // auto_vacuum takes effect only before the first table exists.
        db.exec('PRAGMA auto_vacuum = INCREMENTAL')
        db.exec('PRAGMA journal_mode = WAL')
        db.exec(
          `BEGIN; ${schemaAt(SCHEMA_VERSION)} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`,
        )
        if (this.status === 'ok') this.status = 'created'
      } else if (version < SCHEMA_VERSION) {
        let steps = ''
        for (let next = version + 1; next <= SCHEMA_VERSION; next++) steps += MIGRATIONS[next] ?? ''
        db.exec(`BEGIN; ${steps} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
        this.log('info', `Migrated ${path.basename(this.file)} from schema version ${version}`)
      }
      db.exec(
        `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; ${THREAD_DB_CACHE_PRAGMAS}`,
      )
      try {
        db.exec(THREAD_DB_MMAP_PRAGMA)
      } catch {
        // 受限文件系统不支持 mmap 时自动回退到普通页缓存。
      }
      this.sql = prepareAll(db)
      this.db = db
    } catch (error) {
      try {
        db.close()
      } catch {
        // Closing a handle that failed to read anything can fail too; the first error matters.
      }
      throw error
    }
  }

  /** Moves the damaged file and its WAL aside, keeping them together, and starts empty. */
  private recover(error: unknown): void {
    try {
      this.close(false)
    } catch {
      // A damaged file may refuse to close cleanly; it is moved aside either way.
    }
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
    const target = `${this.file}.corrupt-${stamp}`
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(this.file + suffix)) renameSync(this.file + suffix, target + suffix)
    }
    this.log(
      'error',
      `${path.basename(this.file)} is damaged (${(error as Error).message}); it was moved to ${path.basename(target)} and threads and artifacts start empty`,
    )
    // The bytes go with the records that name them, or the next purge would sweep every file.
    if (this.contentDir) {
      const content = `${this.contentDir}.corrupt-${stamp}`
      try {
        if (moveContent(this.contentDir, content)) {
          this.log('error', `The artifacts' content was moved to ${path.basename(content)}`)
        }
      } catch (moveError) {
        this.sweeps = false
        this.log(
          'error',
          `The artifacts' content could not be moved aside (${(moveError as Error).message}); the purge leaves it alone this run`,
        )
      }
    }
    this.status = 'recovered'
    this.recoveries++
    this.connect()
  }

  /**
   * Runs `run`, turning damage into a fresh database and SQLite's errors into ours; `fallback` is
   * the answer while the database is not open.
   */
  private guard<T>(run: (sql: Statements, db: DatabaseSync) => T, fallback: T): T {
    const { sql, db } = this
    if (!sql || !db) return fallback
    return this.attempt(sql, db, run)
  }

  /** As `guard`, for what has no answer without the database: it fails with `unavailable`. */
  private must<T>(run: (sql: Statements, db: DatabaseSync) => T): T {
    const { sql, db } = this
    if (!sql || !db)
      throw new ThreadDbError('The thread database is not open', 'unavailable', undefined, {
        key: 'threadDb.notOpen',
      })
    return this.attempt(sql, db, run)
  }

  private attempt<T>(
    sql: Statements,
    db: DatabaseSync,
    run: (sql: Statements, db: DatabaseSync) => T,
  ): T {
    try {
      return run(sql, db)
    } catch (error) {
      if (error instanceof ThreadDbError) throw error
      if (isCorrupt(error)) {
        // A reader leaves the file to the connection that writes, which the store asks again.
        if (this.reader) throw new ThreadDbError((error as Error).message, 'corrupt')
        this.recover(error)
        throw new ThreadDbError(
          `The thread database was damaged: ${(error as Error).message}`,
          'corrupt',
          undefined,
          { key: 'threadDb.damaged', params: { reason: (error as Error).message } },
        )
      }
      if (resultCode(error) === SQLITE_CONSTRAINT) {
        throw new ThreadDbError((error as Error).message, 'conflict')
      }
      if (isFull(error, path.dirname(this.file))) {
        throw new ThreadDbError((error as Error).message, 'full')
      }
      throw error
    }
  }

  private transaction<T>(db: DatabaseSync, run: () => T): T {
    return transaction(db, run)
  }

  // Reading.

  private headOfWithMark(
    sql: Statements,
    sessionId: string,
  ): (ThreadHead & { session: StoredSession; updatedAt: number }) | null {
    const row = sql.thread.get(sessionId)
    if (!row) return null
    const session = parseStoredSessionJson(row.session_json)
    if (!session) {
      this.log('error', `The stored session view of ${sessionId} does not parse`)
      return null
    }
    return {
      agentId: String(row.agent_id) as ThreadHead['agentId'],
      acpSessionId: String(row.acp_session_id),
      session,
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  private headOf(
    sql: Statements,
    sessionId: string,
  ): (ThreadHead & { session: StoredSession }) | null {
    const head = this.headOfWithMark(sql, sessionId)
    if (!head) return null
    return {
      agentId: head.agentId,
      acpSessionId: head.acpSessionId,
      session: head.session,
    }
  }

  /**
   * An entry as stored, with its sounds and clips put back, and its images too when `images` is
   * `inline`; with `refs`, an image names its bytes by their hash instead. Null when it does not
   * parse.
   */
  private entryOf(
    sql: Statements,
    sessionId: string,
    row: Row,
    images: ImageMode,
  ): ThreadEntry | null {
    let value: unknown
    try {
      const raw = decodeStoredEntryJson(row.json)
      value = raw === null ? null : JSON.parse(raw)
    } catch {
      value = null
    }
    if (typeof value === 'object' && value !== null) {
      value = mapRefs(value as Record<string, unknown>, (ref) => {
        if (typeof ref.blob !== 'string') return ref
        if (images === 'refs' && ref.kind === 'image') {
          if (sql.hasBlob.get(sessionId, ref.blob)) {
            return { kind: 'image', mimeType: ref.mimeType, blob: ref.blob }
          }
          this.log('warn', `Media ${ref.blob} of session ${sessionId} is missing`)
          return { kind: 'unsupported', label: String(ref.mimeType) }
        }
        const blob = sql.blob.get(sessionId, ref.blob)
        if (!blob) {
          this.log('warn', `Media ${ref.blob} of session ${sessionId} is missing`)
          return { kind: 'unsupported', label: String(ref.mimeType) }
        }
        const restored: Record<string, unknown> = {
          ...ref,
          data: Buffer.from(blob.data as Uint8Array).toString('base64'),
        }
        delete restored.blob
        return restored
      })
    }
    if (isThreadEntry(value)) return stripLegacyBotContextFromEntry(value)
    this.log('error', `Entry ${String(row.pos)} of session ${sessionId} does not parse`)
    return null
  }

  private entriesOf(
    sql: Statements,
    sessionId: string,
    rows: Row[],
    images: ImageMode,
  ): ThreadEntry[] | null {
    const entries: ThreadEntry[] = []
    for (const row of rows) {
      const entry = this.entryOf(sql, sessionId, row, images)
      if (!entry) return null
      entries.push(entry)
    }
    return entries
  }

  private pageOf(
    sql: Statements,
    sessionId: string,
    from: number,
    before: number,
    images: ImageMode,
    digest = false,
  ): ThreadPage | null {
    const head = this.headOf(sql, sessionId)
    if (!head) return null
    const rows = sql.range.all(sessionId, from, before)
    const entries = this.entriesOf(sql, sessionId, rows, images)
    if (!entries) return null
    // 当客户端支持工具摘要时，在 reader worker 线程内直接完成摘要裁剪，避免跨线程结构化拷贝数 MB 原始输出与主线程同步 Myers diff。
    const pageEntries = digest ? (entries.map(digestEntry) as unknown as ThreadEntry[]) : entries
    const older = sql.previous.get(sessionId, from) ? from : null
    let plan: ThreadPage['plan'] = null
    const latest = sql.latestPlan.get(sessionId)
    if (latest && Number(latest.pos) < from) {
      const entry = this.entryOf(sql, sessionId, latest, images)
      if (entry?.kind === 'plan') plan = entry
    }
    const { session, ...rest } = head
    return {
      head: rest,
      session,
      entries: pageEntries,
      from,
      older,
      plan,
      ...(digest ? { digested: true as const } : {}),
    }
  }

  /**
   * The page that ends below `before`, or the latest page when it is null: at least
   * `PAGE_ENTRIES` entries back to the start of their turn, cut at `PAGE_LIMIT`. With `reach`, it
   * reaches back toward the start of the turn holding that position, still cut at `PAGE_LIMIT` so
   * one request never loads an unbounded span of history. Null when the session has no stored
   * thread, or a part of it does not parse. Images are references unless `images` is `inline`, for
   * a client that reads only the bytes.
   */
  page(
    sessionId: string,
    before: number | null,
    reach: number | null = null,
    images: ImageMode = 'refs',
    digest = false,
  ): ThreadPage | null {
    return this.guard((sql) => {
      const bound = before ?? END
      if (reach !== null && reach < bound) {
        const turn = sql.turnFrom.get(sessionId, reach)?.turn
        let from = turn === undefined || turn === null ? reach : Math.min(Number(turn), reach)
        const floor = sql.pageFloor.get(sessionId, bound, PAGE_LIMIT - 1)?.pos
        if (floor !== undefined && floor !== null && Number(floor) > from) from = Number(floor)
        return this.pageOf(sql, sessionId, from, bound, images, digest)
      }
      const start = sql.pageStart.get(sessionId, bound, PAGE_ENTRIES)?.start
      if (start === null || start === undefined) {
        const head = this.headOf(sql, sessionId)
        if (!head) return null
        const { session, ...rest } = head
        const end = before ?? Number(sql.thread.get(sessionId)?.next_pos ?? 0)
        return {
          head: rest,
          session,
          entries: [],
          from: end,
          older: null,
          plan: null,
          ...(digest ? { digested: true as const } : {}),
        }
      }
      let from = Number(start)
      const floor = sql.pageFloor.get(sessionId, bound, PAGE_LIMIT - 1)?.pos
      if (floor !== undefined && floor !== null && Number(floor) > from) from = Number(floor)
      return this.pageOf(sql, sessionId, from, bound, images, digest)
    }, null)
  }

  /**
   * A bounded window of entries starting at or around `options.from` / `options.entryId` and
   * strictly below `before`, capped at `PAGE_LIMIT` entries. When `alignTurn` is not false, aligns
   * back to the target entry's turn start while keeping the target inside the window with room
   * after it. `newer` is the position of the next unloaded entry below `before`, or null when the
   * window reaches `before`.
   */
  pageWindow(
    sessionId: string,
    before: number,
    options: PageWindowOptions,
    images: ImageMode = 'refs',
    digest = false,
  ): ThreadPageWindow | null {
    return this.guard((sql) => {
      const emptyWindow = (cursor: number): ThreadPageWindow | null => {
        const head = this.headOf(sql, sessionId)
        if (!head) return null
        const { session, ...rest } = head
        const older = sql.previous.get(sessionId, cursor) ? cursor : null
        return {
          head: rest,
          session,
          entries: [],
          from: cursor,
          older,
          newer: null,
          plan: null,
          ...(digest ? { digested: true as const } : {}),
        }
      }

      let targetPos: number
      if (options.from !== undefined) {
        targetPos = options.from
      } else if (options.entryId !== undefined) {
        const row = sql.byId.get(sessionId, options.entryId)
        if (!row) return emptyWindow(before)
        targetPos = Number(row.pos)
      } else {
        return emptyWindow(before)
      }

      if (targetPos >= before) return emptyWindow(before)

      let start = targetPos
      if (options.alignTurn !== false) {
        const turn = sql.turnFrom.get(sessionId, targetPos)?.turn
        if (turn !== undefined && turn !== null) {
          start = Math.min(Number(turn), targetPos)
        }
        // Keep enough budget inside PAGE_LIMIT for the target entry and PAGE_ENTRIES after it.
        const maxBeforeTarget = Math.max(1, PAGE_LIMIT - PAGE_ENTRIES)
        const floor = sql.pageFloor.get(sessionId, targetPos, maxBeforeTarget - 1)?.pos
        if (floor !== undefined && floor !== null && Number(floor) > start) {
          start = Number(floor)
        }
      }

      const meta = sql.forwardTurns.all(sessionId, start, before, PAGE_LIMIT + 1)
      if (meta.length === 0) return emptyWindow(start)

      const hasMoreAfterCap = meta.length > PAGE_LIMIT
      const capped = hasMoreAfterCap ? meta.slice(0, PAGE_LIMIT) : meta
      let targetIdx = 0
      if (targetPos > start) {
        const foundIdx = capped.findIndex((row) => Number(row.pos) >= targetPos)
        if (foundIdx >= 0) targetIdx = foundIdx
      }

      let endIdx = Math.min(capped.length, Math.max(PAGE_ENTRIES, targetIdx + PAGE_ENTRIES))
      const lastTurn = Number(capped[endIdx - 1]!.turn)
      while (endIdx < capped.length && Number(capped[endIdx]!.turn) === lastTurn) endIdx++
      // Avoid leaving a tiny trailing gap when the remaining entries before `before` fit easily.
      if (!hasMoreAfterCap && capped.length - endIdx <= PAGE_ENTRIES) {
        endIdx = capped.length
      }

      let endBound: number
      let newer: number | null
      if (endIdx < capped.length) {
        endBound = Number(capped[endIdx]!.pos)
        newer = endBound
      } else if (hasMoreAfterCap) {
        endBound = Number(meta[PAGE_LIMIT]!.pos)
        newer = endBound
      } else {
        endBound = before
        newer = null
      }

      const actualFrom = Number(capped[0]!.pos)
      const page = this.pageOf(sql, sessionId, actualFrom, endBound, images, digest)
      if (!page) return null
      return { ...page, newer }
    }, null)
  }

  /** Everything from `from` to the end, for a window the renderer holds already. */
  tail(
    sessionId: string,
    from: number,
    images: ImageMode = 'refs',
    digest = false,
  ): ThreadPage | null {
    return this.guard((sql) => this.pageOf(sql, sessionId, from, END, images, digest), null)
  }

  /**
   * One entry by its id, as a page gives it; null when the session has no stored thread, the
   * thread no such entry, or the entry does not parse.
   */
  entry(sessionId: string, entryId: string, images: ImageMode = 'refs'): StoredEntry | null {
    return this.guard((sql) => {
      const head = this.headOf(sql, sessionId)
      if (!head) return null
      const row = sql.entryById.get(sessionId, entryId)
      if (!row) return null
      const entry = this.entryOf(sql, sessionId, row, images)
      return entry
        ? { head: { agentId: head.agentId, acpSessionId: head.acpSessionId }, entry }
        : null
    }, null)
  }

  /** 按当前有效时间线内所有 `turn_end.usage.costUsd` 计算会话估算兜底费用（USD）。 */
  private estimatedCostOf(sql: Statements, sessionId: string): SessionUsageCost | null {
    const samples: TurnCostSample[] = []
    for (const row of sql.turnUsageCosts.iterate(sessionId)) {
      const rawCost = row.cost_usd
      const costUsd = typeof rawCost === 'number' ? rawCost : rawCost === null ? null : undefined
      if (costUsd === undefined) continue
      const partialCost = row.partial_cost === 1
      samples.push({ costUsd, partialCost })
    }
    return estimateSessionCostFromTurns(samples)
  }

  /** 批量读取会话存储用量：存在协议实报费用时标记 `reported`，缺失时按各轮 `turn_end.usage.costUsd` 估算兜底。 */
  usages(sessionIds: readonly string[]): Record<string, SessionUsage | null> {
    return this.guard((sql) => {
      const out: Record<string, SessionUsage | null> = {}
      for (const sessionId of sessionIds) {
        if (Object.hasOwn(out, sessionId)) continue
        const head = this.headOf(sql, sessionId)
        if (!head) {
          out[sessionId] = null
          continue
        }
        const usage = head.session.usage
        if (usage && hasReportedSessionCost(usage.cost, head.agentId)) {
          out[sessionId] = resolveSessionUsageCost(usage, null, { agentId: head.agentId })
          continue
        }
        const estimated = this.estimatedCostOf(sql, sessionId)
        out[sessionId] = resolveSessionUsageCost(usage, estimated, { agentId: head.agentId })
      }
      return out
    }, {})
  }

  /** The session's user messages with their titles, oldest first; null without a stored thread. */
  outline(sessionId: string): StoredOutline | null {
    return this.guard((sql) => {
      const head = this.headOf(sql, sessionId)
      if (!head) return null
      const entries: OutlineRow[] = sql.userMessages.all(OUTLINE_TEXT, sessionId).map((row) => {
        const rawText = optionalText(row.text)
        const text = rawText !== null ? cutText(stripLegacyBotContext(rawText), OUTLINE_TEXT) : ''
        const rawTitle = optionalText(row.title)
        const title = rawTitle === null ? null : titleWithoutAhead(rawTitle).trim() || null
        const at = typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : undefined
        const steered = row.steered === 1 || row.steered === true
        return {
          pos: Number(row.pos),
          entryId: String(row.entry_id),
          text: text || (optionalText(row.names) ?? ''),
          title,
          ...(at !== undefined && { at }),
          ...(steered && { steered: true }),
        }
      })
      const { session, ...rest } = head
      return { head: rest, session, entries }
    }, null)
  }

  /** When each stored thread last changed, which the search index is kept in step with. */
  threadMarks(): Map<string, number> {
    return this.guard(
      (sql) =>
        new Map(
          sql.threadMarks.all().map((row) => [String(row.session_id), Number(row.updated_at)]),
        ),
      new Map(),
    )
  }

  /** The number of stored threads. */
  threadCount(): number {
    return this.guard((sql) => Number(sql.storedThreads.get()?.n ?? 0), 0)
  }

  /** Where a thread's entries end and when it last changed; null without a stored thread. */
  threadState(sessionId: string): { nextPos: number; updatedAt: number } | null {
    return this.guard((sql) => {
      const row = sql.threadState.get(sessionId)
      return row ? { nextPos: Number(row.next_pos), updatedAt: Number(row.updated_at) } : null
    }, null)
  }

  /**
   * The searchable entries stored at positions from `from` up to `to`, for the search index.
   * Replies and thoughts are read as stored, streaming or not.
   */
  messagesIn(sessionId: string, from: number, to: number): IndexedMessage[] {
    return this.guard((sql) => {
      const out: IndexedMessage[] = []
      for (const row of sql.messagesIn.all(sessionId, from, to)) {
        const raw = decodeStoredEntryJson(row.json)
        if (!raw) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (!isStoredThreadEntry(parsed)) continue
        const indexed = indexedMessage(Number(row.pos), parsed, { includeStreaming: true })
        if (indexed) out.push(indexed)
      }
      return out
    }, [])
  }

  /** Where the messages of the user and the agent lie in a stored thread. */
  writtenAt(sessionId: string): Set<number> {
    return this.guard(
      (sql) => new Set(sql.writtenAt.all(sessionId).map((row) => Number(row.pos))),
      new Set<number>(),
    )
  }

  /** What the session made, from its stored thread; null without one. */
  outputs(sessionId: string, accountId: string | null = null): StoredOutputs | null {
    return this.guard((sql) => {
      const stored = this.headOfWithMark(sql, sessionId)
      if (!stored) return null
      const artifacts: SessionOutputs['artifacts'] = []
      const seen = new Set<string>()
      for (const row of sql.artifactWrites.all(sessionId)) {
        const id = optionalText(row.id)
        if (!id || seen.has(id)) continue
        seen.add(id)
        const ownerRow = sql.artifactOwner.get(id)
        if (ownerRow && !artifactVisible(optionalText(ownerRow.owner_account_id), accountId)) {
          continue
        }
        // The latest write decides: a deleted artifact is gone even if earlier turns wrote it.
        if (row.action !== 'delete') artifacts.push({ id, title: optionalText(row.title) ?? '' })
      }
      // 按 (sessionId, updated_at) 复用已扫描的 GitHub 链接结果，未变更会话 0 毫秒命中，避免反复全表扫超长历史。
      const cached = this.outputsRefCache.get(sessionId)
      let references: string[]
      if (cached && cached.updatedAt === stored.updatedAt) {
        this.outputsRefCache.delete(sessionId)
        this.outputsRefCache.set(sessionId, cached)
        references = [...cached.references]
      } else {
        // Stream rows via cursor and stop once 50 unique references are collected.
        references = []
        const seenRefs = new Set<string>()
        for (const row of sql.linkingReplies.iterate(sessionId)) {
          const markdown = this.replyMarkdownOf(row, 'github.com/')
          if (!markdown) continue
          const links = githubLinks(markdown)
          for (let i = links.length - 1; i >= 0; i--) {
            const link = links[i]!
            if (seenRefs.has(link)) continue
            seenRefs.add(link)
            references.push(link)
            if (references.length >= OUTPUT_REFERENCES) break
          }
          if (references.length >= OUTPUT_REFERENCES) break
        }
        this.outputsRefCache.delete(sessionId)
        this.outputsRefCache.set(sessionId, {
          updatedAt: stored.updatedAt,
          references: [...references],
        })
        if (this.outputsRefCache.size > OUTPUTS_REF_CACHE_MAX) {
          const oldest = this.outputsRefCache.keys().next().value
          if (oldest !== undefined) this.outputsRefCache.delete(oldest)
        }
      }
      let reply: string | null = null
      for (const row of sql.lastReply.iterate(OUTPUT_REPLY, sessionId)) {
        if (row.compressed === null || row.compressed === undefined) {
          reply = optionalText(row.markdown)
          break
        }
        const markdown = this.replyMarkdownOf(row)
        if (markdown !== null && markdown.trim() !== '') {
          reply = cutText(markdown, OUTPUT_REPLY)
          break
        }
      }
      const ms = sql.lastTurnMs.get(sessionId)?.ms
      const latest = sql.latestPlan.get(sessionId)
      const planEntry = latest ? this.entryOf(sql, sessionId, latest, 'refs') : null
      return {
        head: { agentId: stored.agentId, acpSessionId: stored.acpSessionId },
        outputs: {
          artifacts,
          references,
          reply,
          turnMs: typeof ms === 'number' || typeof ms === 'bigint' ? Number(ms) : null,
          plan: planEntry?.kind === 'plan' ? planEntry.items : null,
        },
      }
    }, null)
  }

  /** Who sent the messages Kettu marked in a session, in the order they were added. */
  origins(sessionId: string): StoredOrigin[] {
    return this.guard((sql) => {
      const out: StoredOrigin[] = []
      for (const row of sql.origins.all(sessionId)) {
        let origin: MessageOrigin | null = null
        try {
          const parsed: unknown = JSON.parse(String(row.json))
          if (typeof parsed === 'object' && parsed !== null) {
            origin = originOf({ ...(parsed as MessageOrigin), kind: 'user', id: '', content: [] })
          }
        } catch {
          // A row that does not parse marks nothing.
        }
        if (origin) out.push({ text: String(row.text), origin })
      }
      return out
    }, [])
  }

  /** Keeps who sent a message Kettu marked, after the session's others. */
  putOrigin(sessionId: string, origin: StoredOrigin): void {
    this.guard((sql) => {
      sql.putOrigin.run(sessionId, origin.text, JSON.stringify(origin.origin), sessionId)
    }, undefined)
  }

  /** Stores the outline's titles of a session's messages; false when it has no stored thread. */
  setOutlineTitles(sessionId: string, titles: readonly { pos: number; title: string }[]): boolean {
    return this.guard(
      (sql, db) =>
        this.transaction(db, () => {
          if (!sql.thread.get(sessionId)) return false
          for (const { pos, title } of titles) sql.putTitle.run(sessionId, pos, title)
          return true
        }),
      false,
    )
  }

  /** 仅读取单条会话头与 `StoredSession`（单行查询），供只需配置或存在性判断的调用方避免全量 `load`。 */
  head(sessionId: string): (ThreadHead & { session: StoredSession }) | null {
    return this.guard((sql) => this.headOf(sql, sessionId), null)
  }

  /**
   * 仅倒序扫描最新一轮的非空 agent 回复，语义与 `latestTurnReply(entries)` 完全等价，
   * 跳过中间 `tool` 等非对话条目且遇界即停，避免为读取末轮回复加载整段长会话。
   */
  latestTurnReply(sessionId: string): { head: ThreadHead; reply: string | null } | null {
    return this.guard((sql) => {
      const stored = this.headOf(sql, sessionId)
      if (!stored) return null
      const parts: string[] = []
      for (const row of sql.reverseKinds.iterate(sessionId)) {
        const kind = String(row.kind)
        if (kind === 'agent') {
          const entry = this.entryOf(sql, sessionId, row, 'refs')
          if (entry?.kind === 'agent' && entry.markdown.trim() !== '') {
            parts.unshift(entry.markdown)
          }
          continue
        }
        if (parts.length > 0) {
          if (kind === 'thought') continue
          break
        }
        if (kind === 'user') {
          const entry = this.entryOf(sql, sessionId, row, 'refs')
          if (entry?.kind === 'user' && !entry.steered) {
            return {
              head: { agentId: stored.agentId, acpSessionId: stored.acpSessionId },
              reply: null,
            }
          }
        }
      }
      return {
        head: { agentId: stored.agentId, acpSessionId: stored.acpSessionId },
        reply: parts.length > 0 ? parts.join('\n\n') : null,
      }
    }, null)
  }

  /**
   * 仅读取用于重新生成会话标题的首轮与最近若干轮 `user`/`agent` 条目，
   * 彻底跳过占绝大多数体积的 `tool`/`thought` 条目与中间历史轮次。
   */
  titleEntries(
    sessionId: string,
    maxRecentTurns = 12,
  ): { head: ThreadHead; entries: ThreadEntry[] } | null {
    return this.guard((sql) => {
      const stored = this.headOf(sql, sessionId)
      if (!stored) return null
      const turnSet = new Set<number>()
      const first = sql.firstConversationTurn.get(sessionId)
      if (first && first.turn !== null && first.turn !== undefined) {
        turnSet.add(Number(first.turn))
      }
      for (const row of sql.recentConversationTurns.all(sessionId, maxRecentTurns)) {
        if (row.turn !== null && row.turn !== undefined) turnSet.add(Number(row.turn))
      }
      const turns = [...turnSet].sort((a, b) => a - b)
      const entries: ThreadEntry[] = []
      for (const turn of turns) {
        for (const row of sql.conversationInTurn.all(sessionId, turn)) {
          const entry = this.entryOf(sql, sessionId, row, 'refs')
          if (entry) entries.push(entry)
        }
      }
      return {
        head: { agentId: stored.agentId, acpSessionId: stored.acpSessionId },
        entries,
      }
    }, null)
  }

  /** A session's entries of one kind, newest first, read through the kind index alone. */
  byKind(
    sessionId: string,
    kind: ThreadEntry['kind'],
  ): { head: ThreadHead; entries: PositionedEntry[] } | null {
    return this.guard((sql) => {
      const stored = this.headOf(sql, sessionId)
      if (!stored) return null
      const entries: PositionedEntry[] = []
      for (const row of sql.ofKind.iterate(sessionId, kind)) {
        const entry = this.entryOf(sql, sessionId, row, 'refs')
        if (entry) entries.push({ pos: Number(row.pos), entry })
      }
      return { head: { agentId: stored.agentId, acpSessionId: stored.acpSessionId }, entries }
    }, null)
  }

  /**
   * `limit` turns ending before turn `before`, numbered from 1 by the non-steered user messages
   * that open them, as the session's history counts its turns. Only those turns' entries are read,
   * so a few turns of a long session cost what they hold. Entries from `cutAt` on, an edit's cut
   * that was not stored, are left out as when the session opens.
   */
  history(
    sessionId: string,
    before: number | null,
    limit: number,
    cutAt: string | null = null,
  ): StoredHistory | null {
    return this.guard((sql) => {
      const stored = this.headOf(sql, sessionId)
      if (!stored) return null
      const head = { agentId: stored.agentId, acpSessionId: stored.acpSessionId }
      const cutRow = cutAt === null ? undefined : sql.byId.get(sessionId, cutAt)
      const end = cutRow ? Number(cutRow.pos) : END
      const starts: number[] = []
      const takeovers: { pos: number; agentId: AgentId }[] = []
      for (const row of sql.turnStarts.iterate(sessionId, sessionId)) {
        const pos = Number(row.pos)
        if (pos >= end) break
        const entry = this.entryOf(sql, sessionId, row, 'refs')
        if (entry?.kind === 'takeover') takeovers.push({ pos, agentId: entry.agentId })
        else if (entry?.kind === 'user' && !entry.steered) starts.push(pos)
      }
      const total = starts.length
      const last = before === null ? total : Math.min(total, before - 1)
      const first = Math.max(0, last - limit)
      if (first >= last) return { head, total, first: first + 1, agentId: null, entries: [] }
      const from = starts[first]!
      const to = last < total ? starts[last]! : end
      let agentId: AgentId | null = null
      for (const takeover of takeovers) if (takeover.pos < from) agentId = takeover.agentId
      const entries: PositionedEntry[] = []
      for (const row of sql.range.iterate(sessionId, from, to)) {
        const entry = this.entryOf(sql, sessionId, row, 'refs')
        if (entry) entries.push({ pos: Number(row.pos), entry })
      }
      return { head, total, first: first + 1, agentId, entries }
    }, null)
  }

  /** The whole thread, for a session whose agent connects, its images as references. */
  load(sessionId: string): StoredThread | null {
    return this.guard((sql) => {
      const head = this.headOf(sql, sessionId)
      if (!head) return null
      const entries: PositionedEntry[] = []
      for (const row of sql.range.all(sessionId, 0, END)) {
        const entry = this.entryOf(sql, sessionId, row, 'refs')
        if (!entry) return null
        entries.push({ pos: Number(row.pos), entry })
      }
      // What does not parse of them is only gone from Put back; the thread opens without it.
      const setAside: PositionedEntry[] = []
      for (const row of sql.setAside.all(sessionId)) {
        const entry = this.entryOf(sql, sessionId, row, 'refs')
        if (entry) setAside.push({ pos: Number(row.pos), entry })
      }
      const { session, ...rest } = head
      return { head: rest, session, entries, setAside }
    }, null)
  }

  /**
   * 面向 worker -> host 的流式分块 `load` 读取：
   * - 使用 SQLite 游标 `iterate()` 逐行读取并直接编码为 UTF-8 字节，按 ~2 MiB 切分为多个合法 JSON 数组分片；
   * - 彻底避免同时持有 `rows` + `decodedRows` + `parts` 及 `parts.join('')` 巨型 UTF-16 字符串导致的 Worker OOM；
   * - 小线程（总 UTF-8 字节 < 16KB）：直接解析返回对象；
   * - 大线程（>= 16KB）：返回独立独占分片 `entryChunks`，供 worker 以 Transferable 零拷贝传回宿主侧逐片解析。
   */
  loadEncoded(sessionId: string, chunkTargetBytes = LOAD_CHUNK_TARGET_BYTES): EncodedLoad | null {
    return this.guard((sql) => {
      const head = this.headOf(sql, sessionId)
      if (!head) return null
      return this.encodeRows(
        sql,
        sessionId,
        head,
        sql.range.iterate(sessionId, 0, END),
        chunkTargetBytes,
      )
    }, null)
  }

  /**
   * The thread from where its recent turns start, encoded as `loadEncoded` encodes it: at least
   * PAGE_LIMIT entries and WINDOW_TURNS turns back, to the start of a turn. Before that only the
   * small entries are read, and the agent, thought and tool entries are named by id and position.
   * The whole thread when it is shorter, or when it may hold the artifact links of #156, which
   * only a whole read splits, unless the caller knows it holds none (`linkless`).
   */
  windowEncoded(
    sessionId: string,
    linkless: boolean,
    chunkTargetBytes = LOAD_CHUNK_TARGET_BYTES,
  ): EncodedLoad | null {
    return this.guard((sql) => {
      const marked = this.headOfWithMark(sql, sessionId)
      if (!marked) return null
      const { updatedAt, ...head } = marked
      const from =
        linkless || updatedAt >= LINKS_BEFORE ? windowStart(sql.tailTurns.iterate(sessionId)) : 0
      const light = new Set<number>()
      const rows = function* (): Generator<Row> {
        if (from > 0) {
          for (const row of sql.lightBefore.iterate(sessionId, from)) {
            light.add(Number(row.pos))
            yield row
          }
        }
        yield* sql.range.iterate(sessionId, from, END)
      }
      const encoded = this.encodeRows(sql, sessionId, head, rows(), chunkTargetBytes)
      if (!encoded) return null
      const left: [string, number][] = []
      if (from > 0) {
        for (const row of sql.idsBefore.iterate(sessionId)) {
          const pos = Number(row.pos)
          if (pos < from && !light.has(pos)) left.push([String(row.entry_id), pos])
        }
        left.sort((a, b) => a[1] - b[1])
      }
      const window = { from, left }
      return encoded.kind === 'parsed'
        ? { kind: 'parsed', thread: { ...encoded.thread, ...window } }
        : { kind: 'raw', payload: { ...encoded.payload, window } }
    }, null)
  }

  /** Encodes a thread's rows in chunks of about `chunkTargetBytes` for the host to parse. */
  private encodeRows(
    sql: Statements,
    sessionId: string,
    head: ThreadHead & { session: StoredSession },
    rows: Iterable<Row>,
    chunkTargetBytes: number,
  ): EncodedLoad | null {
    // 暂存区条目通常很少，直接容错解析，确保单条损坏不影响主线程加载。
    const setAside: PositionedEntry[] = []
    for (const row of sql.setAside.all(sessionId)) {
      const entry = this.entryOf(sql, sessionId, row, 'refs')
      if (entry) setAside.push({ pos: Number(row.pos), entry })
    }
    const { session, ...rest } = head

    const targetBytes = Math.max(1024, chunkTargetBytes)
    const entryChunks: Uint8Array[] = []
    let chunkParts: Uint8Array[] = [OPEN_BRACKET_BYTES]
    let chunkBytes = OPEN_BRACKET_BYTES.byteLength
    let chunkItemCount = 0
    let entryCount = 0
    let totalBytes = 0

    const flushChunk = (): void => {
      if (chunkItemCount === 0) return
      chunkParts.push(CLOSE_BRACKET_BYTES)
      chunkBytes += CLOSE_BRACKET_BYTES.byteLength
      entryChunks.push(sealUtf8Chunk(chunkParts, chunkBytes))
      chunkParts = [OPEN_BRACKET_BYTES]
      chunkBytes = OPEN_BRACKET_BYTES.byteLength
      chunkItemCount = 0
    }

    for (const row of rows) {
      const isCompressed = typeof row.json === 'string' && row.json.startsWith(ENTRY_GZIP_PREFIX)
      const raw = decodeStoredEntryJson(row.json)
      if (raw === null) {
        this.log('error', `Entry ${String(row.pos)} of session ${sessionId} does not parse`)
        return null
      }
      let entryJson = raw
      // Uncompressed entries mentioning `"blob"` may carry blob refs that need existence checks
      // or audio/video inlining; KTGZ-compressed entries never hold stored blob references.
      if (!isCompressed && raw.includes('"blob"')) {
        const entry = this.entryOf(sql, sessionId, row, 'refs')
        if (!entry) return null
        entryJson = JSON.stringify(entry)
      }
      const itemText = `{"pos":${Number(row.pos)},"entry":${entryJson}}`
      const itemBytes = Buffer.from(itemText, 'utf8')
      const sepBytes = chunkItemCount > 0 ? 1 : 0
      // 当前分片已有条目且追加本条会超出目标大小时，先封口当前分片再起新片（单条超大条目则独立成片）。
      if (
        chunkItemCount > 0 &&
        chunkBytes + sepBytes + itemBytes.byteLength + CLOSE_BRACKET_BYTES.byteLength > targetBytes
      ) {
        flushChunk()
      }
      if (chunkItemCount > 0) {
        chunkParts.push(COMMA_BYTES)
        chunkBytes += 1
      }
      chunkParts.push(itemBytes)
      chunkBytes += itemBytes.byteLength
      chunkItemCount++
      entryCount++
      totalBytes += itemBytes.byteLength
    }
    flushChunk()

    if (entryCount === 0) {
      return { kind: 'parsed', thread: { head: rest, session, entries: [], setAside } }
    }

    if (totalBytes < TRANSFER_THRESHOLD_BYTES && entryChunks.length === 1) {
      const entries = parseEncodedChunkEntries(entryChunks[0]!, sessionId, this.log)
      if (!entries || entries.length !== entryCount) return null
      return { kind: 'parsed', thread: { head: rest, session, entries, setAside } }
    }

    return {
      kind: 'raw',
      payload: {
        sessionId,
        head: rest,
        session,
        entryChunks,
        entryCount,
        setAside,
      },
    }
  }

  /** The entries an edit set aside as stored, parsed only for the bytes they name. */
  private storedSetAside(sql: Statements, sessionId: string): PositionedEntry[] {
    const out: PositionedEntry[] = []
    for (const row of sql.setAside.all(sessionId)) {
      try {
        const raw = decodeStoredEntryJson(row.json)
        if (raw === null) continue
        const value: unknown = JSON.parse(raw)
        if (isStoredThreadEntry(value)) out.push({ pos: Number(row.pos), entry: value })
      } catch {
        // Unreadable, so it names nothing that could be kept.
      }
    }
    return out
  }

  /**
   * Synthesizes a valid non-empty entry id when a caller supplies a null/missing/empty one so
   * SQLite NOT NULL constraints on `entries.entry_id` and `set_aside.entry_id` never lock a
   * session's persistence in an infinite retry loop.
   */
  private repairEntryId(
    sql: Statements,
    sessionId: string,
    pos: number,
    table: 'entries' | 'set_aside',
    usedIds: Set<string>,
  ): string {
    if (table === 'entries') {
      const existing = sql.idAtPos.get(sessionId, pos)
      const existingId = optionalText(existing?.entry_id)
      if (existingId && existingId !== '') {
        usedIds.add(existingId)
        return existingId
      }
    }
    const base = table === 'entries' ? `recovered:${pos}` : `recovered:aside:${pos}`
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? base : `${base}#${n}`
      if (usedIds.has(candidate)) continue
      if (table === 'entries' && sql.byId.get(sessionId, candidate)) continue
      usedIds.add(candidate)
      return candidate
    }
  }

  /**
   * Writes the set-aside entries whole. The bytes and outline titles that only the earlier ones
   * named go, unless the thread names them again, as after Put back.
   */
  private writeSetAside(
    sql: Statements,
    sessionId: string,
    next: PositionedEntry[],
    keepBlobs?: readonly string[],
  ): void {
    const before = this.storedSetAside(sql, sessionId)
    const validNext: PositionedEntry[] = []
    for (const item of next) {
      const entry = item?.entry
      if (!hasValidEntryShape(entry)) {
        this.log(
          'warn',
          `Skipped malformed set-aside entry at pos ${String(item?.pos)} of session ${sessionId}`,
        )
        continue
      }
      validNext.push(item)
    }
    const kept = storedBlobs(validNext.map(({ entry }) => entry))
    sql.clearSetAside.run(sessionId)
    const usedIds = new Set<string>()
    for (const { entry } of validNext) {
      if (isValidEntryId(entry.id)) usedIds.add(entry.id)
    }
    for (const { pos, entry: rawEntry } of validNext) {
      let entry = rawEntry
      if (!isValidEntryId(entry.id)) {
        const repairedId = this.repairEntryId(sql, sessionId, pos, 'set_aside', usedIds)
        this.log(
          'warn',
          `Set-aside entry at pos ${pos} of session ${sessionId} had invalid id; storing as ${repairedId}`,
        )
        entry = { ...entry, id: repairedId }
      }
      sql.insertSetAside.run(sessionId, pos, entry.id, this.storedJson(sql, sessionId, entry, kept))
    }
    const storedRow = sql.thread.get(sessionId)
    if (storedRow?.session_json) {
      for (const hash of sideChatBlobs(parseStoredSessionJson(storedRow.session_json)?.sideChat)) {
        kept.add(hash)
      }
    }
    for (const hash of keepBlobs ?? []) kept.add(hash)
    for (const hash of storedBlobs(before.map(({ entry }) => entry))) {
      if (kept.has(hash) || sql.namesBlob.get(sessionId, hash)) continue
      sql.deleteBlob.run(sessionId, hash)
    }
    const positions = new Set(validNext.map(({ pos }) => pos))
    for (const { pos, entry } of before) {
      if (entry.kind !== 'user' || positions.has(pos) || sql.userAt.get(sessionId, pos)) continue
      sql.deleteTitle.run(sessionId, pos)
    }
  }

  // Writing.

  /** The entry's JSON, with large images, sounds and clips moved into the session's blobs. */
  private storedJson(
    sql: Statements,
    sessionId: string,
    entry: ThreadEntry,
    writtenBlobs?: Set<string>,
  ): string {
    let hasBlob = false
    const stored = mapRefs(entry as unknown as Record<string, unknown>, (ref) => {
      if (
        CARRIED_MEDIA_KINDS.has(String(ref.kind)) &&
        typeof ref.data === 'string' &&
        ref.data.length > INLINE_MEDIA_LIMIT
      ) {
        const bytes = Buffer.from(ref.data, 'base64')
        const hash = createHash('sha256').update(bytes).digest('hex')
        sql.insertBlob.run(sessionId, hash, String(ref.mimeType), bytes)
        writtenBlobs?.add(hash)
        hasBlob = true
        const moved: Record<string, unknown> = { ...ref, blob: hash }
        delete moved.data
        return moved
      }
      if (!hasBlob && isRefWithStoredBlob(ref)) hasBlob = true
      return ref
    })
    return encodeStoredEntryJson(stored, JSON.stringify(stored), hasBlob)
  }

  /** Extracts an agent entry's markdown from a query row that may hold either plaintext or KTGZ. */
  private replyMarkdownOf(row: Row, rawFilter?: string): string | null {
    if (row.compressed === null || row.compressed === undefined) {
      return optionalText(row.markdown)
    }
    const raw = decodeStoredEntryJson(row.compressed)
    if (!raw || (rawFilter !== undefined && !raw.includes(rawFilter))) return null
    try {
      const parsed = JSON.parse(raw) as { markdown?: unknown } | null
      return typeof parsed?.markdown === 'string' ? parsed.markdown : null
    } catch {
      return null
    }
  }

  /**
   * Writes new and changed entries in one transaction. A changed entry must be stored at the
   * position given; when it is not, or a new one's position is taken, nothing changes and the
   * write fails with `conflict`.
   */
  write(sessionId: string, change: ThreadWrite): void {
    this.writeNormalized(sessionId, change)
  }

  /**
   * Writes new and changed entries as `write()` does and returns normalized entries when any
   * missing/null entry id was repaired or a malformed entry skipped, or null when unchanged.
   */
  writeNormalized(sessionId: string, change: ThreadWrite): PositionedEntry[] | null {
    this.outputsRefCache.delete(sessionId)
    return this.guard((sql, db) => {
      let normalizedEntries: PositionedEntry[] | null = null
      this.transaction(db, () => {
        const prior = sql.thread.get(sessionId)
        const priorUpdatedAt = prior ? Number(prior.updated_at) : null
        // Writing whole drops the session's bytes with its rows; those its entries name stay.
        const kept: StoredBlob[] = []
        // So do the outline's titles, whose positions keep their messages.
        let titles: Row[] = []
        // An edit's set-aside entries, written whole with a replace, keep theirs as well.
        const aside = change.setAside ?? []
        if (change.replace) {
          const named = [...change.entries, ...aside]
            .map(({ entry }) => entry)
            .filter(hasValidEntryShape)
          const hashes = storedBlobs(named)
          const sideChat =
            change.session !== undefined
              ? change.session.sideChat
              : prior?.session_json
                ? (parseStoredSessionJson(prior.session_json)?.sideChat ?? null)
                : null
          for (const hash of sideChatBlobs(sideChat)) hashes.add(hash)
          for (const hash of change.keepBlobs ?? []) hashes.add(hash)
          for (const hash of hashes) {
            const row = sql.blob.get(sessionId, hash)
            if (row) kept.push({ hash, mime: String(row.mime), data: row.data as Uint8Array })
          }
          titles = sql.titles.all(sessionId)
          sql.deleteThread.run(sessionId)
        }
        const stored = change.replace ? undefined : prior
        if (change.expectEmpty && !change.replace && stored && Number(stored.next_pos) > 0) {
          throw new ThreadDbError(
            `Refusing to overwrite non-empty stored thread of session ${sessionId} from an empty live session`,
            'conflict',
          )
        }
        let nextPos = Number(stored?.next_pos ?? 0)
        for (const { pos } of change.entries) nextPos = Math.max(nextPos, pos + 1)
        const session = change.session
          ? JSON.stringify(change.session)
          : stored
            ? String(stored.session_json)
            : JSON.stringify(EMPTY_SESSION)
        // Keep threads.updated_at strictly monotonic per session even on same-millisecond writes
        // so search marks and read caches always observe every committed change.
        const updatedAt =
          priorUpdatedAt !== null ? Math.max(this.now(), priorUpdatedAt + 1) : this.now()
        sql.upsertThread.run(
          sessionId,
          change.head.agentId,
          change.head.acpSessionId,
          session,
          nextPos,
          updatedAt,
        )
        for (const blob of [...kept, ...(change.blobs ?? [])]) {
          sql.insertBlob.run(sessionId, blob.hash, blob.mime, blob.data)
        }
        if (change.cut !== undefined && !change.replace) sql.cutFrom.run(sessionId, change.cut)
        const entries = [...change.entries].sort((a, b) => a.pos - b.pos)
        const usedIds = new Set<string>()
        for (const item of entries) {
          if (isValidEntryId(item?.entry?.id)) usedIds.add(item.entry.id)
        }
        for (let i = 0; i < entries.length; i++) {
          const item = entries[i]!
          const { pos } = item
          let entry = item.entry
          if (!hasValidEntryShape(entry)) {
            this.log('warn', `Skipped malformed entry at pos ${pos} of session ${sessionId}`)
            normalizedEntries ??= entries.slice(0, i)
            continue
          }
          if (!isValidEntryId(entry.id)) {
            const repairedId = this.repairEntryId(sql, sessionId, pos, 'entries', usedIds)
            this.log(
              'warn',
              `Entry at pos ${pos} of session ${sessionId} had invalid id; storing as ${repairedId}`,
            )
            entry = { ...entry, id: repairedId }
            normalizedEntries ??= entries.slice(0, i)
            normalizedEntries.push({ pos, entry })
          } else {
            normalizedEntries?.push(item)
          }
          const json = this.storedJson(sql, sessionId, entry)
          const known = sql.byId.get(sessionId, entry.id)
          if (known) {
            if (Number(known.pos) !== pos) {
              throw new ThreadDbError(
                `Entry ${entry.id} of session ${sessionId} is stored at ${String(known.pos)}, not ${pos}`,
                'conflict',
              )
            }
            sql.updateEntry.run(json, sessionId, pos)
            continue
          }
          const previous = sql.previous.get(sessionId, pos)
          const turn = turnOf(
            entry,
            pos,
            previous ? { kind: String(previous.kind), turn: Number(previous.turn) } : null,
          )
          sql.insertEntry.run(sessionId, pos, turn, entry.id, entry.kind, json)
        }
        if (change.setAside !== undefined) {
          this.writeSetAside(sql, sessionId, change.setAside, change.keepBlobs)
        }
        const asideUsers = new Set(
          aside.flatMap(({ pos, entry }) => (entry?.kind === 'user' ? [pos] : [])),
        )
        for (const { pos, title } of titles) {
          if (asideUsers.has(Number(pos)) || sql.userAt.get(sessionId, pos)) {
            sql.putTitle.run(sessionId, pos, title)
          }
        }
      })
      if (change.checkpoint) {
        try {
          db.exec('PRAGMA wal_checkpoint(PASSIVE)')
        } catch {
          // Non-fatal: the write transaction is already committed to the WAL.
        }
      }
      return normalizedEntries
    }, null)
  }

  /** The bytes a session keeps under this hash, as for a sent attachment; null when none. */
  blob(sessionId: string, hash: string): StoredBlob | null {
    return this.guard((sql) => {
      const row = sql.blob.get(sessionId, hash)
      return row ? { hash, mime: String(row.mime), data: row.data as Uint8Array } : null
    }, null)
  }

  /**
   * Whether an agent reply, user message, or tool call location/diff of the session authorizes
   * `text`, matching the live thread check (`entryHolds`).
   */
  mentions(sessionId: string, text: string): boolean {
    if (text === '') return false
    const safe = isJsonLiteralSafe(text)
    return this.guard((sql) => {
      const matchedPlain =
        (safe
          ? sql.mentionsFast.get(sessionId, text, text, text, text, text)
          : sql.mentions.get(sessionId, text, text, text, text)) !== undefined
      if (matchedPlain) return true
      for (const row of sql.compressedMentionCandidates.iterate(sessionId)) {
        const raw = decodeStoredEntryJson(row.json)
        if (!raw) continue
        if (safe && !raw.includes(text)) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (entryMentionsText(parsed, text)) return true
      }
      return false
    }, false)
  }

  /** The sent copies of attachments the sessions after `after` refer to. */
  sentRefs(after: string | null): SentRefsPage {
    return this.must((_sql, db) => sentRefsPage(db, after))
  }

  /**
   * Drops the threads of these sessions, with their images, and returns the space. Answers the
   * sent copies of attachments they referred to.
   */
  remove(sessionIds: readonly string[]): string[] {
    for (const sessionId of sessionIds) this.outputsRefCache.delete(sessionId)
    return this.guard((sql, db) => {
      let sent: string[] = []
      this.transaction(db, () => {
        sent = sentRefsOf(db, sessionIds)
        for (const sessionId of sessionIds) {
          sql.deleteThread.run(sessionId)
          sql.deleteOrigins.run(sessionId)
        }
      })
      // 限制单次增量回收页数，防止批量删除会话时全库搬页阻塞 writer worker。
      db.exec('PRAGMA incremental_vacuum(200)')
      return sent
    }, [])
  }

  // Artifacts.

  /**
   * The artifact within `project`, or anywhere for null: another project's or another account's
   * artifact does not exist for the caller. `live` refuses one in Recently deleted.
   */
  private artifactIn(
    sql: Statements,
    id: string,
    project: string | null,
    live: boolean,
    accountId: string | null = null,
  ): ArtifactRecord {
    const row = sql.artifact.get(id)
    const artifact = row ? artifactRecord(row) : null
    if (
      !artifact ||
      (project !== null && artifact.project !== project) ||
      !artifactVisible(artifact.ownerAccountId, accountId)
    ) {
      throw new ThreadDbError(`No artifact ${id}`, 'not_found', undefined, {
        key: 'artifacts.noArtifact',
        params: { id },
      })
    }
    if (live && artifact.deletedAt !== null) {
      throw new ThreadDbError(`${id} is in Recently deleted`, 'deleted', stateOf(artifact), {
        key: 'artifacts.deleted',
        params: { id },
      })
    }
    return artifact
  }

  /**
   * Refuses a new version that writes a file someone else changed since `baseVersion`, the
   * version its writer read: a write that touches only files no one else changed lands on the
   * latest version, so sessions changing different pages of a canvas do not stop each other.
   * `declares` says it sets the version's declaration, which counts as a file of its own.
   */
  private fromBase(
    sql: Statements,
    db: DatabaseSync,
    artifact: ArtifactRecord,
    baseVersion: number,
    paths: Iterable<string>,
    declares: boolean,
  ): void {
    if (baseVersion === artifact.head) return
    const refuse = (changed: string[]): never => {
      throw new ThreadDbError(
        `${artifact.id} is at version ${artifact.head}, and ${changed.join(', ')} changed since ` +
          `version ${baseVersion}`,
        'conflict',
        { ...stateOf(artifact), changed },
        {
          key: 'artifacts.changedSince',
          params: {
            id: artifact.id,
            head: artifact.head,
            changed: changed.join(', '),
            base: baseVersion,
          },
        },
      )
    }
    if (!Number.isSafeInteger(baseVersion) || baseVersion < 1 || baseVersion > artifact.head) {
      refuse([])
    }
    const hashes = (n: number): Map<string, string> =>
      new Map(sql.files.all(artifact.id, n).map((row) => [String(row.path), String(row.hash)]))
    const base = hashes(baseVersion)
    const head = hashes(artifact.head)
    const changed = [...new Set(paths)].filter((path) => base.get(path) !== head.get(path))
    if (declares) {
      const runtime = this.runtimeStatements(db)
      const was = JSON.stringify(declarationAt(runtime, artifact.id, baseVersion))
      if (was !== JSON.stringify(declarationAt(runtime, artifact.id, artifact.head))) {
        changed.push('the runtime declaration')
      }
    }
    if (changed.length > 0) refuse(changed)
  }

  /** Writes a file's bytes, unless they are there, and returns what its row records. */
  private putFile(path: string, data: Uint8Array): StoredFile {
    if (!this.contentDir) {
      throw new ThreadDbError('There is no folder for artifact content', 'unavailable')
    }
    const hash = contentHash(data)
    putContent(this.contentDir, hash, data)
    return { path, hash, size: data.length }
  }

  /**
   * Records a new version with these files, which must include the entry page, unless the version
   * is of a type, whose viewer is the entry and which checked its content itself.
   */
  private insertVersion(
    sql: Statements,
    id: string,
    n: number,
    files: readonly StoredFile[],
    row: {
      pages: number
      author: string | null
      note: string | null
      at: number
      type?: ArtifactTypeInfo | null
      batchId?: string | null
    },
  ): void {
    if (
      !row.type &&
      !files.some((file) => file.path === ARTIFACT_ENTRY || file.path === CANVAS_FILE)
    ) {
      throw new Error(`Version ${n} of ${id} has no ${ARTIFACT_ENTRY} or ${CANVAS_FILE}`)
    }
    const size = files.reduce((sum, file) => sum + file.size, 0)
    sql.insertVersion.run(id, n, size, row.pages, row.author, row.note, row.at, row.batchId ?? null)
    for (const file of files) sql.insertFile.run(id, n, file.path, file.hash, file.size)
    if (row.type) sql.insertType.run(id, n, row.type.name, row.type.format)
  }

  listArtifacts(params: ArtifactCalls['list']['params']): ArtifactListing[] {
    return this.must((sql) => {
      const accountId = params.accountId ?? null
      const rows =
        params.project !== null
          ? sql.listedIn.all(params.project, accountId)
          : params.deleted
            ? sql.listedDeleted.all(accountId)
            : sql.listed.all(accountId)
      const types = new Map(
        sql.headTypes.all().map((row) => [String(row.artifact_id), String(row.type)]),
      )
      return rows.flatMap((row) => {
        const type = types.get(String(row.id)) ?? null
        // One a newer Kettu made has no viewer here; it is left out and the rest are listed.
        if (type !== null && !isArtifactTypeName(type)) return []
        return [{ ...listing(row), type }]
      })
    })
  }

  getArtifact({
    id,
    version,
    project,
    accountId,
  }: ArtifactCalls['get']['params']): ArtifactCalls['get']['result'] {
    return this.must((sql) => {
      const artifact = this.artifactIn(sql, id, project, project !== null, accountId ?? null)
      const n = version ?? artifact.head
      const row = sql.version.get(id, n)
      if (!row) {
        throw new ThreadDbError(`${id} has no version ${n}`, 'not_found', undefined, {
          key: 'artifacts.noVersion',
          params: { id, version: n },
        })
      }
      return {
        artifact,
        version: versionRecord(row),
        files: sql.files.all(id, n).map(storedFile),
        type: typeOf(id, sql.versionType.get(id, n)),
      }
    })
  }

  artifactVersions({
    id,
    project,
    accountId,
  }: ArtifactCalls['versions']['params']): VersionRecord[] {
    return this.must((sql) => {
      this.artifactIn(sql, id, project, project !== null, accountId ?? null)
      return sql.versions.all(id).map(versionRecord)
    })
  }

  /**
   * Makes an artifact with its first version, written by the session that creates it, or by the
   * user when `sessionId` is NO_SESSION.
   */
  createArtifact(params: ArtifactCalls['create']['params']): { version: number } {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const { id, project, sessionId, title, pages, note, at } = params
        const files = params.files.map((file) => this.putFile(file.path, file.data))
        // What the user imported they have seen; what an agent made waits for them to open it.
        const author = sessionId === NO_SESSION ? null : sessionId
        sql.insertArtifact.run(
          id,
          project,
          title,
          sessionId,
          at,
          at,
          author === null ? 1 : null,
          params.ownerAccountId ?? null,
        )
        this.insertVersion(sql, id, 1, files, { pages, author, note, at, type: params.type })
        putDeclaration(
          this.runtimeStatements(db),
          id,
          1,
          params.declaration ?? { capabilities: [], runtime: RUNTIME_VERSION },
        )
        return { version: 1 }
      }),
    )
  }

  writeArtifact(params: ArtifactCalls['write']['params']): { version: number } {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const artifact = this.artifactIn(
          sql,
          params.id,
          params.project,
          true,
          params.accountId ?? null,
        )
        this.fromBase(
          sql,
          db,
          artifact,
          params.baseVersion,
          params.changes
            .map((change) => change.path)
            .filter((path) => !params.unchecked?.includes(path)),
          params.declaration !== undefined,
        )
        const files = new Map<string, StoredFile>()
        for (const row of sql.files.all(artifact.id, artifact.head)) {
          files.set(String(row.path), storedFile(row))
        }
        for (const { path, data } of params.changes) {
          if (data !== null) files.set(path, this.putFile(path, data))
          else if (!files.delete(path)) throw new Error(`${artifact.id} has no file ${path}`)
        }
        // A type is the artifact's for good: every version of a typed one names it, of a plain none.
        const was = typeOf(artifact.id, sql.versionType.get(artifact.id, artifact.head))
        const type = params.type ?? null
        if (was?.name !== type?.name) {
          const kind = (of: ArtifactTypeInfo | null) => (of ? `a ${of.name}` : 'plain')
          throw new Error(`${artifact.id} is ${kind(was)}, not ${kind(type)}`)
        }
        const n = artifact.head + 1
        const { author, note, at } = params
        // A write that leaves both entries alone keeps the latest version's page count, which a
        // writer that started from an older version could not know.
        const entryChanged = params.changes.some(
          (change) => change.path === ARTIFACT_ENTRY || change.path === CANVAS_FILE,
        )
        const headRow = sql.version.get(artifact.id, artifact.head)
        const pages = entryChanged || !headRow ? params.pages : versionRecord(headRow).pages
        this.insertVersion(sql, artifact.id, n, [...files.values()], {
          pages,
          author,
          note,
          at,
          type,
          batchId: params.batchId ?? null,
        })
        const runtime = this.runtimeStatements(db)
        putDeclaration(
          runtime,
          artifact.id,
          n,
          params.declaration ?? declarationAt(runtime, artifact.id, artifact.head),
        )
        sql.setHead.run(n, at, artifact.id)
        // The user writes only what a viewer shows them, so their own version is seen.
        if (author === null) sql.setSeen.run(n, artifact.id)
        return { version: n }
      }),
    )
  }

  /** Writes an earlier version again as the newest; the two share their files. */
  restoreArtifact(params: ArtifactCalls['restore']['params']): { version: number } {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const artifact = this.artifactIn(
          sql,
          params.id,
          params.project,
          true,
          params.accountId ?? null,
        )
        const row = sql.version.get(artifact.id, params.version)
        if (!row) {
          throw new ThreadDbError(
            `${artifact.id} has no version ${params.version}`,
            'not_found',
            undefined,
            { key: 'artifacts.noVersion', params: { id: artifact.id, version: params.version } },
          )
        }
        // Restoring writes every file in which the old version differs from the latest.
        const old = new Map(
          sql.files.all(artifact.id, params.version).map((r) => [String(r.path), String(r.hash)]),
        )
        const latest = new Map(
          sql.files.all(artifact.id, artifact.head).map((r) => [String(r.path), String(r.hash)]),
        )
        const differ = [...new Set([...old.keys(), ...latest.keys()])].filter(
          (path) => old.get(path) !== latest.get(path),
        )
        this.fromBase(sql, db, artifact, params.baseVersion, differ, true)
        const restored = versionRecord(row)
        const n = artifact.head + 1
        const { author, note, at } = params
        sql.insertVersion.run(artifact.id, n, restored.size, restored.pages, author, note, at, null)
        sql.copyFiles.run(n, artifact.id, restored.version)
        sql.copyType.run(n, artifact.id, restored.version)
        // The page and what it declares come back together.
        const runtime = this.runtimeStatements(db)
        putDeclaration(
          runtime,
          artifact.id,
          n,
          declarationAt(runtime, artifact.id, restored.version),
        )
        sql.setHead.run(n, at, artifact.id)
        if (author === null) sql.setSeen.run(n, artifact.id)
        return { version: n }
      }),
    )
  }

  /**
   * The owner had `version` open in a viewer: it becomes the seen version when it is newer than
   * the one recorded, never past the latest. `changed` is false when the record stayed.
   */
  seeArtifact({
    id,
    version,
    accountId,
  }: ArtifactCalls['see']['params']): ArtifactCalls['see']['result'] {
    return this.must((sql) => {
      const artifact = this.artifactIn(sql, id, null, false, accountId ?? null)
      const next = Math.min(artifact.head, Math.max(artifact.seen ?? 0, version))
      if (next === artifact.seen || next < 1) return { seen: artifact.seen, changed: false }
      sql.setSeen.run(next, id)
      return { seen: next, changed: true }
    })
  }

  /** The title is not versioned: renaming changes the artifact, not a version or its time. */
  renameArtifact({ id, project, title, accountId }: ArtifactCalls['rename']['params']): void {
    this.must((sql) => {
      this.artifactIn(sql, id, project, project !== null, accountId ?? null)
      sql.setTitle.run(title, id)
    })
  }

  deleteArtifact({
    id,
    project,
    at,
    accountId,
  }: ArtifactCalls['delete']['params']): ArtifactCalls['delete']['result'] {
    return this.must((sql) => {
      const artifact = this.artifactIn(sql, id, project, false, accountId ?? null)
      if (artifact.deletedAt !== null) return { deletedAt: artifact.deletedAt, changed: false }
      sql.setDeleted.run(at, id)
      return { deletedAt: at, changed: true }
    })
  }

  undeleteArtifact(id: string, accountId: string | null = null): { changed: boolean } {
    return this.must((sql) => {
      const artifact = this.artifactIn(sql, id, null, false, accountId)
      if (artifact.deletedAt === null) return { changed: false }
      sql.setDeleted.run(null, id)
      return { changed: true }
    })
  }

  /** Removes an artifact in Recently deleted with every version, and the files only it named. */
  eraseArtifact(id: string, accountId: string | null = null): void {
    this.must((sql, db) => {
      const artifact = this.artifactIn(sql, id, null, false, accountId)
      if (artifact.deletedAt === null) {
        throw new ThreadDbError(`${id} is not in Recently deleted`, 'conflict', stateOf(artifact), {
          key: 'artifacts.notDeleted',
          params: { id },
        })
      }
      const hashes = sql.hashesOf.all(id).map((row) => String(row.hash))
      sql.deleteArtifact.run(id)
      if (this.contentDir) {
        removeContent(
          this.contentDir,
          hashes.filter((hash) => !sql.named.get(hash)),
        )
      }
      // 限制单次增量回收页数，防止批量删除会话时全库搬页阻塞 writer worker。
      db.exec('PRAGMA incremental_vacuum(200)')
    })
  }

  /**
   * Removes the artifacts deleted before `before`, their versions by cascade, and then
   * every content file no version names, a crash's leftovers included. Does nothing while the
   * database is not open, since it cannot tell which files are named.
   */
  purgeArtifacts(before: number): { artifacts: number; files: number } {
    return this.guard(
      (sql, db) => {
        const artifacts = Number(sql.expire.run(before).changes)
        const named = new Set(sql.allHashes.all().map((row) => String(row.hash)))
        const files = this.contentDir && this.sweeps ? sweepContent(this.contentDir, named) : 0
        if (artifacts > 0) db.exec('PRAGMA incremental_vacuum')
        return { artifacts, files }
      },
      { artifacts: 0, files: 0 },
    )
  }

  // Comments.

  private threadRow(sql: Statements, artifactId: string, threadId: string): Row {
    const row = sql.threadOf.get(artifactId, threadId)
    if (!row) {
      throw new ThreadDbError(`${artifactId} has no thread ${threadId}`, 'not_found', undefined, {
        key: 'artifacts.noThread',
        params: { id: artifactId, thread: threadId },
      })
    }
    return row
  }

  private thread(row: Row, comments: Row[]): CommentThread {
    const changedAt =
      row.changed_at === null || row.changed_at === undefined ? null : Number(row.changed_at)
    const changedBy = optionalText(row.changed_by)
    const batchId = optionalText(row.batch_id)
    const beforeVersion =
      row.before_version === null || row.before_version === undefined
        ? null
        : Number(row.before_version)
    const afterVersion =
      row.after_version === null || row.after_version === undefined
        ? null
        : Number(row.after_version)
    return {
      id: String(row.id),
      anchor: JSON.parse(String(row.anchor)) as CommentAnchor,
      comments: comments.map((c) => ({
        n: Number(c.n),
        author: { person: String(c.person), session: optionalText(c.session_id) },
        createdAt: Number(c.created_at),
        sentAt: c.sent_at === null || c.sent_at === undefined ? null : Number(c.sent_at),
        body: String(c.body),
      })),
      resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
      sentAt: row.sent_at === null ? null : Number(row.sent_at),
      sentTo: optionalText(row.sent_to),
      ...(changedAt !== null ? { changedAt } : {}),
      ...(changedBy !== null ? { changedBy } : {}),
      ...(batchId !== null ? { batchId } : {}),
      ...(beforeVersion !== null ? { beforeVersion } : {}),
      ...(afterVersion !== null ? { afterVersion } : {}),
    }
  }

  private threadNow(sql: Statements, artifactId: string, threadId: string): CommentThread {
    const row = this.threadRow(sql, artifactId, threadId)
    return this.thread(row, sql.commentsIn.all(artifactId, threadId))
  }

  /** An artifact's threads, oldest first; one in Recently deleted keeps them for the user. */
  artifactThreads({ id, project, accountId }: ArtifactCalls['threads']['params']): CommentThread[] {
    return this.must((sql) => {
      this.artifactIn(sql, id, project, project !== null, accountId ?? null)
      const comments = new Map<string, Row[]>()
      for (const row of sql.commentsOf.all(id)) {
        const list = comments.get(String(row.thread_id))
        if (list) list.push(row)
        else comments.set(String(row.thread_id), [row])
      }
      return sql.threadsOf
        .all(id)
        .map((row) => this.thread(row, comments.get(String(row.id)) ?? []))
    })
  }

  addThread(params: ArtifactCalls['addThread']['params']): CommentThread {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const { id, threadId, anchor, author, body, at } = params
        this.artifactIn(sql, id, params.project, true, params.accountId ?? null)
        const count = Number((sql.threadCount.get(id) as { n?: number } | undefined)?.n ?? 0)
        if (count >= THREADS_PER_ARTIFACT) {
          throw new ThreadDbError(
            `${id} holds ${THREADS_PER_ARTIFACT} threads`,
            'conflict',
            undefined,
            { key: 'artifacts.threadsFull', params: { id, count: THREADS_PER_ARTIFACT } },
          )
        }
        sql.insertThread.run(id, threadId, JSON.stringify(anchor), at)
        sql.insertComment.run(id, threadId, id, threadId, author.person, author.session, body, at)
        return this.threadNow(sql, id, threadId)
      }),
    )
  }

  /** A reply in a thread; the user's own makes the thread wait to be sent again. */
  replyThread(params: ArtifactCalls['reply']['params']): CommentThread {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const { id, threadId, author, body, at } = params
        this.artifactIn(sql, id, params.project, true, params.accountId ?? null)
        const thread = this.threadNow(sql, id, threadId)
        if (thread.comments.length >= COMMENTS_PER_THREAD) {
          throw new ThreadDbError(
            `${threadId} holds ${COMMENTS_PER_THREAD} comments`,
            'conflict',
            undefined,
            {
              key: 'artifacts.commentsFull',
              params: { thread: threadId, count: COMMENTS_PER_THREAD },
            },
          )
        }
        sql.insertComment.run(id, threadId, id, threadId, author.person, author.session, body, at)
        const bSql = this.batchStatements(db)
        if (author.session === null) {
          sql.setSent.run(null, null, id, threadId)
          bSql.clearThreadChanged.run(id, threadId)
        } else {
          const running = bSql.runningBatchForThread.get(id, threadId, author.session)
          const targetBatchId = running ? String(running.id) : (thread.batchId ?? null)
          if (targetBatchId) bSql.markItemAsked.run(at, id, targetBatchId, threadId)
        }
        return this.threadNow(sql, id, threadId)
      }),
    )
  }

  /** Marks a thread resolved, or reopens it so it waits to be sent again. */
  resolveThread(params: ArtifactCalls['resolve']['params']): CommentThread {
    return this.must((sql) => {
      const { id, threadId, resolved, at } = params
      this.artifactIn(sql, id, params.project, true, params.accountId ?? null)
      this.threadRow(sql, id, threadId)
      if (resolved) sql.setResolved.run(at, id, threadId)
      else sql.reopenThread.run(id, threadId)
      return this.threadNow(sql, id, threadId)
    })
  }

  /** Permanently deletes a thread and cascades removal of all comments in it. */
  deleteThread({
    id,
    project,
    threadId,
    accountId,
  }: ArtifactCalls['deleteThread']['params']): null {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        this.artifactIn(sql, id, project, true, accountId ?? null)
        this.threadRow(sql, id, threadId)
        sql.deleteArtifactThread.run(id, threadId)
        return null
      }),
    )
  }

  deleteComment(p: ArtifactCalls['deleteComment']['params']): CommentThread | null {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        this.artifactIn(sql, p.id, p.project, true, p.accountId ?? null)
        this.threadRow(sql, p.id, p.threadId)
        return deleteCommentInDb(
          {
            commentAt: (a, t, n) => sql.commentAt.get(a, t, n),
            deleteCommentAt: (a, t, n) => void sql.deleteCommentAt.run(a, t, n),
            commentsIn: (a, t) => sql.commentsIn.all(a, t),
            deleteArtifactThread: (a, t) => void sql.deleteArtifactThread.run(a, t),
            lastSentComment: (a, t) => sql.lastSentComment.get(a, t),
            lastAgentComment: (a, t) => sql.lastAgentComment.get(a, t),
            setSent: (at, to, a, t) => void sql.setSent.run(at, to, a, t),
            threadNow: (a, t) => this.threadNow(sql, a, t),
            fail: (m, c, i) => new ThreadDbError(m, c, undefined, i),
          },
          p.id,
          p.threadId,
          p.commentN,
        )
      }),
    )
  }

  markThreadsSent(p: ArtifactCalls['markSent']['params']): null {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        this.artifactIn(sql, p.id, null, true, p.accountId ?? null)
        return markThreadsSentInDb(
          {
            assertThread: (t) => void this.threadRow(sql, p.id, t),
            markCommentSentAt: (at, s, a, t, n, ca) =>
              void sql.markCommentSentAt.run(at, s, a, t, n, ca),
            markCommentSent: (at, s, a, t, n) => void sql.markCommentSent.run(at, s, a, t, n),
            markCommentsSent: (at, s, a, t) => void sql.markCommentsSent.run(at, s, a, t),
            hasUnsentComment: (a, t) => sql.hasUnsentComment.get(a, t) !== undefined,
            setSent: (at, to, a, t) => void sql.setSent.run(at, to, a, t),
          },
          p,
        )
      }),
    )
  }

  /** Puts anchors found again in a later version in place of the threads' old ones. */
  reanchorThreads({ id, anchors, accountId }: ArtifactCalls['reanchor']['params']): null {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        this.artifactIn(sql, id, null, false, accountId ?? null)
        for (const { threadId, anchor } of anchors) {
          sql.setAnchor.run(JSON.stringify(anchor), id, threadId)
        }
        return null
      }),
    )
  }

  /**
   * Assigns reliable Kettu account ownership to unowned artifacts without overwriting existing
   * owners. Used for legacy backfill from Kettu publish records and when an unowned local artifact
   * is published to Kettu.
   */
  claimArtifactOwners(owners: readonly { id: string; accountId: string }[]): { changed: number } {
    if (owners.length === 0) return { changed: 0 }
    return this.must((sql, db) =>
      this.transaction(db, () => {
        let changed = 0
        for (const { id, accountId } of owners) {
          changed += Number(sql.claimOwner.run(accountId, id).changes)
        }
        return { changed }
      }),
    )
  }

  /** Opaque ids of artifacts owned by another account and hidden from `accountId`. */
  hiddenArtifactIds(accountId: string | null): string[] {
    return this.must((sql) =>
      sql.hiddenArtifacts.all(accountId, accountId).map((row) => String(row.id)),
    )
  }

  /**
   * Every physical artifact in storage with its owner, for main's sharing reconciliation so switching
   * accounts never treats another account's hidden artifact as erased.
   */
  artifactBriefs(): ArtifactBrief[] {
    return this.must((sql) =>
      sql.artifactBriefs.all().map((row) => ({
        id: String(row.id),
        version: Number(row.head),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        deleted: row.deleted_at !== null,
        ownerAccountId: optionalText(row.owner_account_id),
      })),
    )
  }

  // The page runtime's declarations, data and consents.

  /** The runtime's statements for `db`, prepared again after a recovery opened a new one. */
  private batchStatements(db: DatabaseSync): CommentBatchStatements {
    if (this.batchSql?.db !== db) this.batchSql = { db, sql: prepareCommentBatches(db) }
    return this.batchSql.sql
  }

  commentBatchCall(call: { name: string; params: Record<string, unknown> }): unknown {
    return this.must((sql, db) =>
      runCommentBatchCall(
        this.batchStatements(db),
        {
          artifactIn: (id, project, live, accountId) =>
            this.artifactIn(sql, id, project, live, accountId),
          threadRow: (aid, tid) => this.threadRow(sql, aid, tid),
          threadNow: (aid, tid) => this.threadNow(sql, aid, tid),
          commentAt: (aid, tid, n) => sql.commentAt.get(aid, tid, n),
          markCommentSentAt: (at, sid, aid, tid, n, cat) =>
            void sql.markCommentSentAt.run(at, sid, aid, tid, n, cat),
          markCommentSent: (at, sid, aid, tid, n) =>
            void sql.markCommentSent.run(at, sid, aid, tid, n),
          markCommentsSent: (at, sid, aid, tid) => void sql.markCommentsSent.run(at, sid, aid, tid),
          hasUnsentComment: (aid, tid) => sql.hasUnsentComment.get(aid, tid) !== undefined,
          transaction: (run) => this.transaction(db, run),
          fail: (msg, code) => new ThreadDbError(msg, code),
        },
        call,
      ),
    )
  }

  private runtimeStatements(db: DatabaseSync): RuntimeStatements {
    if (this.runtimeSql?.db !== db) this.runtimeSql = { db, sql: prepareRuntime(db) }
    return this.runtimeSql.sql
  }

  /** One call on the runtime's tables, for the worker's `runtime` op. */
  runtime(call: RuntimeCall): unknown {
    return this.must((_, db) =>
      runtimeCall(
        {
          db,
          sql: this.runtimeStatements(db),
          transaction: (run) => this.transaction(db, run),
          fail: (message, code, data) => new ThreadDbError(message, code, data),
        },
        call,
      ),
    )
  }

  /** Folds the WAL into the file and closes it; a later call does nothing. */
  // Routine runs.

  private runOf(json: unknown): RoutineRun | null {
    if (typeof json !== 'string') return null
    try {
      const value = JSON.parse(json) as unknown
      return isRoutineRun(value) ? value : null
    } catch {
      return null
    }
  }

  /** Adds the run with the routine's next seq, or updates it by its id. */
  routinePut({ routineId, run }: RoutineCalls['put']['params']): { seq: number } {
    return this.must((sql) => {
      const existing = sql.runSeq.get(run.id) as { seq: number } | undefined
      const json = JSON.stringify(run)
      if (existing) {
        sql.updateRun.run(run.sessionId, run.status, json, run.id)
        return { seq: Number(existing.seq) }
      }
      const last = sql.lastSeq.get(routineId) as { seq: number | null } | undefined
      const seq = Number(last?.seq ?? 0) + 1
      sql.insertRun.run(routineId, seq, run.id, run.sessionId, run.status, json)
      return { seq }
    })
  }

  routinePage({
    routineId,
    before,
    limit,
  }: RoutineCalls['page']['params']): RoutineCalls['page']['result'] {
    return this.must((sql) => {
      const rows = sql.pageRuns.all(routineId, before ?? END, limit + 1) as {
        seq: number
        json: string
      }[]
      const shown = rows.slice(0, limit)
      const runs = shown
        .map((row) => this.runOf(row.json))
        .filter((run): run is RoutineRun => run !== null)
      const older = rows.length > limit ? Number(shown[shown.length - 1]!.seq) : null
      return { runs, older }
    })
  }

  routineStats({ routineId }: RoutineCalls['stats']['params']): RoutineRunStats {
    return this.must((sql) => {
      const count = (row: unknown): number => Number((row as { n?: number })?.n ?? 0)
      const last = sql.lastRun.get(routineId) as { json: string } | undefined
      const active = sql.activeRun.get(routineId) as { json: string } | undefined
      return {
        runs: count(sql.runCount.get(routineId)),
        sessions: count(sql.sessionCount.get(routineId)),
        unseenFailed: count(sql.unseenFailed.get(routineId)),
        unseenEnded: count(sql.unseenEnded.get(routineId)),
        last: last ? this.runOf(last.json) : null,
        active: active ? this.runOf(active.json) : null,
        recent: this.recentRuns(sql, routineId),
      }
    })
  }

  /** The latest runs, newest first, without what the strip never shows; unreadable ones left out. */
  private recentRuns(sql: Statements, routineId: string): RunDigest[] {
    const rows = sql.recentRuns.all(RUN_DIGEST_OUTPUT_CHARS, routineId, RECENT_RUNS) as {
      json: string
      output: string | null
    }[]
    const out: RunDigest[] = []
    for (const row of rows) {
      let value: unknown
      try {
        value = JSON.parse(row.json)
      } catch {
        continue
      }
      if (typeof value !== 'object' || value === null) continue
      const run = { ...value, output: row.output ?? null, usage: null, changedFiles: [] }
      if (isRoutineRun(run)) out.push(runDigest(run))
    }
    return out
  }

  /** The runs with a session beyond the newest `keep`, oldest first. */
  routineBeyond({
    routineId,
    keep,
  }: RoutineCalls['beyond']['params']): RoutineCalls['beyond']['result'] {
    return this.must((sql) => {
      const rows = sql.beyond.all(routineId, keep) as { run_id: string; session_id: string }[]
      return rows
        .map((row) => ({ runId: String(row.run_id), sessionId: String(row.session_id) }))
        .reverse()
    })
  }

  routineActive(): RoutineCalls['active']['result'] {
    return this.guard((sql) => {
      const rows = sql.activeRuns.all() as { json: string }[]
      return rows
        .map((row) => this.runOf(row.json))
        .filter((run): run is RoutineRun => run !== null)
    }, [])
  }

  routineClearSession({
    sessionId,
  }: RoutineCalls['clearSession']['params']): RoutineCalls['clearSession']['result'] {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const rows = sql.runsOfSession.all(sessionId) as {
          seq: number
          run_id: string
          routine_id: string
          json: string
        }[]
        const updated: RoutineRun[] = []
        for (const row of rows) {
          const run = this.runOf(row.json)
          if (!run) continue
          const next: RoutineRun = { ...run, sessionId: null }
          sql.updateRun.run(null, next.status, JSON.stringify(next), next.id)
          updated.push(next)
        }
        return updated
      }),
    )
  }

  routineMarkSeen({
    routineId,
    sessionId,
  }: RoutineCalls['markSeen']['params']): RoutineCalls['markSeen']['result'] {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const rows = sql.unseenRuns.all(routineId) as {
          seq: number
          run_id: string
          json: string
        }[]
        const marked: RoutineRun[] = []
        for (const row of rows) {
          const run = this.runOf(row.json)
          if (!run || run.seen) continue
          if (sessionId !== undefined && run.sessionId !== sessionId) continue
          const next: RoutineRun = { ...run, seen: true }
          sql.updateRun.run(next.sessionId, next.status, JSON.stringify(next), next.id)
          marked.push(next)
        }
        return marked
      }),
    )
  }

  routineDeliver({
    runId,
    delivery,
  }: RoutineCalls['deliver']['params']): RoutineCalls['deliver']['result'] {
    return this.must((sql, db) =>
      this.transaction(db, () => {
        const row = sql.runJson.get(runId) as { json: string } | undefined
        const run = row ? this.runOf(row.json) : null
        if (!run) return null
        const next: RoutineRun = { ...run, delivery }
        sql.updateRun.run(next.sessionId, next.status, JSON.stringify(next), next.id)
        return next
      }),
    )
  }

  routineRemove({ routineId }: RoutineCalls['remove']['params']): null {
    this.guard((sql, db) => {
      this.transaction(db, () => sql.deleteRoutineRuns.run(routineId))
      // 限制单次增量回收页数，防止批量删除会话时全库搬页阻塞 writer worker。
      db.exec('PRAGMA incremental_vacuum(200)')
    }, undefined)
    return null
  }

  /** One routine call, for the worker's `routine` op. */
  routine(call: RoutineCall): unknown {
    switch (call.name) {
      case 'put':
        return this.routinePut(call.params)
      case 'page':
        return this.routinePage(call.params)
      case 'stats':
        return this.routineStats(call.params)
      case 'beyond':
        return this.routineBeyond(call.params)
      case 'active':
        return this.routineActive()
      case 'clearSession':
        return this.routineClearSession(call.params)
      case 'markSeen':
        return this.routineMarkSeen(call.params)
      case 'deliver':
        return this.routineDeliver(call.params)
      case 'remove':
        return this.routineRemove(call.params)
    }
  }

  // Workflow tasks.

  taskPut({ task }: TaskCalls['put']['params']): null {
    this.must((sql) =>
      sql.putTask.run(task.id, task.projectPath, task.status, task.updatedAt, JSON.stringify(task)),
    )
    return null
  }

  /** Every task that reads, oldest change first; one that does not is logged and left out. */
  taskAll(): TaskCalls['all']['result'] {
    return this.guard((sql) => {
      const rows = sql.allTasks.all() as { task_id: string; json: string }[]
      const tasks: TaskCalls['all']['result'] = []
      for (const row of rows) {
        let value: unknown = null
        try {
          value = JSON.parse(row.json)
        } catch {
          // Logged below as not reading.
        }
        const task = taskRecordOf(value)
        if (task) tasks.push(task)
        else
          this.log('warn', `The workflow task ${String(row.task_id)} does not read and is left out`)
      }
      return tasks
    }, [])
  }

  taskRemove({ taskId }: TaskCalls['remove']['params']): null {
    this.guard((sql) => sql.deleteTask.run(taskId), undefined)
    return null
  }

  /** One task call, for the worker's `task` op. */
  task(call: TaskCall): unknown {
    switch (call.name) {
      case 'put':
        return this.taskPut(call.params)
      case 'all':
        return this.taskAll()
      case 'remove':
        return this.taskRemove(call.params)
    }
  }

  // PR AutoFix watches.

  private mapAutoFixRow(row: Record<string, SQLOutputValue>): AutoFixWatch {
    const rawPhase = String(row.phase)
    const phase: AutoFixPhase = (AUTOFIX_PHASES as readonly string[]).includes(rawPhase)
      ? (rawPhase as AutoFixPhase)
      : 'idle'
    return {
      prUrl: String(row.pr_url),
      projectPath: String(row.project_path),
      owner: String(row.owner),
      repo: String(row.repo),
      number: Number(row.number),
      headBranch: String(row.head_branch),
      baseBranch: String(row.base_branch),
      phase,
      lastHeadSha: row.last_head_sha == null ? null : String(row.last_head_sha),
      lastReviewId: row.last_review_id == null ? null : String(row.last_review_id),
      lastTriggerDigest: row.last_trigger_digest == null ? null : String(row.last_trigger_digest),
      pushedSha: row.pushed_sha == null ? null : String(row.pushed_sha),
      failCount: Number(row.fail_count ?? 0),
      attemptCount: Number(row.attempt_count ?? 0),
      haltReason: row.halt_reason == null ? null : String(row.halt_reason),
      summary: row.summary == null ? null : String(row.summary),
      sessionId: row.session_id == null ? null : String(row.session_id),
      worktreeIsolated: Number(row.worktree_isolated ?? 0) !== 0,
      updatedAt: Number(row.updated_at),
    }
  }

  autofixPut({ watch }: AutoFixCalls['put']['params']): null {
    this.must((sql) =>
      sql.putAutoFixWatch.run(
        watch.prUrl,
        watch.projectPath,
        watch.owner,
        watch.repo,
        watch.number,
        watch.headBranch,
        watch.baseBranch,
        watch.phase,
        watch.lastHeadSha,
        watch.lastReviewId,
        watch.lastTriggerDigest,
        watch.pushedSha,
        watch.failCount,
        watch.attemptCount,
        watch.haltReason,
        watch.summary,
        watch.sessionId,
        watch.worktreeIsolated ? 1 : 0,
        watch.updatedAt,
      ),
    )
    return null
  }

  autofixGet({ prUrl }: AutoFixCalls['get']['params']): AutoFixCalls['get']['result'] {
    return this.guard((sql) => {
      const row = sql.getAutoFixWatch.get(prUrl) as Record<string, SQLOutputValue> | undefined
      return row ? this.mapAutoFixRow(row) : null
    }, null)
  }

  autofixAll(): AutoFixCalls['all']['result'] {
    return this.guard((sql) => {
      const rows = sql.allAutoFixWatches.all() as Record<string, SQLOutputValue>[]
      return rows.map((row) => this.mapAutoFixRow(row))
    }, [])
  }

  autofixActive(): AutoFixCalls['active']['result'] {
    return this.guard((sql) => {
      const rows = sql.activeAutoFixWatches.all() as Record<string, SQLOutputValue>[]
      return rows.map((row) => this.mapAutoFixRow(row))
    }, [])
  }

  autofixRemove({ prUrl }: AutoFixCalls['remove']['params']): null {
    this.guard((sql) => sql.deleteAutoFixWatch.run(prUrl), undefined)
    return null
  }

  /** One AutoFix watch call, for the worker's `autofix` op. */
  autofix(call: AutoFixCall): unknown {
    switch (call.name) {
      case 'put':
        return this.autofixPut(call.params)
      case 'get':
        return this.autofixGet(call.params)
      case 'all':
        return this.autofixAll()
      case 'active':
        return this.autofixActive()
      case 'remove':
        return this.autofixRemove(call.params)
    }
  }

  /** Whether the database is open and accepts writes (writer connection only). */
  isWritable(): boolean {
    return this.db !== null && !this.reader
  }

  /** Reads a persisted background maintenance record by key, or null if absent. */
  maintenanceGet(key: string): { value: string; updatedAt: number } | null {
    return this.guard((sql) => {
      const row = sql.getMaintenance.get(key)
      if (!row || typeof row.value !== 'string') return null
      return { value: row.value, updatedAt: Number(row.updated_at ?? 0) }
    }, null)
  }

  /** Persists a background maintenance record by key (writer connection only). */
  maintenanceSet(key: string, value: string): void {
    if (this.reader) return
    this.guard((sql) => {
      sql.putMaintenance.run(key, value, this.now())
    }, undefined)
  }

  /** Deletes a background maintenance record by key (writer connection only). */
  maintenanceDelete(key: string): void {
    if (this.reader) return
    this.guard((sql) => {
      sql.deleteMaintenance.run(key)
    }, undefined)
  }

  /** Lists up to `limit` stored session ids in ascending order, optionally strictly after a cursor. */
  nextSessionIds(afterSessionId: string | null, limit: number): string[] {
    const count = Math.max(1, Math.floor(limit))
    return this.guard((sql) => {
      const rows =
        afterSessionId === null
          ? sql.firstSessions.all(count)
          : sql.sessionsAfter.all(afterSessionId, count)
      return rows.map((row) => String(row.session_id))
    }, [])
  }

  /**
   * Scans up to `limit` large or compressed tool entries for one session after `afterPos`,
   * transforms eligible payloads in a single transaction, and optionally persists the updated
   * `maintenance_state` cursor atomically alongside the compacted rows.
   */
  compactToolDiffBatch(
    sessionId: string,
    afterPos: number,
    limit: number,
    minBytes: number,
    transform: (decodedJson: string) => string | null,
    saveMaintenance?: (result: DiffCompactionBatchResult) => { key: string; value: string } | null,
  ): DiffCompactionBatchResult {
    const empty: DiffCompactionBatchResult = {
      scanned: 0,
      compacted: 0,
      lastPos: null,
      doneSession: true,
      rawBytesSaved: 0,
      storedBytesSaved: 0,
    }
    if (this.reader) return empty
    const batchLimit = Math.max(1, Math.floor(limit))
    const thresholdBytes = Math.max(0, Math.floor(minBytes))
    return this.guard(
      (sql, db) =>
        this.transaction(db, () => {
          const rows = sql.largeToolEntries.all(sessionId, afterPos, thresholdBytes, batchLimit)
          let compacted = 0
          let rawBytesSaved = 0
          let storedBytesSaved = 0
          let lastPos: number | null = null

          for (const row of rows) {
            const pos = Number(row.pos)
            lastPos = pos
            const storedBefore = typeof row.json === 'string' ? row.json : null
            if (storedBefore === null) continue
            const decodedBefore = decodeStoredEntryJson(storedBefore)
            if (decodedBefore === null) continue
            const decodedAfter = transform(decodedBefore)
            if (decodedAfter === null) continue
            let parsedAfter: unknown
            try {
              parsedAfter = JSON.parse(decodedAfter)
            } catch {
              continue
            }
            if (
              typeof parsedAfter !== 'object' ||
              parsedAfter === null ||
              Array.isArray(parsedAfter)
            ) {
              continue
            }
            const storedAfter = encodeStoredEntryJson(
              parsedAfter as Record<string, unknown>,
              decodedAfter,
            )
            if (
              storedAfter.length >= storedBefore.length &&
              decodedAfter.length >= decodedBefore.length
            ) {
              continue
            }
            const changed = sql.updateEntryExact.run(storedAfter, sessionId, pos, storedBefore)
            if (Number(changed.changes ?? 0) > 0) {
              compacted++
              rawBytesSaved += Math.max(0, decodedBefore.length - decodedAfter.length)
              storedBytesSaved += Math.max(0, storedBefore.length - storedAfter.length)
            }
          }

          const result: DiffCompactionBatchResult = {
            scanned: rows.length,
            compacted,
            lastPos,
            doneSession: rows.length < batchLimit,
            rawBytesSaved,
            storedBytesSaved,
          }
          const maintenance = saveMaintenance?.(result)
          if (maintenance) {
            sql.putMaintenance.run(maintenance.key, maintenance.value, this.now())
          }
          return result
        }),
      empty,
    )
  }

  /**
   * Scans up to `limit` legacy uncompressed rows of one compressible `kind` (`tool`, `thought`,
   * or `agent`) for `sessionId` after `afterPos`, backfilling `KTGZ:` compression while preserving
   * `isCompressibleEntry()`, `!hasStoredBlobRef()`, `COMPRESS_ENTRY_MIN_CHARS`, and the `< 85%`
   * ratio guard, and optionally persists the updated `maintenance_state` cursor atomically.
   */
  backfillKtgzBatch(
    sessionId: string,
    kind: CompressibleEntryKind,
    afterPos: number,
    limit: number,
    saveMaintenance?: (result: KtgzBackfillBatchResult) => { key: string; value: string } | null,
  ): KtgzBackfillBatchResult {
    const empty: KtgzBackfillBatchResult = {
      scanned: 0,
      compressed: 0,
      lastPos: null,
      doneKind: true,
      storedBytesSaved: 0,
    }
    if (this.reader) return empty
    const batchLimit = Math.max(1, Math.floor(limit))
    return this.guard(
      (sql, db) =>
        this.transaction(db, () => {
          const rows = sql.uncompressedEntries.all(
            sessionId,
            kind,
            afterPos,
            COMPRESS_ENTRY_MIN_CHARS,
            batchLimit,
          )
          let compressed = 0
          let storedBytesSaved = 0
          let lastPos: number | null = null

          for (const row of rows) {
            const pos = Number(row.pos)
            lastPos = pos
            const storedBefore = typeof row.json === 'string' ? row.json : null
            if (storedBefore === null || storedBefore.startsWith(ENTRY_GZIP_PREFIX)) continue
            let parsed: unknown
            try {
              parsed = JSON.parse(storedBefore)
            } catch {
              continue
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
            const entry = parsed as Record<string, unknown>
            if (!isCompressibleEntry(entry) || hasStoredBlobRef(entry)) continue
            const storedAfter = encodeStoredEntryJson(entry, storedBefore, false)
            if (storedAfter === storedBefore || storedAfter.length >= storedBefore.length) {
              continue
            }
            const changed = sql.updateEntryExact.run(storedAfter, sessionId, pos, storedBefore)
            if (Number(changed.changes ?? 0) > 0) {
              compressed++
              storedBytesSaved += storedBefore.length - storedAfter.length
            }
          }

          const result: KtgzBackfillBatchResult = {
            scanned: rows.length,
            compressed,
            lastPos,
            doneKind: rows.length < batchLimit,
            storedBytesSaved,
          }
          const maintenance = saveMaintenance?.(result)
          if (maintenance) {
            sql.putMaintenance.run(maintenance.key, maintenance.value, this.now())
          }
          return result
        }),
      empty,
    )
  }

  /**
   * Reclaims up to `pages` freelist pages incrementally when `auto_vacuum = INCREMENTAL` (2),
   * returning the auto_vacuum mode and freelist counts before and after.
   */
  reclaimPages(pages = 500): ReclaimPagesResult {
    const noop: ReclaimPagesResult = { autoVacuum: 0, before: 0, after: 0 }
    if (this.reader) return noop
    return this.guard((_sql, db) => {
      const autoVacuum = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0)
      const before = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0)
      if (autoVacuum !== 2 || before <= 0) return { autoVacuum, before, after: before }
      const count = Math.max(1, Math.floor(pages))
      db.exec(`PRAGMA incremental_vacuum(${count})`)
      const after = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0)
      return { autoVacuum, before, after }
    }, noop)
  }

  /** Runs a non-blocking passive WAL checkpoint so reclaimed pages can truncate on disk. */
  checkpointPassive(): void {
    if (this.reader) return
    this.guard((_sql, db) => {
      db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    }, undefined)
  }

  /** Folds the WAL into the file once it is over `minBytes`; false when a reader is in the way. */
  foldWal(minBytes?: number): boolean {
    if (this.reader) return true
    return this.guard((_sql, db) => foldWal(db, this.file, minBytes), true)
  }

  close(checkpoint = true): void {
    const db = this.db
    this.db = null
    this.sql = null
    if (!db) return
    try {
      if (checkpoint && !this.reader) foldWalToClose(db)
    } catch (error) {
      this.log('warn', `Could not fold the thread database's WAL: ${(error as Error).message}`)
    }
    db.close()
  }
}
