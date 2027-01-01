// Read-only sanitized multi-host Dynamic Island snapshot exported to `<userData>/state/island-snapshot.json`.
// Designed for external hardware displays and local scripts (e.g. ESP8266/ESP32, SketchyBar, Waybar, Raycast)
// without exposing any network ports or sensitive session content.

import {
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { SessionActivity, SessionSummary } from '@shared/agent-host'
import { mcpCallOf } from '@shared/mcp-call'
import type { PendingRequest, PendingTool } from '@shared/pending-requests'
import type { LimitView } from '@shared/plan-limits'
import {
  activeSubagentCount,
  hasUnreadReply,
  isGroupRunning,
  listed,
  needsYou,
  runningSubagentCounts,
  waitsForBackground,
} from '@shared/session-groups'
import type { ToolKind } from '@shared/thread'
import { modelWaitKind, type TurnPhase } from '@shared/turn-phase'
import type { IslandPhase } from './protocol'
import { liveBotName, type IslandTaskState } from './view'

export interface IslandSnapshotLog {
  warn(message: string): void
}

export const ISLAND_SNAPSHOT_VERSION = 1 as const
export const ISLAND_SNAPSHOT_FILENAME = 'island-snapshot.json'
export const DEFAULT_SNAPSHOT_THROTTLE_MS = 500

const FILE_MODE = 0o600
const RENAME_RETRIES = 5
const MAX_HOST_NAME_CHARS = 80
const MAX_PROJECT_NAME_CHARS = 80
const MAX_TITLE_CHARS = 120
const ORIGINS = new Set(['user', 'subagent', 'routine', 'task', 'bot_main', 'bot_work'] as const)
const MAX_MODEL_CHARS = 120
const MAX_ACTIVITY_CHARS = 80
const MAX_IDENT_CHARS = 40

export type IslandSnapshotSessionStatus = 'waiting' | 'sign_in' | 'running' | 'starting'

export type IslandSnapshotWaitingKind =
  | 'permission'
  | 'question'
  | 'plan'
  | 'elicitation'
  | 'origin'
  | 'app'
  | 'setup'
  | 'file_access'
  | 'step'
  | 'decision'
  | 'sign_in'
  | 'other'

export interface IslandSnapshotSummary {
  running: number
  waiting: number
  unread: number
}

export interface IslandSnapshotHost {
  id: string
  name: string
  platform: string
  online: boolean
  running: number
  waiting: number
  unread: number
}

export interface IslandSnapshotSession {
  hostId: string
  hostName: string
  sessionId: string
  origin: NonNullable<SessionSummary['origin']>
  botName: string | null
  title: string | null
  agentId: string
  model: string | null
  project: string
  status: IslandSnapshotSessionStatus
  waitingForUser: boolean
  waitingKind: IslandSnapshotWaitingKind | null
  startedAt: number | null
  phase: string | null
  activity: string | null
  plan: { done: number; total: number } | null
}

export interface IslandSnapshot {
  version: typeof ISLAND_SNAPSHOT_VERSION
  appVersion: string
  updatedAt: number
  quotaDisplayMode: LimitView
  summary: IslandSnapshotSummary
  hosts: IslandSnapshotHost[]
  activeSessions: IslandSnapshotSession[]
}

export interface SnapshotHostInput {
  id: string
  name: string
  platform: string
  online: boolean
  sessions: ReadonlyMap<string, SessionSummary>
  botNames?: ReadonlyMap<string, string>
  requests: ReadonlyMap<string, { requests: PendingRequest[]; askedAt: Record<string, number> }>
  tasks: ReadonlyMap<string, IslandTaskState>
}

export interface BuildIslandSnapshotInput {
  appVersion: string
  now: number
  quotaDisplayMode: LimitView
  hosts: readonly SnapshotHostInput[]
  includeSessionTitles?: boolean
}

export interface BuildOfflineSnapshotInput {
  appVersion: string
  now: number
  quotaDisplayMode: LimitView
  hosts: readonly { id: string; name: string; platform: string }[]
}

/** Resolves `<userData>/state/island-snapshot.json` consistently across macOS, Linux, and Windows. */
export function islandSnapshotPath(userDataPath: string): string {
  return join(userDataPath, 'state', ISLAND_SNAPSHOT_FILENAME)
}

const FILE_TOOL_VERBS: Partial<Record<ToolKind, string>> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
}

