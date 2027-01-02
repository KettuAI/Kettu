// Per-session Antigravity (`agy`) app_data_dir resolution.
//
// `agy acp` runs with `--app-data-dir antigravity-cli` by default. Its `session/list` lists both
// CLI sessions (`app_data_dir = 'antigravity-cli'`) and IDE sessions (`app_data_dir = 'antigravity'`)
// via fallback import directories, while `session/load` (`LoadTrajectory`) only checks the active
// app_data_dir and silently resolves with 0 replayed message updates for trajectories living in
// another store. Resolving which app_data_dir owns a session lets Kettu spawn that session's worker
// with `--app-data-dir <dir>` without changing new sessions away from the default CLI store.

import { statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { ListedSession } from '../connection'
import { parsePbtxtTitle } from './agy-proto'
import { withAgySqliteReadOnly } from './agy-sqlite'

export const DEFAULT_AGY_APP_DATA_DIR = 'antigravity-cli'
export const IDE_AGY_APP_DATA_DIR = 'antigravity'
export const AGY_IDE_APP_DATA_DIR = 'antigravity-ide'
export const AGY_IDEA_APP_DATA_DIR = 'antigravity-idea'
/** Antigravity 各端默认数据目录，按 CLI → 桌面端 → IDE → JetBrains 顺序探测。 */
export const AGY_APP_DATA_DIRS = [
  DEFAULT_AGY_APP_DATA_DIR,
  IDE_AGY_APP_DATA_DIR,
  AGY_IDE_APP_DATA_DIR,
  AGY_IDEA_APP_DATA_DIR,
] as const
export const AGY_APP_DATA_DIR_FLAG = '--app-data-dir'

/**
 * Where the session router advertises supported value flags in `initialize._meta` (as `string[]`)
 * and where `session/load`, `session/resume`, `session/fork`, or `session/list` request per-request
 * flag values (as `Record<string, string>`).
 */
export const SESSION_ARGS_META = 'sh.kettu/session-args'
/** Set in `initialize._meta` when the router's `--help` probe for value flags failed transiently. */
export const SESSION_ARGS_PENDING_META = 'sh.kettu/session-args-pending'

/** Single safe path segment for a session id (no separators, no `.` or `..`). */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** Single safe directory name for an agy `--app-data-dir` value (no path traversal or whitespace). */
const SAFE_APP_DATA_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TRAJECTORY_EXTENSIONS = ['.db', '.pb'] as const
const TRAJECTORY_FILE_RE = /\.(?:db|pb)$/i
const AGY_MULTI_STORE_CURSOR_PREFIX = 'kettu:agy-stores:v1:'

export interface AgyConversationMeta {
  appDataDir: string | null
  stepCount: number | null
}

/** Whether `value` is a safe single path segment for an agy session id. */
export function isSafeAgySessionId(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && SAFE_SESSION_ID.test(value)
}

/** Whether `value` is a safe single directory name for `--app-data-dir`. */
export function isSafeAgyAppDataDir(value: unknown): value is string {
  return (
    typeof value === 'string' && value !== '.' && value !== '..' && SAFE_APP_DATA_DIR.test(value)
  )
}

/**
 * Whether `initialize._meta` (or a router capability update) advertises `flag` as a supported
 * value flag, or marks it pending after a transient `--help` probe timeout.
 */
export function offersSessionArg(meta: unknown, flag: string): boolean {
  const record = meta as Record<string, unknown> | null | undefined
  const listed = record?.[SESSION_ARGS_META]
  if (Array.isArray(listed) && listed.includes(flag)) return true
  const pending = record?.[SESSION_ARGS_PENDING_META]
  return Array.isArray(pending) && pending.includes(flag)
}

/** The `.gemini` root under `home`, using platform-appropriate path semantics when given. */
export function agyGeminiDir(home = os.homedir(), platform?: Platform): string {
  const paths = platform === 'win32' ? path.win32 : platform ? path.posix : path
  return paths.join(home, '.gemini')
}

/** Path to agy's `conversation_summaries.db` for a given `home` and `appDataDir`. */
export function agySummariesDbFile(
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string {
  const dir = isSafeAgyAppDataDir(appDataDir) ? appDataDir : DEFAULT_AGY_APP_DATA_DIR
  return path.join(home, '.gemini', dir, 'conversation_summaries.db')
}

function trajectoryPaths(sessionId: string, appDataDir: string, geminiDir: string): string[] {
  if (!isSafeAgySessionId(sessionId) || !isSafeAgyAppDataDir(appDataDir)) return []
  const dir = path.join(geminiDir, appDataDir, 'conversations')
  return TRAJECTORY_EXTENSIONS.map((ext) => path.join(dir, `${sessionId}${ext}`))
}

/** Whether a `.db` or legacy `.pb` trajectory file exists for `sessionId` under `appDataDir`. */
export async function hasAgyTrajectory(
  sessionId: string,
  appDataDir: string,
  home = os.homedir(),
): Promise<boolean> {
  const candidates = trajectoryPaths(sessionId, appDataDir, agyGeminiDir(home))
  for (const file of candidates) {
    try {
      if ((await stat(file)).isFile()) return true
    } catch {
      // Missing or unreadable candidate; check the next extension.
    }
  }
  return false
}

export async function hasAgyTrajectoryInGeminiDir(
  sessionId: string,
  appDataDir: string,
  geminiDir: string,
): Promise<boolean> {
  const candidates = trajectoryPaths(sessionId, appDataDir, geminiDir)
  for (const file of candidates) {
    try {
      if ((await stat(file)).isFile()) return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return false
}

/** Synchronous variant of `hasAgyTrajectory` for synchronous path lookups. */
export function hasAgyTrajectorySync(
  sessionId: string,
  appDataDir: string,
  home = os.homedir(),
): boolean {
  const candidates = trajectoryPaths(sessionId, appDataDir, agyGeminiDir(home))
  for (const file of candidates) {
    try {
      if (statSync(file).isFile()) return true
    } catch {
      // Missing or unreadable candidate; check the next extension.
    }
  }
  return false
}

function parseMetaRow(row: Record<string, unknown> | undefined): AgyConversationMeta | null {
  if (!row) return null
  const rawDir = typeof row.app_data_dir === 'string' ? row.app_data_dir.trim() : ''
  const appDataDir = isSafeAgyAppDataDir(rawDir) ? rawDir : null
  const rawSteps = row.step_count
  const stepCount =
    typeof rawSteps === 'number' && Number.isFinite(rawSteps) && rawSteps >= 0
      ? rawSteps
      : typeof rawSteps === 'bigint' && rawSteps >= 0n
        ? Number(rawSteps)
        : null
  return { appDataDir, stepCount }
}

/** 返回指定会话在本地磁盘上的 SQLite 轨迹文件路径；ID 或目录非法时返回 null。 */
export function agyConversationDbFile(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string | null {
  if (!isSafeAgySessionId(sessionId) || !isSafeAgyAppDataDir(appDataDir)) return null
  return path.join(home, '.gemini', appDataDir, 'conversations', `${sessionId}.db`)
}

/** 读取 `annotations/<sessionId>.pbtxt` 中记录的会话标题，不存在或解析失败时返回 null。 */
export async function readAgyAnnotationTitle(
  sessionId: string,
  home = os.homedir(),
  appDataDir?: string,
): Promise<string | null> {
  if (!isSafeAgySessionId(sessionId)) return null
  const dirs = appDataDir && isSafeAgyAppDataDir(appDataDir) ? [appDataDir] : [...AGY_APP_DATA_DIRS]
  for (const dir of dirs) {
    const file = path.join(home, '.gemini', dir, 'annotations', `${sessionId}.pbtxt`)
    try {
      const title = parsePbtxtTitle(await readFile(file, 'utf8'))
      if (title) return title
    } catch {
      // 文件不存在或不可读时继续尝试下一个目录。
    }
  }
  return null
}

/**
 * Reads `app_data_dir` and `step_count` for `sessionId` from agy's summary database
 * (`<home>/.gemini/<appDataDir>/conversation_summaries.db`) in read-only mode.
 * Returns null when the file, table, column, or row is absent or unreadable.
 */
export async function readAgyConversationMeta(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<AgyConversationMeta | null> {
  return readAgyConversationMetaInGeminiDir(sessionId, agyGeminiDir(home), appDataDir)
}

async function readAgyConversationMetaInGeminiDir(
  sessionId: string,
  geminiDir: string,
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<AgyConversationMeta | null> {
  if (!isSafeAgySessionId(sessionId) || !isSafeAgyAppDataDir(appDataDir)) return null
  const file = path.join(geminiDir, appDataDir, 'conversation_summaries.db')
  try {
    return await withAgySqliteReadOnly(file, (db) => {
      const row = db
        .prepare(
          'SELECT app_data_dir, step_count FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
        )
        .get(sessionId) as Record<string, unknown> | undefined
      return parseMetaRow(row)
    })
  } catch {
    return null
  }
}

/**
 * Resolves which `app_data_dir` owns an existing Antigravity session under `<home>/.gemini`.
 *
 * Precedence:
 * 1. Query `<home>/.gemini/antigravity-cli/conversation_summaries.db` for `app_data_dir`.
 * 2. Verify trajectory file presence (`.db` / `.pb`) under `<home>/.gemini/<appDataDir>/conversations/`.
 *    If the DB row points to a store without the trajectory file, check the fallback stores
 *    (`antigravity-cli`, `antigravity`, `antigravity-ide`, `antigravity-idea`) on disk before trusting the DB value.
 * 3. When the CLI DB is absent, locked, or has no row for the session, check trajectory presence
 *    across known product stores on disk, then fall back to non-default summary databases.
 */
export async function resolveAgyAppDataDir(
  sessionId: string,
  home = os.homedir(),
): Promise<string | null> {
  return resolveAgyAppDataDirInGeminiDir(sessionId, agyGeminiDir(home))
}

/** Resolves the store under the actual `--gemini-dir`, which need not be named `.gemini`. */
export async function resolveAgyAppDataDirInGeminiDir(
  sessionId: string,
  geminiDir: string,
): Promise<string | null> {
  if (!isSafeAgySessionId(sessionId)) return null
  let discoveryError: unknown
  const hasTrajectory = async (appDataDir: string): Promise<boolean> => {
    try {
      return await hasAgyTrajectoryInGeminiDir(sessionId, appDataDir, geminiDir)
    } catch (error) {
      discoveryError ??= error
      return false
    }
  }
  const meta = await readAgyConversationMetaInGeminiDir(sessionId, geminiDir)
  const fromDb = meta?.appDataDir ?? null
  if (fromDb !== null && (await hasTrajectory(fromDb))) return fromDb
  for (const candidate of AGY_APP_DATA_DIRS) {
    if (candidate !== fromDb && (await hasTrajectory(candidate))) return candidate
  }
  if (fromDb !== null) return fromDb
  for (const candidate of AGY_APP_DATA_DIRS) {
    if (candidate === DEFAULT_AGY_APP_DATA_DIR) continue
    const candidateMeta = await readAgyConversationMetaInGeminiDir(sessionId, geminiDir, candidate)
    if (candidateMeta !== null) return candidateMeta.appDataDir ?? candidate
  }
  if (discoveryError) throw discoveryError
  return null
}

/**
 * Synchronous filesystem check for an existing session's `app_data_dir`, used by synchronous path
 * lookups such as `AgentFiles.folder` without opening SQLite on the hot path.
 */
export function resolveAgyAppDataDirSync(sessionId: string, home = os.homedir()): string | null {
  if (!isSafeAgySessionId(sessionId)) return null
  for (const candidate of AGY_APP_DATA_DIRS) {
    if (hasAgyTrajectorySync(sessionId, candidate, home)) return candidate
  }
  return null
}

/**
 * Returns the non-default `--app-data-dir` value to pass when opening/resuming `sessionId`, or
 * `null` when `agy acp`'s default (`antigravity-cli`) should be used.
 */
export async function agyAppDataDirOverride(
  sessionId: string,
  home = os.homedir(),
): Promise<string | null> {
  const resolved = await resolveAgyAppDataDir(sessionId, home)
  if (resolved === null || resolved === DEFAULT_AGY_APP_DATA_DIR) return null
  return isSafeAgyAppDataDir(resolved) ? resolved : null
}

/**
 * Whether `<home>/.gemini/<appDataDir>` appears to hold conversations on disk
 * (at least one `.db`/`.pb` trajectory under `conversations/` or rows in `conversation_summaries.db`).
 */
export async function hasAgyStoreConversations(
  appDataDir: string,
  home = os.homedir(),
): Promise<boolean> {
  if (!isSafeAgyAppDataDir(appDataDir)) return false
  const conversationsDir = path.join(home, '.gemini', appDataDir, 'conversations')
  try {
    const entries = await readdir(conversationsDir, { withFileTypes: true })
    if (
      entries.some(
        (entry) =>
          (entry.isFile() || entry.isSymbolicLink()) && TRAJECTORY_FILE_RE.test(entry.name),
      )
    ) {
      return true
    }
  } catch {
    // Missing or unreadable conversations directory; fall through to summary DB check.
  }
  const summaryFile = agySummariesDbFile(home, appDataDir)
  let info
  try {
    info = await stat(summaryFile)
  } catch {
    return false
  }
  if (!info.isFile() || info.size === 0) return false
  try {
    const hasRows = await withAgySqliteReadOnly(summaryFile, (db) => {
      const row = db.prepare('SELECT 1 FROM conversation_summaries LIMIT 1').get()
      return row !== undefined
    })
    // Fail safe when SQLite is temporarily unready (e.g. active journal) so sessions are not hidden.
    return hasRows !== false
  } catch {
    // Fail safe when the summary DB is locked or uses a newer schema.
    return true
  }
}

/**
 * Lists non-default Antigravity app data directories under `<home>/.gemini` that exist on disk
 * and contain conversations, in `AGY_APP_DATA_DIRS` order.
 */
export async function listPresentAgyExtraAppDataDirs(home = os.homedir()): Promise<string[]> {
  const extras = AGY_APP_DATA_DIRS.filter((dir) => dir !== DEFAULT_AGY_APP_DATA_DIR)
  const checks = await Promise.all(
    extras.map(async (dir) => ((await hasAgyStoreConversations(dir, home)) ? dir : null)),
  )
  return checks.filter((dir) => dir !== null)
}

export interface AgyStoreListPage {
  sessions: ListedSession[]
  nextCursor: string | null
}

export interface MergedAgySessions {
  sessions: ListedSession[]
  nextCursor: string | null
  /** Resolved owning app_data_dir per listed sessionId. */
  appDataDirs: Map<string, string>
}

/** Encodes per-store continuation cursors into an opaque multi-store pagination token. */
export function encodeAgyStoreCursor(cursors: Readonly<Record<string, string>>): string | null {
  const clean: Record<string, string> = {}
  for (const [store, value] of Object.entries(cursors)) {
    if (isSafeAgyAppDataDir(store) && typeof value === 'string' && value !== '') {
      clean[store] = value
    }
  }
  if (Object.keys(clean).length === 0) return null
  return `${AGY_MULTI_STORE_CURSOR_PREFIX}${Buffer.from(JSON.stringify(clean), 'utf8').toString('base64url')}`
}

/** Decodes an opaque multi-store cursor into `[appDataDir, cursor]` pairs, or null if not composite. */
export function decodeAgyStoreCursor(cursor: string | null): Array<[string, string]> | null {
  if (!cursor || !cursor.startsWith(AGY_MULTI_STORE_CURSOR_PREFIX)) return null
  try {
    const raw = Buffer.from(
      cursor.slice(AGY_MULTI_STORE_CURSOR_PREFIX.length),
      'base64url',
    ).toString('utf8')
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const entries: Array<[string, string]> = []
    for (const [store, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isSafeAgyAppDataDir(store) && typeof value === 'string' && value !== '') {
        entries.push([store, value])
      }
    }
    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}

interface StoreCandidate {
  store: string
  session: ListedSession
  order: number
}

function timestampOf(value: string | null | undefined): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function hasNonEmptyText(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

/** Returns negative when `a` should be preferred over `b` for the same session ID. */
function compareStoreCandidates(
  a: StoreCandidate,
  b: StoreCandidate,
  owner: string | null,
): number {
  if (owner !== null) {
    const aOwner = a.store === owner
    const bOwner = b.store === owner
    if (aOwner !== bOwner) return aOwner ? -1 : 1
  }
  const aTime = timestampOf(a.session.updatedAt)
  const bTime = timestampOf(b.session.updatedAt)
  if (aTime !== null && bTime !== null && aTime !== bTime) return bTime - aTime
  if (aTime !== null && bTime === null) return -1
  if (aTime === null && bTime !== null) return 1

  const aTitle = hasNonEmptyText(a.session.title)
  const bTitle = hasNonEmptyText(b.session.title)
  if (aTitle !== bTitle) return aTitle ? -1 : 1

  const aCwd = hasNonEmptyText(a.session.cwd)
  const bCwd = hasNonEmptyText(b.session.cwd)
  if (aCwd !== bCwd) return aCwd ? -1 : 1

  return a.order - b.order
}

function mergeDuplicateCandidates(
  candidates: readonly StoreCandidate[],
  owner: string | null,
): { session: ListedSession; appDataDir: string; order: number } {
  const ranked = [...candidates].sort((a, b) => compareStoreCandidates(a, b, owner))
  const winner = ranked[0]!
  let title = winner.session.title
  let updatedAt = winner.session.updatedAt
  let cwd = winner.session.cwd
  for (const fallback of ranked.slice(1)) {
    if (!hasNonEmptyText(title) && hasNonEmptyText(fallback.session.title)) {
      title = fallback.session.title
    }
    if (timestampOf(updatedAt) === null && timestampOf(fallback.session.updatedAt) !== null) {
      updatedAt = fallback.session.updatedAt
    }
    if (!hasNonEmptyText(cwd) && hasNonEmptyText(fallback.session.cwd)) {
      cwd = fallback.session.cwd
    }
  }
  const appDataDir = owner ?? winner.store
  return {
    session: {
      sessionId: winner.session.sessionId,
      title,
      updatedAt,
      cwd,
    },
    appDataDir,
    order: winner.order,
  }
}

/**
 * Lists Antigravity sessions across the default `antigravity-cli` store and any non-default
 * `AGY_APP_DATA_DIRS` stores present with conversations on disk.
 *
 * Uses a single-store fast path when no extra stores exist on disk. When probing multiple stores,
 * merges and deduplicates by session ID (preferring the owning app data dir, then freshest
 * metadata), sorts newest-first, preserves independent per-store cursors, and survives partial
 * store failures while re-throwing when every probed store fails.
 */
export async function listAgySessionsAcrossStores(options: {
  cursor: string | null
  home?: string
  extraAppDataDirs?: () => Promise<readonly string[]>
  resolveOwner?: (sessionId: string) => Promise<string | null>
  fetchStore: (appDataDir: string, cursor: string | null) => Promise<AgyStoreListPage>
  onStoreError?: (appDataDir: string, error: unknown) => void
}): Promise<MergedAgySessions> {
  let targets: Array<{ store: string; cursor: string | null }>
  if (options.cursor !== null) {
    const decoded = decodeAgyStoreCursor(options.cursor)
    if (!decoded) {
      const page = await options.fetchStore(DEFAULT_AGY_APP_DATA_DIR, options.cursor)
      return { sessions: page.sessions, nextCursor: page.nextCursor, appDataDirs: new Map() }
    }
    targets = decoded.map(([store, cursor]) => ({ store, cursor }))
  } else {
    const rawExtras = options.extraAppDataDirs
      ? await options.extraAppDataDirs()
      : await listPresentAgyExtraAppDataDirs(options.home)
    const extras: string[] = []
    const seen = new Set<string>([DEFAULT_AGY_APP_DATA_DIR])
    for (const dir of rawExtras) {
      if (!isSafeAgyAppDataDir(dir) || seen.has(dir)) continue
      seen.add(dir)
      extras.push(dir)
    }
    if (extras.length === 0) {
      const page = await options.fetchStore(DEFAULT_AGY_APP_DATA_DIR, null)
      return { sessions: page.sessions, nextCursor: page.nextCursor, appDataDirs: new Map() }
    }
    targets = [
      { store: DEFAULT_AGY_APP_DATA_DIR, cursor: null },
      ...extras.map((store) => ({ store, cursor: null })),
    ]
  }

  const settled = await Promise.allSettled(
    targets.map(async (target) => ({
      store: target.store,
      requestedCursor: target.cursor,
      page: await options.fetchStore(target.store, target.cursor),
    })),
  )

  const succeeded: Array<{
    store: string
    requestedCursor: string | null
    page: AgyStoreListPage
  }> = []
  const failures: Array<{ store: string; error: unknown }> = []
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i]!
    if (outcome.status === 'fulfilled') {
      succeeded.push(outcome.value)
    } else {
      failures.push({ store: targets[i]!.store, error: outcome.reason })
    }
  }
  if (succeeded.length === 0) {
    const primary = failures.find((item) => item.store === DEFAULT_AGY_APP_DATA_DIR) ?? failures[0]!
    throw primary.error
  }
  for (const failure of failures) {
    options.onStoreError?.(failure.store, failure.error)
  }

  const nextCursors: Record<string, string> = {}
  for (const item of succeeded) {
    const next = item.page.nextCursor
    if (next !== null && next !== '' && next !== item.requestedCursor) {
      nextCursors[item.store] = next
    }
  }

  const byId = new Map<string, StoreCandidate[]>()
  let order = 0
  for (const item of succeeded) {
    for (const session of item.page.sessions) {
      const candidate: StoreCandidate = { store: item.store, session, order: order++ }
      const existing = byId.get(session.sessionId)
      if (existing) existing.push(candidate)
      else byId.set(session.sessionId, [candidate])
    }
  }

  const merged: Array<{ session: ListedSession; order: number }> = []
  const appDataDirs = new Map<string, string>()
  for (const [sessionId, candidates] of byId) {
    if (candidates.length === 1) {
      const only = candidates[0]!
      appDataDirs.set(sessionId, only.store)
      merged.push({ session: only.session, order: only.order })
      continue
    }
    const distinctStores = new Set(candidates.map((c) => c.store))
    let owner: string | null = null
    if (distinctStores.size > 1) {
      const rawOwner = options.resolveOwner
        ? await options.resolveOwner(sessionId).catch(() => null)
        : await resolveAgyAppDataDir(sessionId, options.home).catch(() => null)
      if (rawOwner !== null && isSafeAgyAppDataDir(rawOwner)) owner = rawOwner
    }
    const resolved = mergeDuplicateCandidates(candidates, owner)
    appDataDirs.set(sessionId, resolved.appDataDir)
    merged.push({ session: resolved.session, order: resolved.order })
  }

  if (targets.length > 1) {
    merged.sort((a, b) => {
      const aTime = timestampOf(a.session.updatedAt)
      const bTime = timestampOf(b.session.updatedAt)
      if (aTime !== null && bTime !== null && aTime !== bTime) return bTime - aTime
      if (aTime !== null && bTime === null) return -1
      if (aTime === null && bTime !== null) return 1
      return a.order - b.order
    })
  }

  return {
    sessions: merged.map((entry) => entry.session),
    nextCursor: encodeAgyStoreCursor(nextCursors),
    appDataDirs,
  }
}
