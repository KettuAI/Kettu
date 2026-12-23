import type { Project } from '@shared/agent-host'
import { HARNESS_IDS, type HarnessId } from '@shared/agents'
import {
  parseResumeQuery,
  type DiscoveredImportProject,
  type DiscoveredImportSession,
  type SessionImportBatchItem,
  type SessionImportItemErrorCode,
  type UnreadableHistories,
} from '@shared/session-import'
import { basename, monthDay, monthDayTime } from '@renderer/lib/format'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { AGENT_NAMES } from '@renderer/stores/agents'

/** Whether the dialog shows sessions across all local folders or only the active project. */
export type ImportScope = 'all' | 'project'

/** Top-level display state for the Session Import 2.0 dialog body. */
export type ImportDialogViewState =
  'batch' | 'loading' | 'error' | 'empty' | 'search_error' | 'searching_more' | 'no_match' | 'ready'

/** One project group in the left-hand session list. */
export interface ImportProjectGroup {
  /** Normalized grouping key (`attributedProjectPath`, `cwd`, or `'__other__'`). */
  key: string
  /** Raw host path for the project, or null for sessions without a known folder. */
  path: string | null
  /** Plain display name shown in the project header (no leading folder icon). */
  name: string
  /** True when the project is already registered in Kettu's sidebar. */
  registered: boolean
  /** True when the folder exists on disk. */
  exists: boolean
  sessions: DiscoveredImportSession[]
  /** The same sessions, one row per conversation. */
  rows: ImportSessionRow[]
}

/** One conversation: its newest session, with the earlier versions folded under it. */
export interface ImportSessionRow {
  session: DiscoveredImportSession
  earlier: DiscoveredImportSession[]
}

/** One text-only Agent filter chip in Row 2 of the toolbar. */
export interface HarnessFilterChip {
  harnessId: HarnessId
  label: string
  count: number
}

/** Per-item live status during a bounded-concurrency batch import run. */
export type BatchImportItemStatus = 'pending' | 'running' | 'imported' | 'error' | 'stopped'

export interface BatchImportItemState {
  key: string
  session: DiscoveredImportSession
  /** What the host is asked for, a chosen folder included. */
  request: SessionImportBatchItem
  status: BatchImportItemStatus
  importedSessionId?: string
  importedProjectPath?: string
  error?: {
    code: SessionImportItemErrorCode
    message: string
    needsOverrideCwd?: boolean
    missingCwd?: string
  }
}

/** Inline text/code segment parsed safely from backticked preview text. */
export interface InlineCodeSegment {
  code: boolean
  text: string
}

const HARNESS_RANK = new Map<HarnessId, number>(HARNESS_IDS.map((id, index) => [id, index]))

/** Canonical row key for selection, focus, and deduplication. */
export function sessionRowKey(session: Pick<DiscoveredImportSession, 'dedupeKey'>): string {
  return session.dedupeKey
}

/** Display name for a harness ID, falling back gracefully for unknown IDs. */
export function harnessDisplayName(harnessId: HarnessId): string {
  return Object.hasOwn(AGENT_NAMES, harnessId) ? AGENT_NAMES[harnessId] : harnessId
}

/** Normalizes a folder path for equality checks across separators, host prefixes, and trailing slashes. */
export function folderKey(value: string): string {
  const raw = hostPath(value)
  const trimmed = raw.length > 1 ? raw.replace(/[\\/]+$/, '') : raw
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return trimmed.replace(/\//g, '\\').toLowerCase()
  }
  return trimmed
}

/** Whether two folder paths refer to the same directory on the same host. */
export function sameFolder(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return hostOfPath(a) === hostOfPath(b) && folderKey(a) === folderKey(b)
}

/** Whether a raw host path matches a host-scoped or raw path on `hostId`. */
export function sameHostFolder(
  rawPath: string | null | undefined,
  comparePath: string | null | undefined,
): boolean {
  if (!rawPath || !comparePath) return false
  return folderKey(rawPath) === folderKey(comparePath)
}

/** Shortens POSIX home prefixes for compact display while keeping the path recognizable. */
export function formatImportCwd(cwd: string): string {
  const raw = hostPath(cwd)
  const trimmed = raw.length > 1 ? raw.replace(/[\\/]+$/, '') : raw
  return trimmed.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
}