const RUNNING_PHASES: Record<TurnPhase['phase'], IslandPhase | null> = {
  thinking: 'think',
  execute: 'execute',
  read: 'read',
  search: 'search',
  fetch: 'fetch',
  edit: 'edit',
  writing: 'write',
  compacting: 'compact',
  waiting_background: 'think',
  waiting_model: 'think',
  working: 'execute',
  approval: null,
  question: null,
}

const TOOL_PHASES: Partial<Record<ToolKind, IslandPhase>> = {
  execute: 'execute',
  read: 'read',
  search: 'search',
  fetch: 'fetch',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
}

const STATUS_PRIORITY: Record<IslandSnapshotSessionStatus, number> = {
  waiting: 0,
  sign_in: 1,
  running: 2,
  starting: 3,
}

// Defense-in-depth scrubbing patterns so emails, tokens/secrets, and full paths never leak.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const TOKEN_PREFIX_RE =
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[baprs]|AIza|AKIA)[-_A-Za-z0-9]{8,}\b/g
const SECRET_KV_RE =
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|token)\s*[:=]\s*\S+/gi
const QUOTED =
  /"[^"\p{Cc}]*"|`[^`\p{Cc}]*`|(?:(?<!\w)|(?='(?:file:\/|[a-z]:[\\/]|~[\\/]|\\\\[^\\]+\\|\/+[^/]+\/)))'[^'\p{Cc}]*'/giu
