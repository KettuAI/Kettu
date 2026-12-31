// State of the updater in main, as every surface reads it.

import type { BusySession, BusyTerminal } from './host-control'
import type { Locale } from './locale'

export const UPDATE_CHANNELS = ['stable', 'beta'] as const
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number]

export const BETA_GATE_STATUSES = [
  'testing',
  'blocked',
  'abandoned',
  'rolling_out',
  'paused',
  'full',
  'rolled_back',
] as const
export type BetaGateStatus = (typeof BETA_GATE_STATUSES)[number]

export const BETA_VERDICTS = ['approve', 'block'] as const
export type BetaVerdict = (typeof BETA_VERDICTS)[number]

export const BETA_SETTLEMENT_STATUSES = ['pending', 'settled'] as const
export type BetaSettlementStatus = (typeof BETA_SETTLEMENT_STATUSES)[number]

export interface BetaVerificationSummary {
  approves: number
  blocks: number
  totalVoters: number
  approvalRate: number
  minVoters: number
  minApprovalRate: number
  gateMet: boolean
}

export interface BetaVerificationRewards {
  approveAccuratePoints: number
  blockAccuratePoints: number
  wrongConsolationPoints: number
  settleObserveHours: number
}

export interface BetaVerificationMyVote {
  verdict: BetaVerdict
  reason: string | null
  reportId: string | null
  activeMinutes: number
  updatedAt: string
  settlementStatus: BetaSettlementStatus
  settledPoints: number | null
}

export interface BetaVerificationStatus {
  version: string
  isActiveBeta: boolean
  gateStatus: BetaGateStatus | null
  minActiveMinutes: number
  summary: BetaVerificationSummary
  rewards: BetaVerificationRewards
  myVote: BetaVerificationMyVote | null
}

export interface BetaVoteInput {
  version: string
  verdict: BetaVerdict
  os: string
  arch: string
  activeMinutes: number
  reason?: string | null
  reportId?: string | null
}

/** Renderer IPC input for submitting or changing a beta verification vote. */
export interface BetaVoteRequest {
  verdict: BetaVerdict
  reason?: string | null
  attachReport?: boolean
}

/** Main-process beta verification state broadcast to renderers. */
export interface BetaVerificationSnapshot {
  version: string
  activeMinutes: number
  dismissedPrompt: boolean
  /** Active-minute target set when the user snoozed the first confirmation prompt, or null. */
  snoozedUntilMinutes?: number | null
  signedIn: boolean
  cloudEnabled: boolean
  status: BetaVerificationStatus | null
  error?: string
}

/** Default active-minute delay applied when the user chooses to be reminded later on a beta build. */
export const DEFAULT_BETA_PROMPT_SNOOZE_MINUTES = 30

/** Maximum reason length accepted when reporting an issue on a beta build. */
export const BETA_VOTE_REASON_MAX = 2_000

/** Stable error code emitted across IPC when beta voting is closed or the release is settled. */
export const BETA_VOTING_CLOSED_ERROR_CODE = 'beta_voting_closed'

const BETA_VOTING_CLOSED_CODES: ReadonlySet<string> = new Set([
  BETA_VOTING_CLOSED_ERROR_CODE,
  'beta_closed',
  'voting_closed',
  'beta_settled',
  'beta_not_active',
  'beta_inactive',
  'not_active_beta',
  'version_not_active',
  'release_settled',
  'not_in_testing',
  'release_not_found',
])

const BETA_VOTING_CLOSED_MESSAGE_RE =
  /voting\s+is\s+closed|beta\s+version\s+is\s+settled|no\s+longer\s+in\s+testing|not\s+an?\s+active\s+beta|beta\s+verification\s+is\s+closed/i

export function isBetaVerdict(value: unknown): value is BetaVerdict {
  return value === 'approve' || value === 'block'
}

export function isBetaGateStatus(value: unknown): value is BetaGateStatus {
  return (BETA_GATE_STATUSES as readonly unknown[]).includes(value)
}

export function isBetaSettlementStatus(value: unknown): value is BetaSettlementStatus {
  return value === 'pending' || value === 'settled'
}

/**
 * Whether voting is currently open for a beta build (active beta in `testing` or `blocked`
 * status, so testers can continue approving or updating votes while a release is temporarily
 * blocked and allow majority consensus to recover the gate).
 */
export function isBetaVotingOpen(status: BetaVerificationStatus | null | undefined): boolean {
  if (!status || !status.isActiveBeta) return false
  return status.gateStatus === 'testing' || status.gateStatus === 'blocked'
}