/**
 * Whether a discovered session can be picked for regular (non-fork, non-register) batch import.
 * Already-imported, too large, externally terminal-held, and unregistered isolated-config-dir sessions stay
 * inspectable in the preview pane (and offer Fork copy / Register / Continue with another Agent),
 * while staying excluded from regular multi-select batch import.
 */
export function isSessionPickable(
  session: Pick<
    DiscoveredImportSession,
    'imported' | 'held' | 'unregisteredConfigDir' | 'tooLarge'
  >,
): boolean {
  return !session.imported && !session.held && !session.unregisteredConfigDir && !session.tooLarge
}

/** How many histories of the shown harnesses, all when none is chosen, could not be read. */
export function countUnreadable(
  unreadable: readonly UnreadableHistories[],
  selectedHarnesses: ReadonlySet<HarnessId>,
): number {
  return unreadable
    .filter((item) => selectedHarnesses.size === 0 || selectedHarnesses.has(item.harnessId))
    .reduce((sum, item) => sum + item.count, 0)
}

/** What a row calls its session: without a title, when it began and its project. */
export function importSessionTitle(
  session: Pick<DiscoveredImportSession, 'title' | 'createdAt' | 'updatedAt'>,
  projectName: string | null,
): string {
  if (session.title) return session.title
  const at = Date.parse(session.createdAt ?? session.updatedAt ?? '')
  const parts = [Number.isFinite(at) ? monthDayTime(at) : null, projectName].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : i18n.t('common:untitledSession')
}

/** Whether a session belongs to the scoped `projectPath` (directly or via an attributed worktree). */
export function sessionMatchesProject(
  session: Pick<DiscoveredImportSession, 'attributedProjectPath' | 'cwd' | 'worktreePath'>,
  projectPath: string,
): boolean {
  return (
    sameHostFolder(session.attributedProjectPath, projectPath) ||
    sameHostFolder(session.cwd, projectPath) ||
    sameHostFolder(session.worktreePath, projectPath)
  )
}

/**
 * Filters discovered sessions by scope (`all` vs `project`) and hides already-imported sessions
 * unless the user has entered an explicit search query.
 */
export function scopeDiscoveredSessions(
  sessions: readonly DiscoveredImportSession[],
  options: {
    scope: ImportScope
    projectPath: string | null
    includeImported: boolean
  },
): DiscoveredImportSession[] {
  return sessions.filter((s) => {
    if (!options.includeImported && s.imported) return false
    if (options.scope === 'project' && options.projectPath) {
      return sessionMatchesProject(s, options.projectPath)
    }
    return true
  })
}

/** Joins two listings of one host, newest first; `fresh` wins where both have a session. */
export function mergeDiscoveredSessions(
  fresh: readonly DiscoveredImportSession[],
  known: readonly DiscoveredImportSession[],
): DiscoveredImportSession[] {
  const byKey = new Map<string, DiscoveredImportSession>()
  for (const session of [...fresh, ...known]) {
    if (!byKey.has(session.dedupeKey)) byKey.set(session.dedupeKey, session)
  }
  const updatedAt = (session: DiscoveredImportSession): number =>
    session.updatedAt ? Date.parse(session.updatedAt) : 0
  return [...byKey.values()].sort((a, b) => updatedAt(b) - updatedAt(a))
}

/**
 * Applies unified search (title, first prompt, project/folder path, branch, session ID, model,
 * harness name, or pasted CLI resume commands like `claude --resume <id>` / `codex resume <id>`).
 */
export function matchesImportSearch(session: DiscoveredImportSession, rawQuery: string): boolean {
  const trimmed = rawQuery.trim()
  if (!trimmed) return true
  const parsed = parseResumeQuery(trimmed)
  if (parsed) {
    if (parsed.harnessHint && session.harnessId !== parsed.harnessHint) return false
    const needle = parsed.sessionId.toLowerCase()
    return (
      session.acpSessionId.toLowerCase().includes(needle) ||
      (session.remoteSessionId?.toLowerCase().includes(needle) ?? false)
    )
  }
  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = [
    session.title ?? '',
    session.firstPrompt ?? '',
    session.cwd ?? '',
    session.cwd ? formatImportCwd(session.cwd) : '',
    session.attributedProjectPath ?? '',
    session.attributedProjectPath ? basename(hostPath(session.attributedProjectPath)) : '',
    session.worktreePath ?? '',
    session.worktreeBranch ?? '',
    session.acpSessionId,
    session.remoteSessionId ?? '',
    session.model ?? '',
    session.harnessId,
    harnessDisplayName(session.harnessId),
  ]
    .join('\n')
    .toLowerCase()
  return words.every((word) => haystack.includes(word))
}