const QUOTED_PATH = /^(?:file:\/|[a-z]:[\\/]|~[\\/]|\\\\[^\\]+\\|\/+[^/]+\/)/i
const FILE_OR_DRIVE = /(?:[a-z]:\\|(?<![a-z])(?:file:\/+|[a-z]:\/(?!\/)))[^\s"'<>|]+(?<![),;\]])/
const UNC_PATH_RE = /\\\\[^\s"'\\<>|]+\\[^\s"'<>|]+(?<![),;\]])/
const HOME_PATH = /(?<![\w./-])~[\\/][^\s"'<>|]+(?<![),;\]])/
const UNIX_PATH = /(?:(?<![\w.:/~%#?&@+-])|(?<=:)(?!\/\/))\/+[^/\s"'<>|]+\/[^\s"'<>|]+(?<![),;\]])/
const PATHS = [/(https?:\/\/[^\s"'<>|]+)/, UNC_PATH_RE, FILE_OR_DRIVE, HOME_PATH, UNIX_PATH]
const PATH_RE = new RegExp(PATHS.map((r) => r.source).join('|'), 'gi')

/**
 * Strips control characters, redacts accidental emails/secrets/filesystem paths, collapses
 * whitespace, and clamps length.
 */
function sanitizeText(raw: string, maxChars: number): string {
  let text = raw
    .replace(QUOTED, (s) => (QUOTED_PATH.test(s.slice(1, -1)) ? ' ' : s))
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(BEARER_RE, '')
    .replace(TOKEN_PREFIX_RE, '')
    .replace(SECRET_KV_RE, '')
    .replace(EMAIL_RE, '')
    .replace(PATH_RE, (m, url, i, s) => url ?? (/[),;\]]/.test(s[i + m.length] ?? '') ? '' : ' '))
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1).replace(/\s*[\uD800-\uDBFF]?$/, '')}…`
  }
  return text
}

/**
 * Extracts only the final path segment across POSIX and Windows path styles so full filesystem
 * paths from local or remote hosts never leak into the snapshot.
 */
export function basenameOnly(rawPath: string): string {
  const trimmed = rawPath.replace(CONTROL_CHARS_RE, '').trim()
  if (!trimmed) return ''
  // Strip trailing slashes/backslashes (avoid turning "/" or "C:\" into a drive letter).
  const withoutTrailing = trimmed.replace(/[\\/]+$/, '')
  if (!withoutTrailing || /^[A-Za-z]:$/.test(withoutTrailing)) return ''
  const parts = withoutTrailing.split(/[\\/]+/).filter(Boolean)
  const leaf = parts.at(-1) ?? ''
  if (!leaf || leaf === '.' || leaf === '..' || /^[A-Za-z]:$/.test(leaf)) return ''
  return sanitizeText(leaf, MAX_PROJECT_NAME_CHARS)
}

function projectDisplayName(summary: SessionSummary, botName: string | null, win: boolean): string {
  const { projectPath, scratch, bot, origin } = summary
  const id = bot?.botId
  if (botName && typeof id === 'string' && id) {
    const path = projectPath.trim().replace(/[\\/]+/g, '/')
    const botId = /\/bots\/([^/]+)\/workspace\/?$/.exec(win ? path.toLowerCase() : path)?.[1]
    if (origin === 'bot_main' || botId === (win ? id.toLowerCase() : id)) return botName
  }
  if (scratch) return ''
  return basenameOnly(projectPath)
}

function sanitizePlatform(platform: string): string {
  const clean = platform.replace(/[^a-zA-Z0-9._-]/g, '').toLowerCase()
  return clean ? clean.slice(0, 32) : 'unknown'
}

function sanitizeIdent(value: string): string {
  const clean = sanitizeText(value, MAX_IDENT_CHARS)
  return clean.replace(/[\\/]/g, '')
}

function runningPhaseOf(summary: SessionSummary): IslandPhase {
  if (summary.phase) return RUNNING_PHASES[summary.phase] ?? 'execute'
  const kind = summary.activity?.toolKind
  return (kind && TOOL_PHASES[kind]) || 'execute'
}

function waitingKindOf(
  status: IslandSnapshotSessionStatus,
  pending: PendingRequest | undefined,
): IslandSnapshotWaitingKind | null {
  if (status === 'sign_in') return 'sign_in'
  if (status !== 'waiting') return null
  if (!pending) return 'permission'
  switch (pending.kind) {
    case 'tool':
      if (pending.permission.questions) return 'question'
      if (pending.permission.plan) return 'plan'
      if (pending.permission.elicitation) return 'elicitation'
      return 'permission'
    case 'origin':
    case 'app':
    case 'setup':
    case 'file_access':
    case 'step':
    case 'decision':
    case 'other':
      return pending.kind
  }
}

function waitingPhaseOf(
  waitingKind: IslandSnapshotWaitingKind | null,
  pending: PendingRequest | undefined,
): string {
  if (waitingKind === 'question') return 'question'
  if (waitingKind === 'plan') return 'plan'
  if (pending?.kind === 'tool' || waitingKind === 'permission') return 'tool'
  return 'approval'
}

function safeFileToolActivity(
  toolKind: ToolKind,
  filePath: string | null | undefined,
): string | null {
  const verb = FILE_TOOL_VERBS[toolKind]
  if (!verb) return null
  const leaf = filePath ? basenameOnly(filePath) : ''
  return leaf ? sanitizeText(`${verb} ${leaf}`, MAX_ACTIVITY_CHARS) : verb
}

function safeMcpActivity(title: string): string | null {
  const call = mcpCallOf(title)
  if (!call) return null
  const server = sanitizeIdent(call.server)
  const tool = sanitizeIdent(call.tool)
  if (!server || !tool) return null
  return sanitizeText(`${server}: ${tool}`, MAX_ACTIVITY_CHARS)
}

function safePendingToolActivity(tool: PendingTool): string {
  const mcp = safeMcpActivity(tool.title)
  if (mcp) return mcp
  const fileLine = safeFileToolActivity(tool.toolKind, tool.locations[0]?.path)
  if (fileLine) return fileLine
  switch (tool.toolKind) {
    case 'execute':
      // Never export raw shell commands or arguments.
      return 'Run command'
    case 'search':
      return 'Search'
    case 'fetch':
      return 'Fetch'
    case 'switch_mode':
      return 'Switch mode'
    default:
      return 'Tool approval'
  }
}

function safeWaitingActivity(pending: PendingRequest | undefined): string {
  if (!pending) return 'Waiting for approval'
  switch (pending.kind) {
    case 'tool':
      if (pending.permission.questions) return 'Question'
      if (pending.permission.plan) return 'Plan approval'
      if (pending.permission.elicitation) {
        return pending.permission.elicitation.kind === 'form' ? 'Form request' : 'Page request'
      }
      return safePendingToolActivity(pending.tool)
    case 'origin':
      return 'Browser permission'
    case 'app':
      return 'App permission'
    case 'setup':
      return 'Setup required'
    case 'file_access':
      return 'File access'
    case 'step':
      return 'Step action'
    case 'decision':
      return 'Decision'
    case 'other':
      return 'Waiting for approval'
  }
}

function safeRunningActivity(summary: SessionSummary, activity: SessionActivity | null): string {
  const phase = runningPhaseOf(summary)
  if (phase === 'compact') return 'Compacting'
  if (summary.phase === 'waiting_background') return 'Waiting on background tasks'
  if (summary.phase === 'waiting_model') {
    return summary.modelWait?.attempt !== undefined
      ? `Retrying model (${summary.modelWait.attempt})`
      : modelWaitKind(summary.modelWait) === 'preparing'
        ? 'Preparing the next step'
        : 'Waiting for model'
  }
  if (activity) {
    const mcp = safeMcpActivity(activity.title)
    if (mcp) return mcp
    const fileLine = safeFileToolActivity(activity.toolKind, activity.detail)
    if (fileLine) return fileLine
    switch (activity.toolKind) {
      case 'execute':
        // Never export raw shell commands or arguments.
        return 'Run command'
      case 'search':
        return 'Searching'
      case 'fetch':
        return 'Fetching'
      case 'switch_mode':
        return 'Switching mode'
      case 'think':
        return 'Thinking'
      default:
        return 'Working'
    }
  }
  if (phase === 'think') return 'Thinking'
  if (phase === 'write') return 'Writing'
  return summary.origin === 'routine' ? 'Running routine' : 'Working'
}

function waitingTaskCount(host: SnapshotHostInput): number {
  let count = 0
  for (const task of host.tasks.values()) {
    if (!task.asksYou) continue
    const step = task.steps.find((s) => s.state === 'needs_you')
    const asking = step?.sessionId ? host.sessions.get(step.sessionId) : undefined
    if (asking && needsYou(asking)) continue
    count++
  }
  return count
}

function finiteTimestamp(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Builds a strictly sanitized, read-only multi-host snapshot from the current main-process feeds. */
export function buildIslandSnapshot(input: BuildIslandSnapshotInput): IslandSnapshot {
  const hosts: IslandSnapshotHost[] = []
  const byId = new Map(input.hosts.filter((h) => h.id !== 'local').map((h) => [h.id, h]))
  const clean = (n: unknown) => typeof n === 'string' && sanitizeText(n, MAX_PROJECT_NAME_CHARS)
  const candidates: {
    session: IslandSnapshotSession
    updatedAt: number
    priority: number
  }[] = []

  for (const host of input.hosts) {
    const hostName = sanitizeText(host.name, MAX_HOST_NAME_CHARS) || host.id
    const platform = sanitizePlatform(host.platform)
    if (!host.online) {
      hosts.push({
        id: host.id,
        name: hostName,
        platform,
        online: false,
        running: 0,
        waiting: 0,
        unread: 0,
      })
      continue
    }

    let running = 0
    let waiting = 0
    let unread = 0
    const subagentCounts = runningSubagentCounts(host.sessions.values())

    for (const summary of host.sessions.values()) {
      if (!listed(summary)) continue
      const isWaiting = needsYou(summary)
      const isSignIn = !isWaiting && summary.status === 'auth_required'
      const subagents = activeSubagentCount(summary, subagentCounts.get(summary.id) ?? 0)
      const isRunning = !isWaiting && !isSignIn && isGroupRunning(summary, subagents)
      const isStarting = !isWaiting && !isSignIn && !isRunning && summary.status === 'starting'
      const isUnread =
        !isWaiting &&
        !isSignIn &&
        !isRunning &&
        !isStarting &&
        hasUnreadReply(summary) &&
        !waitsForBackground(summary, subagents)

      if (isWaiting || isSignIn) waiting++
      else if (isRunning) running++
      else if (isUnread) unread++

      const status: IslandSnapshotSessionStatus | null = isWaiting
        ? 'waiting'
        : isSignIn
          ? 'sign_in'
          : isRunning
            ? 'running'
            : isStarting
              ? 'starting'
              : null
      if (!status) continue

      const waitingEntry = isWaiting ? host.requests.get(summary.id) : undefined
      const firstPending = waitingEntry?.requests[0]
      const waitingForUser = status === 'waiting' || status === 'sign_in'
      const waitingKind = waitingKindOf(status, firstPending)
      const askedValues = waitingEntry
        ? Object.values(waitingEntry.askedAt).filter((n) => Number.isFinite(n))
        : []
      const startedAt =
        status === 'waiting' && askedValues.length > 0
          ? Math.min(...askedValues)
          : finiteTimestamp(summary.turnStartedAt ?? summary.updatedAt)

      const phase =
        status === 'waiting'
          ? waitingPhaseOf(waitingKind, firstPending)
          : status === 'sign_in'
            ? 'sign_in'
            : status === 'starting'
              ? 'starting'
              : runningPhaseOf(summary)

      const activity =
        status === 'waiting'
          ? safeWaitingActivity(firstPending)
          : status === 'sign_in'
            ? 'Sign in required'
            : status === 'starting'
              ? 'Starting'
              : safeRunningActivity(summary, summary.activity ?? null)

      const model = summary.model ? sanitizeText(summary.model, MAX_MODEL_CHARS) || null : null
      const botName = clean(liveBotName(host, summary, byId)) || clean(summary.bot?.botName) || null
      const title = input.includeSessionTitles && summary.title
      const plan =
        summary.plan && summary.plan.total > 0
          ? { done: summary.plan.done, total: summary.plan.total }
          : null

      candidates.push({
        priority: STATUS_PRIORITY[status],
        updatedAt: summary.updatedAt,
        session: {
          hostId: host.id,
          hostName,
          sessionId: summary.id,
          origin: ORIGINS.has(summary.origin) ? summary.origin : 'user',
          botName,
          title: typeof title === 'string' ? sanitizeText(title, MAX_TITLE_CHARS) || null : null,
          agentId: summary.agentId,
          model,
          project: projectDisplayName(summary, botName, platform === 'win32'),
          status,
          waitingForUser,
          waitingKind,
          startedAt,
          phase,
          activity,
          plan,
        },
      })
    }

    waiting += waitingTaskCount(host)

    hosts.push({
      id: host.id,
      name: hostName,
      platform,
      online: true,
      running,
      waiting,
      unread,
    })
  }

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    if (a.session.hostId !== b.session.hostId) {
      return a.session.hostId < b.session.hostId ? -1 : 1
    }
    return a.session.sessionId < b.session.sessionId
      ? -1
      : a.session.sessionId > b.session.sessionId
        ? 1
        : 0
  })

  const summary: IslandSnapshotSummary = {
    running: hosts.reduce((total, h) => total + h.running, 0),
    waiting: hosts.reduce((total, h) => total + h.waiting, 0),
    unread: hosts.reduce((total, h) => total + h.unread, 0),
  }

  return {
    version: ISLAND_SNAPSHOT_VERSION,
    appVersion: sanitizeText(input.appVersion, 64),
    updatedAt: input.now,
    quotaDisplayMode: input.quotaDisplayMode,
    summary,
    hosts,
    activeSessions: candidates.map((c) => c.session),
  }
}

/** Builds the clean offline snapshot written on app shutdown / dispose. */
export function buildOfflineSnapshot(input: BuildOfflineSnapshotInput): IslandSnapshot {
  return {
    version: ISLAND_SNAPSHOT_VERSION,
    appVersion: sanitizeText(input.appVersion, 64),
    updatedAt: input.now,
    quotaDisplayMode: input.quotaDisplayMode,
    summary: { running: 0, waiting: 0, unread: 0 },
    hosts: input.hosts.map((host) => ({
      id: host.id,
      name: sanitizeText(host.name, MAX_HOST_NAME_CHARS) || host.id,
      platform: sanitizePlatform(host.platform),
      online: false,
      running: 0,
      waiting: 0,
      unread: 0,
    })),
    activeSessions: [],
  }
}

/** Serializes the semantic payload (excluding `updatedAt`) for change deduplication. */
export function semanticSnapshotKey(snapshot: IslandSnapshot): string {
  return JSON.stringify({
    version: snapshot.version,
    appVersion: snapshot.appVersion,
    quotaDisplayMode: snapshot.quotaDisplayMode,
    summary: snapshot.summary,
    hosts: snapshot.hosts,
    activeSessions: snapshot.activeSessions,
  })
}

export interface IslandSnapshotWriterOptions {
  /** Destination path (e.g. `<userData>/state/island-snapshot.json`). */
  filePath: string
  /** Trailing throttle interval in milliseconds (defaults to 500ms). */
  throttleMs?: number
  /** Optional logger for non-fatal filesystem errors. */
  log?: IslandSnapshotLog
}

/**
 * Throttled, semantically deduplicated atomic JSON writer for the Dynamic Island snapshot.
 * Writes through a same-directory temp file (`0o600` on POSIX) + atomic `rename`, and writes a
 * clean offline snapshot synchronously on `dispose()`. The live writes, about one a second, are not
 * flushed to disk: a power cut ends what they tell of anyway.
 */
export class IslandSnapshotWriter {
  private readonly filePath: string
  private readonly throttleMs: number
  private readonly log?: IslandSnapshotLog
  private timer: ReturnType<typeof setTimeout> | null = null
  private writing: Promise<void> | null = null
  private pending: { snapshot: IslandSnapshot; key: string } | null = null
  private pendingBuilder: (() => IslandSnapshot | null) | null = null
  private inFlightKey: string | null = null
  private lastWrittenKey: string | null = null
  private tempSeq = 0
  private disposed = false

  constructor(options: IslandSnapshotWriterOptions) {
    this.filePath = options.filePath
    this.throttleMs = options.throttleMs ?? DEFAULT_SNAPSHOT_THROTTLE_MS
    this.log = options.log
  }

  /** Queues a snapshot for throttled atomic persistence, ignoring semantically identical payloads. */
  publish(snapshot: IslandSnapshot): void {
    if (this.disposed) return
    this.pendingBuilder = null
    const key = semanticSnapshotKey(snapshot)
    const effectiveKey = this.inFlightKey ?? this.lastWrittenKey
    if (key === effectiveKey) {
      // State matches what is already written (or currently being written); drop any pending change.
      this.pending = null
      this.clearTimer()
      return
    }
    this.pending = { snapshot, key }
    if (!this.timer && !this.writing) {
      this.scheduleDrain()
    }
  }

  /**
   * Schedules a lazy snapshot build on the trailing edge of the throttle window so bursts of
   * session events do not rebuild or serialize the snapshot until it is ready to write.
   */
  schedule(build: () => IslandSnapshot | null): void {
    if (this.disposed) return
    this.pending = null
    this.pendingBuilder = build
    if (!this.timer && !this.writing) {
      this.scheduleDrain()
    }
  }

  /** Immediately flushes any pending snapshot write and waits for active writes to complete. */
  async flush(): Promise<void> {
    this.clearTimer()
    while (this.writing || (!this.disposed && (this.pending || this.pendingBuilder))) {
      if (this.writing) {
        await this.writing
      }
      if (!this.disposed && (this.pending || this.pendingBuilder) && !this.writing) {
        this.clearTimer()
        this.startDrain()
      }
    }
  }

  /** Stops any pending throttled write without permanently disposing the writer. */
  cancel(): void {
    this.clearTimer()
    this.pending = null
    this.pendingBuilder = null
  }

  /**
   * Stops all pending throttled writes and synchronously persists an offline snapshot atomically
   * so external displays immediately observe that Kettu has exited. Idempotent.
   */
  dispose(offlineSnapshot?: IslandSnapshot): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimer()
    this.pending = null
    this.pendingBuilder = null
    if (!offlineSnapshot) return
    const key = semanticSnapshotKey(offlineSnapshot)
    try {
      this.writeSyncAtomic(`${JSON.stringify(offlineSnapshot, null, 2)}\n`)
      this.lastWrittenKey = key
    } catch (error) {
      this.log?.warn(`Could not write offline island snapshot: ${String(error)}`)
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleDrain(): void {
    if (this.disposed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.startDrain()
    }, this.throttleMs)
  }

  private startDrain(): void {
    if (this.disposed || this.writing) return
    let next = this.pending
    this.pending = null
    if (!next && this.pendingBuilder) {
      const build = this.pendingBuilder
      this.pendingBuilder = null
      const snapshot = build()
      if (snapshot) next = { snapshot, key: semanticSnapshotKey(snapshot) }
    }
    if (!next) return
    if (next.key === this.lastWrittenKey) return
    this.inFlightKey = next.key
    const payload = `${JSON.stringify(next.snapshot, null, 2)}\n`
    this.writing = this.writeAsyncAtomic(payload)
      .then((written) => {
        if (written && !this.disposed) {
          this.lastWrittenKey = next.key
        }
      })
      .catch((error: unknown) => {
        if (!this.disposed) {
          this.log?.warn(`Could not write island snapshot: ${String(error)}`)
        }
      })
      .finally(() => {
        this.inFlightKey = null
        this.writing = null
        if (!this.disposed && (this.pending || this.pendingBuilder) && !this.timer) {
          this.scheduleDrain()
        }
      })
  }

  private nextTempPath(): string {
    return join(
      dirname(this.filePath),
      `.${basename(this.filePath)}.${process.pid}.${++this.tempSeq}.tmp`,
    )
  }

  private async writeAsyncAtomic(payload: string): Promise<boolean> {
    if (this.disposed) return false
    const dir = dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    if (this.disposed) return false

    const tempPath = this.nextTempPath()
    const mode = process.platform === 'win32' ? undefined : FILE_MODE
    let wroteTemp = false
    try {
      const handle = await open(tempPath, 'w', mode)
      wroteTemp = true
      try {
        if (mode !== undefined) await handle.chmod(mode)
        await handle.writeFile(payload, 'utf8')
      } finally {
        await handle.close()
      }
      if (this.disposed) {
        await unlink(tempPath).catch(() => {})
        return false
      }
      await this.renameWithRetry(tempPath)
      wroteTemp = false
      return true
    } catch (error) {
      if (wroteTemp) await unlink(tempPath).catch(() => {})
      throw error
    }
  }

  private async renameWithRetry(tempPath: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tempPath, this.filePath)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
        if (!transient || attempt >= RENAME_RETRIES || this.disposed) throw error
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
      }
    }
  }

  private writeSyncAtomic(payload: string): void {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })
    const tempPath = this.nextTempPath()
    const mode = process.platform === 'win32' ? undefined : FILE_MODE
    let wroteTemp = false
    try {
      const fd = openSync(tempPath, 'w', mode)
      wroteTemp = true
      try {
        if (mode !== undefined) fchmodSync(fd, mode)
        writeFileSync(fd, payload, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tempPath, this.filePath)
      wroteTemp = false
    } catch (error) {
      if (wroteTemp) {
        try {
          unlinkSync(tempPath)
        } catch {
          // Best-effort cleanup of temp file on shutdown failure.
        }
      }
      throw error
    }
  }
}