/** Whether a vote submission failure indicates that voting for this beta version has closed. */
export function isBetaVotingClosedError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { code?: unknown; status?: unknown }
    if (typeof rec.code === 'string' && BETA_VOTING_CLOSED_CODES.has(rec.code)) {
      return true
    }
    if (rec.status === 404 || rec.status === 409 || rec.status === 410) {
      return true
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message: unknown }).message)
        : typeof error === 'string'
          ? error
          : ''
  const trimmed = message.trim()
  if (!trimmed) return false
  if (trimmed === BETA_VOTING_CLOSED_ERROR_CODE || BETA_VOTING_CLOSED_CODES.has(trimmed)) {
    return true
  }
  return BETA_VOTING_CLOSED_MESSAGE_RE.test(trimmed)
}

/** Whether the quiet bottom-left beta confirmation card is eligible to appear. */
export function isBetaPromptEligible(snapshot: BetaVerificationSnapshot | null): boolean {
  if (!snapshot) return false
  if (!snapshot.cloudEnabled || !snapshot.signedIn) return false
  if (snapshot.dismissedPrompt) return false
  const status = snapshot.status
  if (!isBetaVotingOpen(status)) return false
  if (status!.myVote !== null) return false
  const requiredMinutes = Math.max(status!.minActiveMinutes, snapshot.snoozedUntilMinutes ?? 0)
  return snapshot.activeMinutes >= requiredMinutes
}

/** Formats a summary's approval rate as an integer percentage (0-100), handling 0..1 or 0..100 inputs. */
export function betaApprovalPercent(summary: BetaVerificationSummary): number {
  const total = summary.totalVoters > 0 ? summary.totalVoters : summary.approves + summary.blocks
  if (total === 0) return 100
  const rate = summary.approvalRate
  if (Number.isFinite(rate) && rate >= 0) {
    if (rate > 1 || summary.minApprovalRate > 1) {
      return Math.max(0, Math.min(100, Math.round(rate)))
    }
    return Math.max(0, Math.min(100, Math.round(rate * 100)))
  }
  return Math.max(0, Math.min(100, Math.round((summary.approves / total) * 100)))
}

export type UpdateState =
  | { kind: 'off'; reason: 'development' | 'unsupported' }
  | { kind: 'idle'; checkedAt: number | null } // up to date, or not checked yet
  | { kind: 'checking'; manual: boolean }
  | { kind: 'available'; version: string; mode: 'install' | 'link' } // found, not downloading
  | { kind: 'moving'; version: string } // Update with readOnly set, moving the app first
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
  harnessInstalling?: boolean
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
  /** 活跃会话或终端探测未完整完成（例如宿主查询超时或处于过渡态），不得视为已确认空闲。 */
  probeIncomplete?: boolean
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
  // Where the app is, updates are not installed, so Update moves it to Applications first: a
  // read-only volume, or one other than the system's. Only macOS Install mode tests it.
  readOnly: boolean
  offSystemVolume?: true // readOnly is for a volume other than the system's
  current: string // the running version
  updatedFrom: string | null // set for the first launch after an update
  dismissed: string | null // the version whose notice was dismissed
  /** The version the user skipped on this computer, null for none; absent only from older hosts. */
  skipped?: string | null
  /** Skipped too late: macOS has prepared the update and installs it at the next quit. */
  skippedInstallsOnQuit?: true
  /** Discarded too late: macOS already prepared this version and installs it at the next quit. */
  discardedInstallsOnQuit?: string
  /** Set while the restart into the update waits for working sessions or running terminal commands to finish. */
  restartWhenIdle: { sessions: number; terminals?: number; harnessInstalling?: boolean } | null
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
  /** Active update channel (`'stable'` or `'beta'`); absent from older hosts. */
  channel?: UpdateChannel
  /** Download progress percentage (0-100) while downloading, null otherwise. */
  progress?: number | null
}

/**
 * Whether `version` is the one the user skipped on this computer. Only that very version is, by
 * semver precedence, so a newer one, or another one of the other channel, is offered as usual.
 */
export function isUpdateSkipped(
  status: Pick<UpdateStatus, 'skipped'> | null | undefined,
  version: string | null | undefined,
): boolean {
  return Boolean(
    status?.skipped && version && compareReleaseVersions(status.skipped, version) === 0,
  )
}

/** Whether nothing should remind of `version`: its notice was dismissed, or it was skipped. */
export function isUpdateSilenced(status: UpdateStatus, version: string): boolean {
  return status.dismissed === version || isUpdateSkipped(status, version)
}

/** The version found or downloaded, when it is the one the user skipped. */
export function skippedVersionOnOffer(status: UpdateStatus | null | undefined): string | null {
  const state = status?.state
  if (state?.kind !== 'available' && state?.kind !== 'ready') return null
  return isUpdateSkipped(status, state.version) ? state.version : null
}

/**
 * The skipped version Settings names: the one on offer, or the one kept while no check has found
 * any. Null once another version is on offer.
 */