/** Filters scoped sessions by search query and optional multi-select harness chip filters. */
export function filterDiscoveredSessions(
  sessions: readonly DiscoveredImportSession[],
  options: {
    query: string
    selectedHarnesses: ReadonlySet<HarnessId>
  },
): DiscoveredImportSession[] {
  const hasHarnessFilter = options.selectedHarnesses.size > 0
  const hasQuery = options.query.trim().length > 0
  if (!hasHarnessFilter && !hasQuery) return [...sessions]
  return sessions.filter((session) => {
    if (hasHarnessFilter && !options.selectedHarnesses.has(session.harnessId)) return false
    if (hasQuery && !matchesImportSearch(session, options.query)) return false
    return true
  })
}

/**
 * Folds the versions of one conversation in a folder into one row, in the order of `sessions`,
 * newest first. A row leads with the newest version given, which may itself be an earlier one.
 */
export function foldEarlierVersions(
  sessions: readonly DiscoveredImportSession[],
): ImportSessionRow[] {
  const rows: ImportSessionRow[] = []
  const byConversation = new Map<string, ImportSessionRow>()
  for (const session of sessions) {
    if (session.versionGroup === undefined) {
      rows.push({ session, earlier: [] })
      continue
    }
    const key = `${folderKey(attributedPathOf(session) ?? '')}\0${session.versionGroup}`
    const row = byConversation.get(key)
    if (row) {
      row.earlier.push(session)
      continue
    }
    const added: ImportSessionRow = { session, earlier: [] }
    byConversation.set(key, added)
    rows.push(added)
  }
  return rows
}

/**
 * Computes text-only Agent filter chips (`All N`, `Claude Code 12`, `Codex 5`, ...) sorted by
 * session count descending and then catalog order.
 */
export function computeHarnessChips(sessions: readonly DiscoveredImportSession[]): {
  total: number
  chips: HarnessFilterChip[]
} {
  const counts = new Map<HarnessId, number>()
  for (const s of sessions) {
    counts.set(s.harnessId, (counts.get(s.harnessId) ?? 0) + 1)
  }
  const chips: HarnessFilterChip[] = [...counts.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1]
      const ra = HARNESS_RANK.get(a[0]) ?? 999
      const rb = HARNESS_RANK.get(b[0]) ?? 999
      return ra - rb
    })
    .map(([harnessId, count]) => ({
      harnessId,
      label: harnessDisplayName(harnessId),
      count,
    }))
  return { total: sessions.length, chips }
}

/** Resolves the attributed project folder path for a session (main repo root preferred over cwd). */
export function attributedPathOf(
  session: Pick<DiscoveredImportSession, 'attributedProjectPath' | 'cwd'>,
): string | null {
  return session.attributedProjectPath ?? session.cwd ?? null
}

/**
 * Groups visible sessions by their attributed main project while preserving newest-first group
 * ordering and marking whether each project is already registered in the sidebar.
 */
