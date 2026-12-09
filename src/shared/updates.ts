// State of the updater in main, as every surface reads it.

import type { BusySession, BusyTerminal } from './host-control'
import type { Locale } from './locale'

export type UpdateState =
  | { kind: 'off'; reason: 'development' | 'unsupported' }
  | { kind: 'idle'; checkedAt: number | null } // up to date, or not checked yet
  | { kind: 'checking'; manual: boolean }
  | { kind: 'available'; version: string; mode: 'install' | 'link' } // found, not downloading
  | { kind: 'moving'; version: string } // Update on a read-only volume, moving the app first
  // manual: Update. replaces: the downloaded version a newer one replaces, whose notice stays up.
  | {
      kind: 'downloading'
      version: string
      percent: number
      manual: boolean
      replaces?: string
    }
  // Downloaded and verified; notes: the release's highlights in each language it has them in.
  | { kind: 'ready'; version: string; notes?: Partial<Record<Locale, string[]>> }
  // move: the move failed; githubUnreachable: GitHub, the only source, could not be reached.
  | { kind: 'error'; message: string; manual: boolean; move?: true; githubUnreachable?: true }

export type UpdateConfirmationAction = 'now' | 'whenIdle' | 'cancel'

export type UpdatePhase =
  | 'off'
  | 'idle'
  | 'checking'
  | 'available'
  | 'moving'
  | 'accepted'
  | 'downloading'
  | 'ready'
  | 'awaiting_confirmation'
  | 'waiting_for_idle'
  | 'awaiting_host_confirmation'
  | 'restarting'
  | 'cancelled'
  | 'failed'

export interface UpdateInitiator {
  kind: 'local' | 'remote'
  /** Paired device id when initiated remotely; null for local desktop triggers. */
  deviceId: string | null
  /** Human-readable paired device name when initiated remotely; null for local triggers. */
  deviceName: string | null
}

/** 单个受重启/更新影响的活跃终端或后台进程摘要。 */
export interface UpdateBusyTerminalDetail {
  /** 终端命令或后台进程摘要标题。 */
  title: string
  /** 所属项目路径（已脱离终端的 cgroup 后台进程可能省略）。 */
  projectPath?: string
  /** 进程 PID（可用时展示，便于用户辨识）。 */
  pid?: number
  /** 是否为已脱离前台（如 nohup/setsid/后台子进程或 cgroup 残留进程）。 */
  background?: boolean
}

/** 确认摘要中最多随状态广播携带的终端/后台进程条目数，防止事件载荷过大。 */
export const MAX_UPDATE_BUSY_TERMINAL_DETAILS = 12

export interface UpdateBusySummary {
  /** Total busy sessions (active turns, subagents, and background tasks). */
  sessions: number
  /** Working sessions that `whenIdle` can wait for (active turns and subagents). */
  waitableSessions: number
  /** 受影响的活跃终端与后台终端进程总数（向后兼容旧客户端计数）。 */
  terminals: number
  /** 其中已脱离前台或残留于服务 cgroup 内的后台进程数量（如 nohup/setsid）。 */
  backgroundTerminals?: number
  /** 受影响的活跃终端与后台进程摘要列表（最多保留前若干条用于确认对话框展示）。 */
  terminalDetails?: UpdateBusyTerminalDetail[]
  /** Linux systemd 服务以 KillMode=mixed 运行时为 true，提示重启将直接终止 cgroup 内残留后台进程。 */
  systemdCgroupKill?: boolean
  /** Desktop editor files with unsaved changes. */
  unsavedFiles: number
}

/** 将终端忙碌列表规整为适合写入 UpdateBusySummary 的受限摘要列表。 */
export function summarizeBusyTerminalDetails(
  terminals: readonly BusyTerminal[],
  limit = MAX_UPDATE_BUSY_TERMINAL_DETAILS,
): UpdateBusyTerminalDetail[] {
  return terminals.slice(0, limit).map((terminal) => ({
    title: terminal.title,
    ...(terminal.projectPath ? { projectPath: terminal.projectPath } : {}),
    ...(typeof terminal.pid === 'number' && Number.isInteger(terminal.pid) && terminal.pid > 0
      ? { pid: terminal.pid }
      : {}),
    ...(terminal.background ? { background: true } : {}),
  }))
}

export interface UpdateConfirmationRequest {
  /** Unique identifier of this pending update timing confirmation. */
  requestId: string
  /** Target version being installed or moved, if known. */
  version: string | null
  /** Who initiated this update request; only this initiator (while still authorized) or desktop may answer. */
  initiator: UpdateInitiator
  /** Summary of running work blocking an immediate unattended restart. */
  busy: UpdateBusySummary
  /** Allowed timing choices for this request (`whenIdle` included only when waitable work exists and no unsaved files block it). */
  choices: UpdateConfirmationAction[]
  /** Epoch milliseconds when confirmation was requested. */
  requestedAt: number
}

export interface UpdateHostConfirmation {
  /** Host platform requiring a native OS confirmation dialog. */
  platform: 'win32' | 'darwin'
  /** Native prompt type: Windows UAC/SmartScreen or macOS Applications move authorization. */
  kind: 'windows_system' | 'macos_authorization'
  /** Target version being installed or moved, if known. */
  version: string | null
  /** Who initiated the update that triggered native host confirmation. */
  initiator: UpdateInitiator
  /** Epoch milliseconds when native host confirmation started. */
  startedAt: number
}