export function shownSkippedVersion(status: UpdateStatus | null | undefined): string | null {
  return status?.state.kind === 'idle' ? (status.skipped ?? null) : skippedVersionOnOffer(status)
}

/** The version this computer can skip now; null when there is none or its Kettu is too old. */
export function skippableVersion(status: UpdateStatus | null | undefined): string | null {
  if (!status || status.skipped === undefined || status.restartWhenIdle) return null
  if (status.phase && !['available', 'ready', 'failed', 'cancelled'].includes(status.phase)) {
    return null
  }
  const { state } = status
  if (state.kind !== 'available' && state.kind !== 'ready') return null
  return isUpdateSkipped(status, state.version) ? null : state.version
}

/** A version a client asks to skip, normalized; null when it is none or not newer than `current`. */
export function skipTarget(value: unknown, current: string): string | null {
  const version = normalizeReleaseVersion(value)
  return version && compareReleaseVersions(version, current) > 0 ? version : null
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
 * desktop files would be lost, no detached/background terminal processes would be killed, and
 * busy-work probes completed reliably. Moving the app to update (`moving`) cannot wait.
 */
export function updateConfirmationChoices(
  busy: UpdateBusySummary,
  moving = false,
): UpdateConfirmationAction[] {
  const backgroundTerminals = busy.backgroundTerminals ?? 0
  const foregroundTerminals = Math.max(0, busy.terminals - backgroundTerminals)
  const canWait =
    !moving &&
    busy.unsavedFiles === 0 &&
    backgroundTerminals === 0 &&
    !busy.probeIncomplete &&
    (busy.waitableSessions > 0 || foregroundTerminals > 0 || busy.harnessInstalling === true)
  return canWait ? ['now', 'whenIdle', 'cancel'] : ['now', 'cancel']
}

/**
 * Whether a restart to update can wait for this working session: its turn and its subagents end
 * by themselves, unlike background commands and scheduled wakeups.
 */
export function restartWaitsFor(session: BusySession): boolean {
  return session.turnStartedAt !== null || (session.background?.subagents.length ?? 0) > 0
}

/**
 * Whether this client device is allowed to answer a remote host's pending confirmation prompt.
 * When both `selfDeviceId` and `confirmation.initiator.deviceId` are known, they must match so
 * another paired device never renders action buttons that HostAdmin will reject as `forbidden`.
 */
export function canAnswerUpdateConfirmation(
  confirmation: UpdateConfirmationRequest | null | undefined,
  selfDeviceId?: string | null,
): boolean {
  if (!confirmation || confirmation.initiator.kind !== 'remote') return false
  if (selfDeviceId && confirmation.initiator.deviceId) {
    return confirmation.initiator.deviceId === selfDeviceId
  }
  return true
}

/** Whether a remote host's live state satisfies the user's requested confirmation action. */
export function isConfirmationOutcomeSatisfied(
  action: UpdateConfirmationAction,
  status: UpdateStatus | null | undefined,
  hasActiveRestartOrCompleted: boolean,
): boolean {
  if (action === 'now') {
    return (
      hasActiveRestartOrCompleted ||
      status?.phase === 'restarting' ||
      status?.phase === 'awaiting_host_confirmation' ||
      (status?.phase === 'accepted' && !status.confirmation)
    )
  }
  if (action === 'whenIdle') {
    return (
      hasActiveRestartOrCompleted ||
      status?.phase === 'waiting_for_idle' ||
      (status?.restartWhenIdle ?? null) !== null ||
      status?.phase === 'restarting' ||
      status?.phase === 'awaiting_host_confirmation'
    )
  }
  return (
    !hasActiveRestartOrCompleted &&
    status !== undefined &&
    status !== null &&
    !status.confirmation &&
    status.phase !== 'waiting_for_idle' &&
    status.restartWhenIdle === null &&
    status.phase !== 'restarting' &&
    status.phase !== 'awaiting_host_confirmation'
  )
}

export type UpdateDialogWaitUnavailableReason =
  | 'host_unsupported'
  | 'unsaved_files'
  | 'background_terminals'
  | 'probe_incomplete'
  | 'other_initiator'

export type UpdateRestartErrorCode =
  | 'confirmation_required'
  | 'confirmation_other_initiator'
  | 'when_idle_unsupported'
  | 'when_idle_disallowed'
  | 'unsaved_files_confirmation_required'
  | 'confirmation_timeout'
  | 'confirmation_not_applied'
  | 'restart_failed'

/** Typed error emitted when a remote/web update restart or timing confirmation cannot complete. */
export class UpdateRestartError extends Error {
  constructor(
    readonly code: UpdateRestartErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'UpdateRestartError'
  }
}

export function isUpdateRestartError(
  error: unknown,
  code?: UpdateRestartErrorCode,
): error is UpdateRestartError {
  if (!(error instanceof UpdateRestartError)) return false
  return code === undefined || error.code === code
}

export interface UpdateDialogTimingInput {
  isWeb: boolean
  work: {
    sessions: readonly BusySession[]
    terminals: readonly BusyTerminal[]
    harnessInstalling?: boolean
    systemdCgroupKill?: boolean
  } | null
  status: Pick<UpdateStatus, 'phase' | 'confirmation' | 'restartWhenIdle'> | null
  /** Whether the connected remote host advertises `HostInfo.remoteUpdateFlow`. */
  hostSupportsConfirm: boolean | null
  /** This web client's paired device id, when known. */
  selfDeviceId?: string | null
}

export interface UpdateDialogTimingState {
  harnessInstalling?: boolean
  waiting: boolean
  busy: boolean
  waitable: boolean
  notWaited: boolean
  hasCgroupKillWarning: boolean
  ownsConfirmation: boolean
  blockedByOtherInitiator: boolean
  otherInitiatorName: string | null
  unsavedFiles: number
  probeIncomplete: boolean
  waitUnavailableReason: UpdateDialogWaitUnavailableReason | null
  useConfirmedRestart: boolean
}

/**
 * Derives UpdateDialog timing actions and pre-action notices for both Desktop and Web clients.
 * Desktop preserves local quit-flow behavior; Web aligns choices with host capabilities and any
 * active host timing confirmation (`awaiting_confirmation`).
 */
export function deriveUpdateDialogTiming(input: UpdateDialogTimingInput): UpdateDialogTimingState {
  const { isWeb, work, status, hostSupportsConfirm, selfDeviceId } = input
  const sessions = work?.sessions ?? []
  const terminals = work?.terminals ?? []
  const waiting = (status?.restartWhenIdle ?? null) !== null
  const workHasBackgroundTerminals = terminals.some((terminal) => terminal.background)
  const installing = isWeb && work?.harnessInstalling === true
  const workBusy = sessions.length + terminals.length > 0 || installing
  const workWaitable = !workHasBackgroundTerminals && (sessions.some(restartWaitsFor) || installing)

  if (!isWeb) {
    const notWaited = terminals.length > 0 || sessions.some((session) => !restartWaitsFor(session))
    return {
      waiting,
      busy: workBusy,
      waitable: workWaitable,
      notWaited,
      hasCgroupKillWarning: Boolean(work?.systemdCgroupKill && workHasBackgroundTerminals),
      ownsConfirmation: false,
      blockedByOtherInitiator: false,
      otherInitiatorName: null,
      unsavedFiles: 0,
      probeIncomplete: false,
      waitUnavailableReason: null,
      useConfirmedRestart: workBusy || waiting,
    }
  }

  const confirmation =
    status?.phase === 'awaiting_confirmation' ? (status.confirmation ?? null) : null
  const ownsConfirmation = Boolean(
    confirmation && canAnswerUpdateConfirmation(confirmation, selfDeviceId),
  )
  const blockedByOtherInitiator = Boolean(confirmation && !ownsConfirmation)
  const otherInitiatorName =
    blockedByOtherInitiator && confirmation?.initiator.kind === 'remote'
      ? confirmation.initiator.deviceName?.trim() || null
      : null

  const confirmationBusy = confirmation?.busy ?? null
  const unsavedFiles = ownsConfirmation ? (confirmationBusy?.unsavedFiles ?? 0) : 0
  const probeIncomplete = ownsConfirmation && confirmationBusy?.probeIncomplete === true
  const confBackgroundTerminals = ownsConfirmation
    ? (confirmationBusy?.backgroundTerminals ?? 0)
    : 0
  const hasBackgroundTerminals = workHasBackgroundTerminals || confBackgroundTerminals > 0
  const hasCgroupKillWarning = Boolean(
    (work?.systemdCgroupKill || (ownsConfirmation && confirmationBusy?.systemdCgroupKill)) &&
    hasBackgroundTerminals,
  )
  const confirmationHasBusy = Boolean(
    ownsConfirmation &&
    confirmationBusy &&
    (confirmationBusy.sessions > 0 ||
      confirmationBusy.harnessInstalling === true ||
      confirmationBusy.terminals > 0 ||
      confirmationBusy.unsavedFiles > 0 ||
      confirmationBusy.probeIncomplete === true),
  )
  const busy = workBusy || confirmationHasBusy

  let waitable = false
  let waitUnavailableReason: UpdateDialogWaitUnavailableReason | null = null

  if (!waiting) {
    if (ownsConfirmation && confirmation) {
      if (confirmation.choices.includes('whenIdle')) {
        waitable = true
      } else if (unsavedFiles > 0) {
        waitUnavailableReason = 'unsaved_files'
      } else if (probeIncomplete) {
        waitUnavailableReason = 'probe_incomplete'
      } else if (confBackgroundTerminals > 0 && !workHasBackgroundTerminals) {
        waitUnavailableReason = 'background_terminals'
      }
    } else if (blockedByOtherInitiator) {
      waitUnavailableReason = 'other_initiator'
      if (hostSupportsConfirm !== false) {
        waitable = workWaitable
      }
    } else if (workWaitable) {
      if (hostSupportsConfirm === false) {
        waitable = false
        waitUnavailableReason = 'host_unsupported'
      } else {
        waitable = true
      }
    }
  }

  const nonWaitableSessions = sessions.some((session) => !restartWaitsFor(session))
  const confNonWaitableSessions = Boolean(
    ownsConfirmation &&
    confirmationBusy &&
    confirmationBusy.sessions > confirmationBusy.waitableSessions,
  )
  const notWaited =
    terminals.length > 0 ||
    nonWaitableSessions ||
    confNonWaitableSessions ||
    Boolean(ownsConfirmation && (confirmationBusy?.terminals ?? 0) > 0)

  return {
    harnessInstalling:
      installing ||
      status?.restartWhenIdle?.harnessInstalling === true ||
      (ownsConfirmation && confirmationBusy?.harnessInstalling === true),
    waiting,
    busy,
    waitable,
    notWaited,
    hasCgroupKillWarning,
    ownsConfirmation,
    blockedByOtherInitiator,
    otherInitiatorName,
    unsavedFiles,
    probeIncomplete,
    waitUnavailableReason,
    useConfirmedRestart: busy || waiting || ownsConfirmation,
  }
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

export type ReleaseHighlightLang = 'zh' | 'en'
export type ReleaseHighlightTheme = 'light' | 'dark'

export interface ReleaseHighlightRequestOptions {
  lang: ReleaseHighlightLang
  theme: ReleaseHighlightTheme
  /** Bypass negative miss cache when retrying. */
  revalidate?: boolean
}

export function isReleaseHighlightLang(value: unknown): value is ReleaseHighlightLang {
  return value === 'zh' || value === 'en'
}

export function isReleaseHighlightTheme(value: unknown): value is ReleaseHighlightTheme {
  return value === 'light' || value === 'dark'
}

/** 跨版本区间聚合更新日志结果，按版本号倒序排列（最新在前）。 */
export interface ReleaseNotesRange {
  /** 起始版本（不含）；单版本查看或未提供有效旧版本时为 null。 */
  fromVersion: string | null
  /** 目标版本（含），归一化后的 semver（不含前导 v）。 */
  toVersion: string
  /** 区间 (fromVersion, toVersion] 内的发布日志列表（按版本号倒序）。 */
  releases: ReleaseNotes[]
  /** 是否因离线、限流或网络异常回退为部分/单版本结果。 */
  partial?: boolean
  /** Versions of the range known to be left out of `releases`, newest first. */
  missing?: string[]
  /** 区间内是否存在超过最大条数上限而截断的更早版本。 */
  truncated?: boolean
}

export interface ReleaseNotesRangeRequestOptions extends ReleaseNotesRequestOptions {
  /** 起始版本（不含）；缺失或大于等于目标版本时按单版本处理。 */
  fromVersion?: string | null
  /** 最多返回的区间版本条数（受上限约束，默认 20）。 */
  limit?: number
}

/** 跨版本聚合视图默认最多展示的发布版本数量，避免超长历史拖慢渲染与网络。 */
export const MAX_RELEASE_NOTES_RANGE_COUNT = 20

const RELEASE_VERSION_MAX_LENGTH = 64
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SEMVER_PARSE_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i

export interface ParsedReleaseVersion {
  major: number
  minor: number
  patch: number
  pre: string[]
}

/** 解析 semver 版本号（允许前导 `v` 与可选 build metadata）；非法格式返回 null。 */
export function parseReleaseVersion(version: string): ParsedReleaseVersion | null {
  const match = SEMVER_PARSE_PATTERN.exec(version.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

/** Semver 比较：`a < b` 返回负数，`a > b` 返回正数，相等返回 0，任一无效返回 NaN。 */
export function compareReleaseVersions(a: string, b: string): number {
  const left = parseReleaseVersion(a)
  const right = parseReleaseVersion(b)
  if (!left || !right) return Number.NaN
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.pre.length === 0 || right.pre.length === 0) return right.pre.length - left.pre.length
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i]
    const y = right.pre[i]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y)
    if (numeric && Number(x) !== Number(y)) return Number(x) - Number(y)
    if (!numeric && x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** 判断版本号是否包含 prerelease 标识（如 `0.2.0-beta.1`）。 */
export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseReleaseVersion(version)
  return parsed !== null && parsed.pre.length > 0
}

/**
 * 判断 `fromVersion -> toVersion` 是否为相邻单个 patch 正式版升级（如 `0.1.58 -> 0.1.59`）。
 * 此类升级区间 `(from, to]` 仅包含目标版本本身，无需额外拉取版本列表。
 */
export function isAdjacentPatchUpgrade(fromVersion: string, toVersion: string): boolean {
  const from = parseReleaseVersion(fromVersion)
  const to = parseReleaseVersion(toVersion)
  if (!from || !to) return false
  if (from.pre.length > 0 || to.pre.length > 0) return false
  return from.major === to.major && from.minor === to.minor && to.patch === from.patch + 1
}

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
export const GITHUB_RELEASES_LIST_API_URL = 'https://api.github.com/repos/KettuAI/Kettu/releases'
export const GITHUB_RELEASE_API_URL = `${GITHUB_RELEASES_LIST_API_URL}/tags`

export function releaseUrl(version: string): string {
  const normalized = normalizeReleaseVersion(version) ?? version.replace(/^v/i, '')
  return `${RELEASES_URL}/tag/v${normalized}`
}

/** 生成两个版本间的 GitHub Compare 页面链接，用于区间外链查看完整提交与变更。 */
export function releaseCompareUrl(fromVersion: string, toVersion: string): string {
  const from = normalizeReleaseVersion(fromVersion) ?? fromVersion.replace(/^v/i, '')
  const to = normalizeReleaseVersion(toVersion) ?? toVersion.replace(/^v/i, '')
  return `https://github.com/KettuAI/Kettu/compare/v${encodeURIComponent(from)}...v${encodeURIComponent(to)}`
}

export function releaseApiUrl(version: string): string {
  const normalized = normalizeReleaseVersion(version)
  if (!normalized) throw new Error(`Invalid release version: ${version}`)
  return `${GITHUB_RELEASE_API_URL}/v${encodeURIComponent(normalized)}`
}

export function releaseIssueUrl(number: number | string): string {
  return `https://github.com/KettuAI/Kettu/issues/${number}`
}

/** Where the in-app release notes modal was opened from, controlling header badges, error copy, and footer CTAs. */
export type ReleaseNotesContext = 'updated' | 'pending' | 'available' | 'about'

/** Error body state for a failed release-notes load in the in-app release notes modal. */
export type ReleaseNotesErrorBodyKind = 'installed' | 'pending' | 'available'

/** Semantic eyebrow classification for the in-app release notes modal header. */
export type ReleaseNotesEyebrowState = 'pending' | 'updated' | 'available' | 'about'

function releaseVersionKey(version: string): string {
  return normalizeReleaseVersion(version) ?? version.replace(/^v/i, '')
}

/** Whether two release version strings refer to the same normalized release version. */
export function isSameReleaseVersion(a: string, b: string): boolean {
  return releaseVersionKey(a) === releaseVersionKey(b)
}

/**
 * Classifies the release-notes modal header eyebrow state so undownloaded available updates,
 * non-restartable pending targets, and versions differing from `currentVersion` are never
 * labeled as the currently installed version.
 */
export function resolveReleaseNotesEyebrowState(input: {
  context: ReleaseNotesContext
  canRestart: boolean
  version?: string | null
  fromVersion?: string | null
  currentVersion?: string | null
}): ReleaseNotesEyebrowState {
  if (input.context === 'pending' && input.canRestart) return 'pending'
  if (input.context === 'available' || input.context === 'pending') return 'available'

  const normalizedVersion = input.version ? releaseVersionKey(input.version) : null
  if (normalizedVersion && input.currentVersion) {
    if (!isSameReleaseVersion(normalizedVersion, input.currentVersion)) {
      return 'available'
    }
  }
  if (input.context === 'updated') return 'updated'
  if (input.fromVersion) {
    if (!normalizedVersion) return 'available'
    const normalizedFrom = releaseVersionKey(input.fromVersion)
    if (compareReleaseVersions(normalizedFrom, normalizedVersion) < 0) {
      return 'available'
    }
  }
  return 'about'
}

/**
 * Resolves which error body copy applies when loading release notes fails.
 * Only claims the version is installed when viewing the installed version itself; undownloaded
 * available updates and non-restartable pending updates fall back to `'available'`.
 */
export function resolveReleaseNotesErrorBodyKind(input: {
  context: ReleaseNotesContext
  canRestart: boolean
  version?: string | null
  fromVersion?: string | null
  currentVersion?: string | null
}): ReleaseNotesErrorBodyKind {
  const state = resolveReleaseNotesEyebrowState(input)
  if (state === 'pending') return 'pending'
  if (state === 'available') return 'available'
  return 'installed'
}

const READY_RELEASE_NOTES_PHASES = new Set([
  'ready',
  'ready_self_hold',
  'awaiting_confirmation',
  'waiting_idle',
  'awaiting_host',
  'restarting',
])

/**
 * Builds the release notes modal target for the local computer row in Settings > Updates.
 */
export function resolveSelfFleetReleaseNotesTarget(input: {
  currentVersion: string
  targetVersion: string | null | undefined
  phase: string
  localState?: UpdateState | null
}): { version: string; fromVersion: string | null; context: ReleaseNotesContext } {
  const { currentVersion, targetVersion, phase, localState } = input
  if (!targetVersion || isSameReleaseVersion(targetVersion, currentVersion)) {
    return { version: currentVersion, fromVersion: null, context: 'about' }
  }
  const isReady =
    READY_RELEASE_NOTES_PHASES.has(phase) ||
    (localState?.kind === 'ready' && isSameReleaseVersion(localState.version, targetVersion))
  return {
    version: targetVersion,
    fromVersion: currentVersion,
    context: isReady ? 'pending' : 'available',
  }
}

/**
 * Builds the release notes modal target from the local updater status (e.g. account menu).
 */
export function resolveUpdateStatusReleaseNotesTarget(
  status: Pick<UpdateStatus, 'current' | 'updatedFrom' | 'state'> | null,
): { version: string; fromVersion: string | null; context: ReleaseNotesContext } | null {
  if (!status) return null
  const { current, state } = status
  if ('version' in state) {
    const version = state.version
    const isInstalled = Boolean(current && isSameReleaseVersion(current, version))
    const fromVersion = current && !isInstalled ? current : null
    if (isInstalled) {
      return { version, fromVersion: null, context: 'about' }
    }
    return {
      version,
      fromVersion,
      context: state.kind === 'ready' ? 'pending' : 'available',
    }
  }
  if (!current) return null
  return {
    version: current,
    fromVersion: status.updatedFrom ?? null,
    context: status.updatedFrom ? 'updated' : 'about',
  }
}

/**
 * Builds the release notes modal target for a fleet-wide highest target version (e.g. sidebar card).
 */
export function resolveFleetTargetReleaseNotesTarget(input: {
  targetVersion: string
  currentVersion: string | null
  localState?: UpdateState | null
}): { version: string; fromVersion: string | null; context: ReleaseNotesContext } {
  const { targetVersion, currentVersion, localState } = input
  const isLocalInstalled = Boolean(
    currentVersion && isSameReleaseVersion(currentVersion, targetVersion),
  )
  const isLocalReady =
    localState?.kind === 'ready' && isSameReleaseVersion(localState.version, targetVersion)
  return {
    version: targetVersion,
    fromVersion: currentVersion && !isLocalInstalled ? currentVersion : null,
    context: isLocalInstalled ? 'about' : isLocalReady ? 'pending' : 'available',
  }
}

/**
 * Builds the release notes modal target from an app update notice (update card or review popover).
 */
export function resolveAppNoticeReleaseNotesTarget(input: {
  notice:
    | { kind: 'ready' | 'available' | 'moving' | 'link' | 'downloading'; version: string }
    | { kind: 'updated'; version: string; from: string }
  currentVersion: string | null
}): { version: string; fromVersion: string | null; context: ReleaseNotesContext } {
  const { notice, currentVersion } = input
  if (notice.kind === 'updated') {
    return {
      version: notice.version,
      fromVersion: notice.from,
      context: 'updated',
    }
  }
  const isInstalled = Boolean(
    currentVersion && isSameReleaseVersion(currentVersion, notice.version),
  )
  const fromVersion = currentVersion && !isInstalled ? currentVersion : null
  if (isInstalled) {
    return { version: notice.version, fromVersion: null, context: 'about' }
  }
  return {
    version: notice.version,
    fromVersion,
    context: notice.kind === 'ready' ? 'pending' : 'available',
  }
}

/**
 * Returns whether closing the in-app release notes modal should mark the post-update sidebar
 * notice as read and dismiss it. Only `'updated'` sessions for the currently running updated
 * version auto-dismiss the notice; Settings > About, available-update, and pending-update previews
 * stay untouched.
 */
export function shouldDismissUpdatedNoticeOnReleaseNotesClose(
  target: { version: string; context: ReleaseNotesContext } | null,
  status: Pick<UpdateStatus, 'current' | 'updatedFrom'> | null,
): boolean {
  if (!target || target.context !== 'updated') return false
  if (!status?.updatedFrom) return false
  return isSameReleaseVersion(target.version, status.current)
}

export interface UpdateModalsState<TTarget = { version: string; context: ReleaseNotesContext }> {
  dialogOpen: boolean
  releaseNotesTarget: TTarget | null
}

/**
 * Transitions the update prompt open state without allowing the release notes modal to stay open
 * alongside it.
 */
export function transitionUpdateDialogOpen<TTarget>(
  current: UpdateModalsState<TTarget>,
  open: boolean,
): UpdateModalsState<TTarget> {
  return open
    ? { dialogOpen: true, releaseNotesTarget: null }
    : { dialogOpen: false, releaseNotesTarget: current.releaseNotesTarget }
}

/**
 * Transitions modal state when opening release notes so it never stacks above the update prompt.
 */
export function transitionReleaseNotesOpen<TTarget>(target: TTarget): UpdateModalsState<TTarget> {
  return { dialogOpen: false, releaseNotesTarget: target }
}

/**
 * Whether the Settings > Updates page header should render its action bar (including the
 * "Check for updates" button). Applies to both desktop and web clients whenever the connected
 * host supports updates and its updater is not turned off.
 */
export function shouldShowUpdatesHeroActions(input: {
  hasRemoteHosts: boolean
  updatable: boolean | null
  statusKind: UpdateState['kind'] | null
}): boolean {
  return input.hasRemoteHosts || (input.updatable !== false && input.statusKind !== 'off')
}

export interface AboutUpdatesSummaryInput {
  isWeb: boolean
  status: UpdateStatus | null
  justChecked?: boolean
  updatable?: boolean | null
  githubOnly?: boolean
  fleetAttentionCount?: number
  fleetAvailableCount?: number
  fleetLastCheckedAt?: number | null
}

export type AboutUpdatesSummary =
  | { kind: 'attention'; count: number; showDot: true; highlight: true; checkedAt: null }
  | { kind: 'available'; count: number; showDot: false; highlight: true; checkedAt: null }
  | { kind: 'none'; showDot: false; highlight: false; checkedAt: null }
  | { kind: 'notChecked'; showDot: false; highlight: false; checkedAt: null }
  | { kind: 'checking'; showDot: false; highlight: false; checkedAt: null }
  | { kind: 'downloading'; version: string; showDot: false; highlight: false; checkedAt: null }
  | { kind: 'moving'; showDot: false; highlight: false; checkedAt: null }
  | {
      kind: 'failed' | 'moveFailed' | 'githubUnreachable'
      showDot: true
      highlight: true
      checkedAt: null
    }
  | {
      kind: 'offDevelopment' | 'offPackageManager'
      showDot: false
      highlight: false
      checkedAt: null
    }
  | { kind: 'upToDate'; showDot: false; highlight: false; checkedAt: number | null }

/**
 * Derives the Settings > About update summary state so Web and Desktop only claim "up to date"
 * after a check has actually succeeded (showing the last-checked timestamp when available),
 * rather than falling back to "up to date" for unchecked idle, checking, error, or off states.
 */
export function deriveAboutUpdatesSummary(input: AboutUpdatesSummaryInput): AboutUpdatesSummary {
  const attentionCount = !input.isWeb ? (input.fleetAttentionCount ?? 0) : 0
  if (attentionCount > 0) {
    return {
      kind: 'attention',
      count: attentionCount,
      showDot: true,
      highlight: true,
      checkedAt: null,
    }
  }
  const fleetAvailableCount = !input.isWeb ? (input.fleetAvailableCount ?? 0) : 0
  if (fleetAvailableCount > 0) {
    return {
      kind: 'available',
      count: fleetAvailableCount,
      showDot: false,
      highlight: true,
      checkedAt: null,
    }
  }
  if (input.updatable === false) {
    return { kind: 'none', showDot: false, highlight: false, checkedAt: null }
  }
  const state = input.status?.state ?? null
  if (!state) {
    return { kind: 'notChecked', showDot: false, highlight: false, checkedAt: null }
  }
  switch (state.kind) {
    case 'available':
    case 'ready':
      return { kind: 'available', count: 1, showDot: false, highlight: true, checkedAt: null }
    case 'downloading':
      return {
        kind: 'downloading',
        version: state.version,
        showDot: false,
        highlight: false,
        checkedAt: null,
      }
    case 'moving':
      return { kind: 'moving', showDot: false, highlight: false, checkedAt: null }
    case 'checking':
      return { kind: 'checking', showDot: false, highlight: false, checkedAt: null }
    case 'error':
      return {
        kind: state.move
          ? 'moveFailed'
          : state.githubUnreachable && input.githubOnly
            ? 'githubUnreachable'
            : 'failed',
        showDot: true,
        highlight: true,
        checkedAt: null,
      }
    case 'off':
      return {
        kind: state.reason === 'development' ? 'offDevelopment' : 'offPackageManager',
        showDot: false,
        highlight: false,
        checkedAt: null,
      }
    case 'idle': {
      const checkedAt =
        state.checkedAt ?? (!input.isWeb ? (input.fleetLastCheckedAt ?? null) : null)
      if (input.justChecked || checkedAt !== null) {
        return { kind: 'upToDate', showDot: false, highlight: false, checkedAt }
      }
      return { kind: 'notChecked', showDot: false, highlight: false, checkedAt: null }
    }
  }
}