export function groupDiscoveredByProject(
  sessions: readonly DiscoveredImportSession[],
  discoveredProjects: readonly DiscoveredImportProject[],
  registeredProjects: readonly Project[],
  hostId: string | null,
  fallbackGroupName: string,
): ImportProjectGroup[] {
  const discoveredByKey = new Map<string, DiscoveredImportProject>()
  for (const project of discoveredProjects) {
    discoveredByKey.set(folderKey(project.path), project)
  }
  const registeredByKey = new Map<string, Project>()
  for (const project of registeredProjects) {
    if (hostOfPath(project.path) !== hostId) continue
    registeredByKey.set(folderKey(project.path), project)
  }

  const groups = new Map<string, ImportProjectGroup>()
  for (const session of sessions) {
    const rawPath = attributedPathOf(session)
    const key = rawPath ? folderKey(rawPath) : '__other__'
    let group = groups.get(key)
    if (!group) {
      const reg = rawPath ? registeredByKey.get(key) : undefined
      const disc = rawPath ? discoveredByKey.get(key) : undefined
      group = {
        key,
        path: rawPath,
        name: reg?.name ?? (rawPath ? basename(hostPath(rawPath)) : fallbackGroupName),
        registered: Boolean(reg) || Boolean(disc?.registered),
        exists: disc ? disc.exists : session.cwdExists,
        sessions: [],
        rows: [],
      }
      groups.set(key, group)
    }
    group.sessions.push(session)
  }
  for (const group of groups.values()) group.rows = foldEarlierVersions(group.sessions)
  return [...groups.values()]
}

/**
 * Counts how many distinct unadded (not yet in sidebar) projects will automatically join the
 * sidebar when importing the currently selected sessions.
 */
export function countUnaddedSelectedProjects(
  selectedKeys: ReadonlySet<string>,
  sessions: readonly DiscoveredImportSession[],
  discoveredProjects: readonly DiscoveredImportProject[],
  registeredProjects: readonly Project[],
  hostId: string | null,
): number {
  if (selectedKeys.size === 0) return 0
  const registeredKeys = new Set<string>()
  for (const p of registeredProjects) {
    if (hostOfPath(p.path) === hostId) registeredKeys.add(folderKey(p.path))
  }
  for (const p of discoveredProjects) {
    if (p.registered) registeredKeys.add(folderKey(p.path))
  }
  const toAdd = new Set<string>()
  for (const s of sessions) {
    if (!selectedKeys.has(s.dedupeKey)) continue
    const rawPath = attributedPathOf(s)
    if (!rawPath) continue
    const k = folderKey(rawPath)
    if (!registeredKeys.has(k)) toAdd.add(k)
  }
  return toAdd.size
}