export type UpdateOutcomeCode =
  | 'user_cancelled'
  | 'initiator_disconnected'
  | 'permission_revoked'
  | 'download_failed'
  | 'check_failed'
  | 'move_failed'
  | 'host_confirmation_cancelled'
  | 'host_confirmation_failed'
  | 'install_failed'
  | 'restart_failed'
  | 'unsupported'
  | 'unknown'

export interface UpdateOutcome {
  kind: 'cancelled' | 'failed'
  /** Machine-readable reason code. */
  code: UpdateOutcomeCode
  /** Human-readable detail, if available. */
  message?: string
  /** Request id settled by this outcome, if any. */
  requestId?: string | null
  /** Source of the settlement. */
  by?: 'local' | 'remote' | 'host' | 'system'
  /** Epoch milliseconds when this outcome was recorded. */
  at: number
}

export interface UpdateStatus {
  state: UpdateState
  mode: 'install' | 'link' // how this build updates, even while updates are off
  readOnly: boolean // on a read-only volume, which only macOS Install mode tests
  current: string // the running version
  updatedFrom: string | null // set for the first launch after an update
  dismissed: string | null // the version whose notice was dismissed
  /** Set while the restart into the update waits for working sessions or running terminal commands to finish. */
  restartWhenIdle: { sessions: number; terminals?: number } | null
  /**
   * Unified lifecycle phase across checking, download, timing confirmation, waiting for idle,
   * native Windows/macOS host confirmation, restart, cancellation, and failure. Absent only from
   * older hosts.
   */
  phase?: UpdatePhase
  /** Active or most recently settled update/restart request id. */
  requestId?: string | null
  /** Who initiated the active or most recent update operation. */
  initiator?: UpdateInitiator | null
  /** Present while waiting for a timing decision (`phase === 'awaiting_confirmation'`). */
  confirmation?: UpdateConfirmationRequest | null
  /** Present while waiting for a native OS prompt on the host (`phase === 'awaiting_host_confirmation'`). */
  hostConfirmation?: UpdateHostConfirmation | null
  /** Present when an update or restart operation ended in cancellation or failure. */
  outcome?: UpdateOutcome | null
  /** Download progress percentage (0-100) while downloading, null otherwise. */
  progress?: number | null
}

export const LOCAL_UPDATE_INITIATOR: UpdateInitiator = {
  kind: 'local',
  deviceId: null,
  deviceName: null,
}

export function isUpdateConfirmationAction(value: unknown): value is UpdateConfirmationAction {
  return value === 'now' || value === 'whenIdle' || value === 'cancel'
}

/**
 * Timing choices allowed when running work blocks an immediate restart. `whenIdle` is offered
 * when at least one working session or foreground busy terminal can finish on its own, no unsaved
 * desktop files would be lost, and no detached/background terminal processes would be killed.
 */
export function updateConfirmationChoices(busy: UpdateBusySummary): UpdateConfirmationAction[] {
  const backgroundTerminals = busy.backgroundTerminals ?? 0
  const foregroundTerminals = Math.max(0, busy.terminals - backgroundTerminals)
  const canWait =
    busy.unsavedFiles === 0 &&
    backgroundTerminals === 0 &&
    (busy.waitableSessions > 0 || foregroundTerminals > 0)
  return canWait ? ['now', 'whenIdle', 'cancel'] : ['now', 'cancel']
}

/**
 * Whether a restart to update can wait for this working session: its turn and its subagents end
 * by themselves, unlike background commands and scheduled wakeups.
 */
export function restartWaitsFor(session: BusySession): boolean {
  return session.turnStartedAt !== null || (session.background?.subagents.length ?? 0) > 0
}

export interface ReleaseNotes {
  /** Normalized semver version without a leading `v`, e.g. `0.1.35`. */
  version: string
  /** ISO 8601 publication timestamp from GitHub Release, or null when unavailable. */
  publishedAt: string | null
  /** Full Markdown release notes body (unmodified for client-side parsing or Markdown fallback). */
  body: string
  /** Canonical GitHub release page URL for explicit external opening. */
  htmlUrl: string
}

export interface ReleaseNotesRequestOptions {
  /** Force revalidation against upstream even when cached locally. */
  revalidate?: boolean
}

const RELEASE_VERSION_MAX_LENGTH = 64
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/**
 * Validates and normalizes a release version tag (`0.1.35` or `v0.1.35` -> `0.1.35`).
 * Rejects path separators, query/fragment characters, `..` segments, whitespace, and oversized input.
 */
export function normalizeReleaseVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (/[\p{Cc}]/u.test(value)) return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > RELEASE_VERSION_MAX_LENGTH) return null
  const normalized = trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed
  if (normalized.includes('..')) return null
  return RELEASE_VERSION_PATTERN.test(normalized) ? normalized : null
}

export const RELEASES_URL = 'https://github.com/KettuAI/Kettu/releases'
export const GITHUB_RELEASE_API_URL = 'https://api.github.com/repos/KettuAI/Kettu/releases/tags'

export function releaseUrl(version: string): string {
  const normalized = normalizeReleaseVersion(version) ?? version.replace(/^v/i, '')
  return `${RELEASES_URL}/tag/v${normalized}`
}

export function releaseApiUrl(version: string): string {
  const normalized = normalizeReleaseVersion(version)
  if (!normalized) throw new Error(`Invalid release version: ${version}`)
  return `${GITHUB_RELEASE_API_URL}/v${encodeURIComponent(normalized)}`
}

export function releaseIssueUrl(number: number | string): string {
  return `https://github.com/KettuAI/Kettu/issues/${number}`
}