/** Toggles a single pickable row key in the selection set. */
export function toggleRowSelection(
  selected: ReadonlySet<string>,
  key: string,
): ReadonlySet<string> {
  const next = new Set(selected)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/**
 * Selects the contiguous range of pickable rows between `anchorKey` and `targetKey` inside the
 * visible flattened session list (for `Shift`-click batch selection).
 */
export function selectRowRange(
  selected: ReadonlySet<string>,
  visibleSessions: readonly DiscoveredImportSession[],
  anchorKey: string | null,
  targetKey: string,
): ReadonlySet<string> {
  const targetIdx = visibleSessions.findIndex((s) => s.dedupeKey === targetKey)
  if (targetIdx < 0) return selected
  const anchorIdx =
    anchorKey !== null ? visibleSessions.findIndex((s) => s.dedupeKey === anchorKey) : targetIdx
  const start = Math.min(anchorIdx < 0 ? targetIdx : anchorIdx, targetIdx)
  const end = Math.max(anchorIdx < 0 ? targetIdx : anchorIdx, targetIdx)
  const next = new Set(selected)
  for (let i = start; i <= end; i += 1) {
    const s = visibleSessions[i]!
    if (isSessionPickable(s)) next.add(s.dedupeKey)
  }
  return next
}

/** A picked session, kept whole since its row may leave the lists, and the scopes that showed it. */
export interface SessionPick {
  session: DiscoveredImportSession
  scopes: ReadonlySet<ImportScope>
}

/** The picks, by `dedupeKey`, in the order they were made. */
export type SessionPicks = ReadonlyMap<string, SessionPick>

/** Applies a change of the selected keys, taking the sessions it adds from the `rows` of `scope`. */
export function changePicks(
  picks: SessionPicks,
  scope: ImportScope,
  rows: readonly DiscoveredImportSession[],
  change: (selected: ReadonlySet<string>) => ReadonlySet<string>,
): SessionPicks {
  const selected = change(new Set(picks.keys()))
  const next = new Map<string, SessionPick>()
  for (const [key, pick] of picks) if (selected.has(key)) next.set(key, pick)
  for (const session of rows) {
    const key = session.dedupeKey
    if (selected.has(key) && !next.has(key)) next.set(key, { session, scopes: new Set([scope]) })
  }
  return next
}

/**
 * Brings the picks up to date with the `rows` the host just listed for `scope`: one that can no
 * longer be picked goes, and one not among them stays unless `isGone` says otherwise.
 */
export function refreshPicks(
  picks: SessionPicks,
  scope: ImportScope,
  rows: readonly DiscoveredImportSession[],
  isGone: (pick: SessionPick) => boolean,
): SessionPicks {
  if (picks.size === 0) return picks
  const listed = new Map(rows.map((session) => [session.dedupeKey, session]))
  const next = new Map<string, SessionPick>()
  for (const [key, pick] of picks) {
    const session = listed.get(key)
    if (!session) {
      if (!isGone(pick)) next.set(key, pick)
    } else if (isSessionPickable(session)) {
      next.set(key, { session, scopes: new Set([...pick.scopes, scope]) })
    }
  }
  return next
}

/** Counts the picks made in another scope in `scope` too, where its loaded `rows` have them. */
export function sharePicks(
  picks: SessionPicks,
  scope: ImportScope,
  rows: readonly DiscoveredImportSession[],
): SessionPicks {
  if (picks.size === 0) return picks
  const next = new Map(picks)
  for (const session of rows) {
    const pick = picks.get(session.dedupeKey)
    if (!pick || !isSessionPickable(session)) continue
    next.set(session.dedupeKey, { ...pick, scopes: new Set([...pick.scopes, scope]) })
  }
  return next
}

/** Classifies the top-level view state of the dialog body. */
export function resolveImportDialogViewState(input: {
  batchActive: boolean
  loading: boolean
  error: string | null
  scopedCount: number
  visibleCount: number
  hasActiveFilter: boolean
  /** Why the host could not answer the search, or a further page of it. */
  searchError?: string | null
  /** An older page is being read. */
  readingMore?: boolean
}): ImportDialogViewState {
  if (input.batchActive) return 'batch'
  if (input.error && input.scopedCount === 0) return 'error'
  if (input.loading && input.visibleCount === 0) return 'loading'
  if (input.scopedCount === 0 && !input.hasActiveFilter) return 'empty'
  if (input.visibleCount === 0) {
    if (input.searchError != null) return 'search_error'
    if (input.readingMore) return 'searching_more'
    return input.hasActiveFilter ? 'no_match' : 'empty'
  }
  return 'ready'
}

/** Splits backtick-delimited inline code spans safely for preview summary rendering (no HTML). */
export function splitInlineCode(text: string): InlineCodeSegment[] {
  const segments: InlineCodeSegment[] = []
  const re = /`([^`\n]+)`/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ code: false, text: text.slice(lastIndex, match.index) })
    }
    segments.push({ code: true, text: match[1]! })
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) {
    segments.push({ code: false, text: text.slice(lastIndex) })
  }
  return segments.length > 0 ? segments : [{ code: false, text }]
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY

/** Relative time label for a session row ("18 m ago", "Yesterday", "3 d ago", then date). */
export function sessionAgo(at: number, now = Date.now()): string {
  const delta = Math.max(0, now - at)
  const ago = (unit: 'minutes' | 'hours' | 'days' | 'weeks', size: number) =>
    i18n.t(`sidebar:import.ago.${unit}`, { count: Math.floor(delta / size) })
  if (delta < MINUTE) return i18n.t('sidebar:import.ago.now')
  if (delta < HOUR) return ago('minutes', MINUTE)
  if (delta < DAY) return ago('hours', HOUR)
  if (delta < 2 * DAY) return i18n.t('sidebar:import.ago.yesterday')
  if (delta < WEEK) return ago('days', DAY)
  if (delta < 5 * WEEK) return ago('weeks', WEEK)
  return monthDay(at)
}

/** Compact age label for narrow-width rows ("18m", "2h", "3d"). */
export function compactSessionAgo(at: number, now = Date.now()): string {
  const delta = Math.max(0, now - at)
  if (delta < MINUTE) return i18n.t('sidebar:import.ago.now')
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)}m`
  if (delta < DAY) return `${Math.floor(delta / HOUR)}h`
  if (delta < WEEK) return `${Math.floor(delta / DAY)}d`
  return monthDay(at)
}
