// Pure state model and policy rules for orchestrating Kettu client updates across this computer
// and all paired remote hosts (desktop apps, service daemons, and SSH-managed daemons).

import type { Platform } from './platform'
import type { HostInfo } from './remote/host-admin'
import type { HostStatus, SshManageResult } from './remote/hosts'
import {
  canAnswerUpdateConfirmation,
  isConfirmationOutcomeSatisfied,
  isPrereleaseVersion,
  isUpdateSkipped,
  parseReleaseVersion,
  type UpdateBusyTerminalDetail,
  type UpdateChannel,
  type UpdateConfirmationAction,
  type UpdateConfirmationRequest,
  type UpdateHostConfirmation,
  type UpdateStatus,
} from './updates'

export { canAnswerUpdateConfirmation, isConfirmationOutcomeSatisfied }

export interface FleetVersionByChannel {
  stable: string | null
  beta: string | null
}

/** Normalized update channel for a status (`'beta'` only when explicitly reported as `'beta'`). */
export function updateChannelOf(status: UpdateStatus | null | undefined): UpdateChannel {
  return status?.channel === 'beta' ? 'beta' : 'stable'
}

/**
 * Effective release channel of a candidate version. Any prerelease version string (e.g.
 * `0.1.86-beta` or `0.1.86-beta.1`) always belongs to `'beta'`, even if its declared channel was
 * omitted or defaulted to `'stable'`.
 */
export function effectiveFleetVersionChannel(
  version: string | null | undefined,
  declaredChannel: UpdateChannel = 'stable',
): UpdateChannel {
  if (declaredChannel === 'beta') return 'beta'
  return version && isPrereleaseVersion(version) ? 'beta' : 'stable'
}

/**
 * Whether a fleet target version originating from `sourceChannel` applies to a node on
 * `nodeChannel`. Beta nodes also see stable releases, while stable nodes never see beta releases.
 */
export function isFleetChannelCompatible(
  nodeChannel: UpdateChannel,
  sourceChannel: UpdateChannel,
): boolean {
  return nodeChannel === sourceChannel || (nodeChannel === 'beta' && sourceChannel === 'stable')
}

/** Highest known fleet version applicable to a node on `channel`. */
export function fleetLatestForChannel(
  latestByChannel: FleetVersionByChannel,
  channel: UpdateChannel,
): string | null {
  const stable =
    latestByChannel.stable && !isPrereleaseVersion(latestByChannel.stable)
      ? latestByChannel.stable
      : null
  if (channel === 'stable') return stable
  if (!stable) return latestByChannel.beta
  if (!latestByChannel.beta) return stable
  return compareFleetVersions(latestByChannel.beta, stable) >= 0 ? latestByChannel.beta : stable
}

export interface FleetLatestByChannelInput {
  localChannel: UpdateChannel
  localCurrent: string | null
  localTarget: string | null
  localIsActiveBeta?: boolean
  localIsDev?: boolean
  remoteStatuses: readonly UpdateStatus[]
  /** Legacy daemons without remote `updates` RPC (`hostInfo.updates === false`). */
  legacyRemoteVersions?: readonly {
    version: string
    updates: boolean
    updatesUnavailableReason?: HostInfo['updatesUnavailableReason']
  }[]
}

function isDevPlaceholderVersion(version: string | null | undefined): boolean {
  const triplet = parseSemverTriplet(version)
  return triplet !== null && triplet[0] === 0 && triplet[1] === 0 && triplet[2] === 0
}

/**
 * Computes the highest known version per release channel across the local computer and paired
 * remote hosts without letting beta, prerelease, development, or unmanaged container/foreground
 * versions bleed into the `stable` channel.
 */
export function computeFleetLatestByChannel(
  input: FleetLatestByChannelInput,
): FleetVersionByChannel {
  let stable: string | null = null
  let beta: string | null = null
  const consider = (declaredChannel: UpdateChannel, candidate: string | null | undefined): void => {
    if (!candidate || isDevPlaceholderVersion(candidate)) return
    const channel = effectiveFleetVersionChannel(candidate, declaredChannel)
    if (channel === 'beta') {
      if (!beta || compareFleetVersions(candidate, beta) > 0) beta = candidate
    } else if (!stable || compareFleetVersions(candidate, stable) > 0) {
      stable = candidate
    }
  }

  if (!input.localIsDev) {
    if (input.localTarget) consider(input.localChannel, input.localTarget)
    consider(input.localIsActiveBeta ? 'beta' : input.localChannel, input.localCurrent)
  }

  for (const status of input.remoteStatuses) {
    if (status.state.kind === 'off') continue
    const ch = updateChannelOf(status)
    const target = targetVersionOf(status)
    if (target) consider(ch, target)
    consider(ch, status.current)
  }

  for (const entry of input.legacyRemoteVersions ?? []) {
    // Only true legacy daemons (pre-channel releases without `updatesUnavailableReason`) track
    // stable reliably; containers, foreground daemons, dev builds, and package-manager installs
    // may run beta or unreleased builds without reporting an UpdateStatus channel.
    if (entry.updates || entry.updatesUnavailableReason) continue
    consider('stable', entry.version)
  }

  return { stable, beta }
}

/**
 * Whether this desktop computer's running version may be offered as an SSH/WSL upgrade target for
 * a remote host, strictly enforcing channel isolation so a beta desktop build never offers to
 * overwrite a stable-channel host.
 */
export function canOfferSelfVersionToHost(input: {
  hostVersion: string | null | undefined
  remoteStatus: UpdateStatus | null | undefined
  selfVersion: string | null | undefined
  selfChannel: UpdateChannel
}): boolean {
  const { hostVersion, remoteStatus, selfVersion, selfChannel } = input
  if (!selfVersion || !hostVersion || isDevPlaceholderVersion(selfVersion)) return false
  const remoteChannel = updateChannelOf(remoteStatus)
  const effectiveSelfChannel = effectiveFleetVersionChannel(selfVersion, selfChannel)
  if (!isFleetChannelCompatible(remoteChannel, effectiveSelfChannel)) return false
  return compareFleetVersions(selfVersion, hostVersion) > 0
}

/**
 * Whether a host's own updater failed to check for or download a release. A WSL distribution on
 * this machine then updates through this computer, which downloads the package itself.
 */
export function failedToReachReleases(status: UpdateStatus | null | undefined): boolean {
  if (status?.state.kind !== 'error') return false
  const code = status.outcome?.code
  return code === 'check_failed' || code === 'download_failed'
}

export type FleetUpdateStrategy = 'whenIdle' | 'now' | 'downloadOnly'

export type FleetNodeChannel =
  'local' | 'remote-admin' | 'ssh' | 'manual-daemon' | 'manual-link' | 'unsupported' | 'offline'

export type FleetNodePhase =
  | 'unknown'
  | 'checking'
  | 'uptodate'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'ready_self_hold'
  | 'awaiting_confirmation'
  | 'waiting_idle'
  | 'awaiting_host'
  | 'restarting'
  | 'updated'
  | 'failed'
  | 'skipped'

export type FleetSkipReason =
  | 'offline'
  | 'uptodate'
  | 'development'
  | 'package_manager'
  | 'link_only'
  | 'old_daemon'
  | 'foreground'
  | 'container'
  | 'version_skipped' // the user skipped this version on that computer

/** Whether a skip reason represents a daemon/container requiring manual CLI update guidance. */
export function isManualDaemonSkipReason(
  reason: FleetSkipReason | null | undefined,
): reason is 'old_daemon' | 'foreground' | 'container' {
  return reason === 'old_daemon' || reason === 'foreground' || reason === 'container'
}

/** Whether a skip reason surfaces as an actionable manual update task when trailing a release. */
export function isActionableManualSkipReason(
  reason: FleetSkipReason | null | undefined,
): reason is 'old_daemon' | 'foreground' | 'container' | 'link_only' {
  return isManualDaemonSkipReason(reason) || reason === 'link_only'
}

/** Manual image pull command suggested for a containerized daemon trailing `targetVersion`. */
export function containerManualUpdateCommand(targetVersion: string | null | undefined): string {
  return targetVersion
    ? `docker pull ghcr.io/kettuai/kettu:${targetVersion}`
    : 'docker pull ghcr.io/kettuai/kettu'
}

export interface FleetRestartSession {
  fromVersion: string
  targetVersion: string | null
  startedAt: number
  sawDisconnect: boolean
}

export interface FleetSshState {
  state: 'updating' | 'failed'
  version: string
  result?: Extract<SshManageResult, { ok: false }>
}

export interface FleetLegacySshWaiting {
  targetVersion: string
  sessions: number
  /** Busy terminals, the background ones included. */
  terminals: number
  backgroundTerminals: number
}

export interface FleetNodeInput {
  id: string | null
  name: string
  platform: Platform
  isSelf: boolean
  currentVersion: string
  connection: HostStatus['connection'] | null
  hasSsh: boolean
  hostInfo: HostInfo | null
  status: UpdateStatus | null
  sshUpdate: FleetSshState | null
  /** A WSL distribution on this machine, which this computer can update itself. */
  isLocalWsl?: boolean
  /** True while this computer installs its version inside the WSL distribution. */
  wslUpdating?: boolean
  /** Set while a legacy SSH daemon auto-update waits for active sessions/terminals to finish. */
  legacySshWaiting?: FleetLegacySshWaiting | null
  restartSession: FleetRestartSession | null
  completedFromVersion: string | null
  completedToVersion: string | null
  localError: string | null
  busySessions: number
  /** Latest known target version across the fleet, used to tell whether a host trails. */
  fleetLatestVersion: string | null
  /** Release channel that `fleetLatestVersion` belongs to (defaults to `'stable'`). */
  fleetLatestChannel?: UpdateChannel
  /** Currently running local desktop version, which is the version an SSH fallback update installs. */
  selfVersion?: string | null
  /** Release channel of the running local desktop build (defaults to `'stable'`). */
  selfChannel?: UpdateChannel
  /**
   * Highest fleet version against which this remote host explicitly ran `updates.check` on its own
   * channel and returned `idle` (no update available), preventing UI bounce-back loops.
   */
  confirmedIdleVersion?: string | null
  /** True when this host is actively participating in a batch initiated from this client. */
  inBatch: boolean
  /** True when the user explicitly skipped this host during the current batch. */
  batchSkipped: boolean
  /** True while this client is starting an update of this host: its check, then its download. */
  updating?: boolean
  now: number
}

export interface FleetNodeSnapshot {
  id: string | null
  name: string
  platform: Platform
  isSelf: boolean
  currentVersion: string
  targetVersion: string | null
  channel: FleetNodeChannel
  phase: FleetNodePhase
  progress: number | null
  status: UpdateStatus | null
  hostInfo: HostInfo | null
  busySessions: number
  busyTerminals: number
  /** 已脱离前台或位于服务 cgroup 内的后台终端进程数（如 nohup/setsid）。 */
  backgroundTerminals: number
  /** 受重启影响的终端与后台进程摘要，供确认卡片展示。 */
  terminalDetails: UpdateBusyTerminalDetail[]
  /** 是否处于 Linux systemd KillMode=mixed cgroup 强杀环境。 */
  systemdCgroupKill: boolean
  unsavedFiles: number
  confirmation: UpdateConfirmationRequest | null
  hostConfirmation: UpdateHostConfirmation | null
  restartStartedAt: number | null
  restartTimedOut: boolean
  error: string | null
  logDetail: string | null
  skipReason: FleetSkipReason | null
  manualCommand: string | null
  /** Whether clicking "Update all" includes this node. */
  canTrigger: boolean
  /** Whether this node is part of the actionable fleet card list (vs collapsed skipped section). */
  inPrimaryList: boolean
  /** True when this host is actively participating in a batch initiated from this client. */
  inBatch?: boolean
  /** True while an update of this host is starting, before its download. */
  updating?: boolean
  updatedFrom: string | null
}

export type FleetOverallPhase =
  'idle' | 'checking' | 'available' | 'running' | 'attention' | 'self_ready' | 'done'

export interface FleetSummary {
  nodes: FleetNodeSnapshot[]
  primaryNodes: FleetNodeSnapshot[]
  skippedNodes: FleetNodeSnapshot[]
  highestTargetVersion: string | null
  overallPhase: FleetOverallPhase
  progressPercent: number
  shouldHoldSelfRestart: boolean
  /** Remote host display names currently holding back local restart during an active batch. */
  selfRestartHoldHosts: string[]
  counts: {
    total: number
    triggerable: number
    active: number
    updated: number
    waitingIdle: number
    needsAttention: number
    failed: number
    skipped: number
    offline: number
    manual: number
    uptodate: number
  }
}

/** Timeout after which a restarting host shows a gentle prompt or settles if still online on old version. */
export const FLEET_RESTART_TIMEOUT_MS = 90_000

/** Hard upper lifetime after which a tracked restart session expires even if the host stays offline. */
export const FLEET_RESTART_SESSION_TTL_MS = 15 * 60 * 1000

/** Age after which an idle remote host's last update check is treated as stale and refreshed. */
export const FLEET_REMOTE_CHECK_STALE_MS = 60 * 60 * 1000

/** Machine-readable error code when a remote restart finishes or times out without advancing version. */
export const FLEET_RESTART_INCOMPLETE_ERROR = 'restart_incomplete'

/** Machine-readable error code when an `updates.confirm` RPC times out without a response. */
export const FLEET_CONFIRM_TIMEOUT_ERROR = 'confirm_timeout'

/** Machine-readable error code when the remote host stays on the same confirmation after confirm. */
export const FLEET_CONFIRM_NOT_APPLIED_ERROR = 'confirm_not_applied'

/** Machine-readable error code when a remote host did not start an update after `updates.download`. */
export const FLEET_UPDATE_NOT_STARTED_ERROR = 'update_not_started'

/** Machine-readable error code when a beta desktop refuses to push over a stable legacy SSH host. */
export const FLEET_CHANNEL_MISMATCH_ERROR = 'channel_mismatch'

/** Machine-readable error code when another change, such as an update, already runs on the host. */
export const FLEET_HOST_BUSY_ERROR = 'busy'

/** Machine-readable error code when what runs on a host could not be read before its restart. */
export const FLEET_WORK_CHECK_FAILED_ERROR = 'work_check_failed'

export type RemoteUpdateTriggerOutcome =
  | { kind: 'started' }
  | { kind: 'up_to_date' }
  | { kind: 'manual_link' }
  | { kind: 'unsupported' }
  | { kind: 'failed'; error: string }

/**
 * Classifies the `UpdateStatus` returned by a remote host after `updates.download` so callers
 * never treat a silent rejection or channel-empty `idle` response as a no-op.
 */
export function evaluateRemoteUpdateResponse(
  status: UpdateStatus | null | undefined,
): RemoteUpdateTriggerOutcome {
  if (!status) return { kind: 'failed', error: FLEET_UPDATE_NOT_STARTED_ERROR }
  if (
    status.phase === 'accepted' ||
    status.phase === 'downloading' ||
    status.phase === 'moving' ||
    status.phase === 'awaiting_confirmation' ||
    status.phase === 'waiting_for_idle' ||
    status.phase === 'awaiting_host_confirmation' ||
    status.phase === 'restarting' ||
    status.state.kind === 'downloading' ||
    status.state.kind === 'moving' ||
    status.state.kind === 'ready'
  ) {
    return { kind: 'started' }
  }
  if (status.state.kind === 'off') return { kind: 'unsupported' }
  if (
    status.mode === 'link' ||
    (status.state.kind === 'available' && status.state.mode === 'link')
  ) {
    return { kind: 'manual_link' }
  }
  if (status.state.kind === 'idle') return { kind: 'up_to_date' }
  if (status.state.kind === 'error') {
    return { kind: 'failed', error: status.state.message || FLEET_UPDATE_NOT_STARTED_ERROR }
  }
  if (status.phase === 'failed') {
    return {
      kind: 'failed',
      error: status.outcome?.message || status.outcome?.code || FLEET_UPDATE_NOT_STARTED_ERROR,
    }
  }
  return { kind: 'failed', error: FLEET_UPDATE_NOT_STARTED_ERROR }
}

/**
 * Whether a cached remote `UpdateStatus` snapshot predates a newer live daemon/host version
 * (for example after an out-of-band CLI upgrade and reconnect), so its pending confirmation or
 * ready state must not linger in the UI.
 */
export function isStaleRemoteUpdateStatus(
  status: UpdateStatus | null | undefined,
  liveVersion: string | null | undefined,
): boolean {
  return Boolean(status && liveVersion && compareFleetVersions(liveVersion, status.current) > 0)
}

/**
 * Whether a paired remote host whose daemon supports `updates.*` RPC should be asked to run
 * `updates.check` upon connection or refresh (never checked yet, check is stale, or its reported
 * version trails the highest version already known across the fleet).
 */
export function needsRemoteUpdateCheck(
  status: UpdateStatus | null,
  now: number,
  options?: {
    staleMs?: number
    fleetLatestVersion?: string | null
    fleetLatestChannel?: UpdateChannel
    fleetLatestByChannel?: FleetVersionByChannel
    confirmedIdleVersion?: string | null
  },
): boolean {
  if (!status || status.state.kind !== 'idle') return false
  if (status.phase && status.phase !== 'idle') return false
  if (status.state.checkedAt === null) return true
  const staleMs = options?.staleMs ?? FLEET_REMOTE_CHECK_STALE_MS
  if (now - status.state.checkedAt >= staleMs) return true
  const nodeChannel = updateChannelOf(status)
  let latest: string | null = null
  if (options?.fleetLatestByChannel) {
    latest = fleetLatestForChannel(options.fleetLatestByChannel, nodeChannel)
  } else if (options?.fleetLatestVersion) {
    const sourceChannel = effectiveFleetVersionChannel(
      options.fleetLatestVersion,
      options.fleetLatestChannel ?? 'stable',
    )
    latest = isFleetChannelCompatible(nodeChannel, sourceChannel)
      ? options.fleetLatestVersion
      : null
  }
  const confirmedIdle = options?.confirmedIdleVersion ?? null
  if (confirmedIdle && latest && compareFleetVersions(confirmedIdle, latest) >= 0) {
    return false
  }
  if (latest && compareFleetVersions(latest, status.current) > 0) return true
  return false
}

export type FleetRestartEvaluation =
  | { kind: 'active'; timedOut: boolean }
  | { kind: 'completed'; toVersion: string }
  | { kind: 'stalled'; reason: 'reconnected_same_version' | 'online_timeout' }
  | { kind: 'superseded' }
  | { kind: 'expired' }

export interface FleetRestartEvaluationInput {
  session: FleetRestartSession
  currentVersion: string
  hostInfo: HostInfo | null
  status: UpdateStatus | null
  online: boolean
  sshUpdateState: FleetSshState['state'] | null
  now: number
}

/** Whether a tracked restart session has passed its hard lifetime and must be pruned. */
export function isRestartSessionExpired(session: FleetRestartSession, now: number): boolean {
  return now - session.startedAt >= FLEET_RESTART_SESSION_TTL_MS
}

/**
 * Evaluates a tracked cross-disconnect restart session against live host state and clock time so
 * hosts that never actually upgraded converge cleanly out of `restarting`.
 */
export function evaluateRestartSession(input: FleetRestartEvaluationInput): FleetRestartEvaluation {
  const { session, currentVersion, hostInfo, status, online, sshUpdateState, now } = input
  const effectiveCurrent = status?.current || hostInfo?.version || currentVersion
  const reportedVersion =
    compareFleetVersions(currentVersion, effectiveCurrent) > 0 ? currentVersion : effectiveCurrent

  if (compareFleetVersions(reportedVersion, session.fromVersion) > 0) {
    return { kind: 'completed', toVersion: reportedVersion }
  }

  if (sshUpdateState === 'failed') {
    return { kind: 'superseded' }
  }

  if (status) {
    if (
      status.phase === 'failed' ||
      status.phase === 'cancelled' ||
      status.state.kind === 'error' ||
      status.state.kind === 'off'
    ) {
      return { kind: 'superseded' }
    }
    if (
      online &&
      (status.phase === 'checking' ||
        status.phase === 'moving' ||
        status.phase === 'accepted' ||
        status.phase === 'downloading' ||
        status.phase === 'awaiting_confirmation' ||
        status.phase === 'waiting_for_idle' ||
        status.phase === 'awaiting_host_confirmation')
    ) {
      return { kind: 'superseded' }
    }
  }

  const elapsed = now - session.startedAt
  const timedOut = elapsed >= FLEET_RESTART_TIMEOUT_MS
  const expired = elapsed >= FLEET_RESTART_SESSION_TTL_MS

  if (expired) {
    if (online && sshUpdateState !== 'updating' && status?.phase === 'restarting') {
      return { kind: 'stalled', reason: 'online_timeout' }
    }
    return { kind: 'expired' }
  }

  if (online && sshUpdateState !== 'updating') {
    if (session.sawDisconnect && status?.phase !== 'restarting') {
      return { kind: 'stalled', reason: 'reconnected_same_version' }
    }
    if (
      status &&
      (status.phase === 'idle' || status.phase === 'available' || status.phase === 'ready')
    ) {
      return { kind: 'stalled', reason: 'reconnected_same_version' }
    }
    if (timedOut) {
      return { kind: 'stalled', reason: 'online_timeout' }
    }
  }

  return { kind: 'active', timedOut }
}

/** Parses `major.minor.patch` (ignoring any leading `v` or prerelease suffix) for safe comparison. */
export function parseSemverTriplet(
  version: string | null | undefined,
): [number, number, number] | null {
  if (!version) return null
  const clean = version.trim().replace(/^v/i, '')
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(clean)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Returns >0 if `a > b`, <0 if `a < b`, 0 if equal or unparseable, honoring SemVer 2.0.0 prereleases. */
export function compareFleetVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const leftFull = a ? parseReleaseVersion(a) : null
  const rightFull = b ? parseReleaseVersion(b) : null
  if (leftFull && rightFull) {
    if (leftFull.major !== rightFull.major) return leftFull.major - rightFull.major
    if (leftFull.minor !== rightFull.minor) return leftFull.minor - rightFull.minor
    if (leftFull.patch !== rightFull.patch) return leftFull.patch - rightFull.patch
    if (leftFull.pre.length === 0 && rightFull.pre.length === 0) return 0
    if (leftFull.pre.length === 0) return 1
    if (rightFull.pre.length === 0) return -1
    const len = Math.min(leftFull.pre.length, rightFull.pre.length)
    for (let i = 0; i < len; i++) {
      const l = leftFull.pre[i]!
      const r = rightFull.pre[i]!
      if (l === r) continue
      const lNum = /^\d+$/.test(l)
      const rNum = /^\d+$/.test(r)
      if (lNum && rNum) return Number(l) - Number(r)
      if (lNum) return -1
      if (rNum) return 1
      return l < r ? -1 : 1
    }
    return leftFull.pre.length - rightFull.pre.length
  }
  const left = parseSemverTriplet(a)
  const right = parseSemverTriplet(b)
  if (!left || !right) return 0
  for (let i = 0; i < 3; i++) {
    if (left[i]! !== right[i]!) return left[i]! - right[i]!
  }
  return 0
}

/** Returns the target version advertised by an `UpdateStatus`, if any. */
export function targetVersionOf(status: UpdateStatus | null): string | null {
  if (!status) return null
  switch (status.state.kind) {
    case 'available':
    case 'moving':
    case 'downloading':
    case 'ready':
      return status.state.version
    default:
      return status.confirmation?.version ?? status.hostConfirmation?.version ?? null
  }
}

/**
 * Decides whether the orchestrator may automatically answer a remote host's `awaiting_confirmation`
 * prompt on behalf of the user's selected fleet strategy.
 *
 * Unsaved desktop files and detached/background terminal processes (e.g. nohup/setsid in Linux
 * kettu.service cgroup) are NEVER auto-confirmed, even when the user chose `now`.
 */
export function shouldAutoConfirmRemote(
  confirmation: UpdateConfirmationRequest | null | undefined,
  strategy: FleetUpdateStrategy,
  inBatch: boolean,
  selfDeviceId?: string | null,
): UpdateConfirmationAction | null {
  if (!inBatch || !confirmation) return null
  if (!canAnswerUpdateConfirmation(confirmation, selfDeviceId)) return null
  // 硬性安全护栏：存在未保存文件、后台终端进程或忙碌探测不完整时必须由用户显式确认，严禁静默跳过。
  if (confirmation.busy.unsavedFiles > 0) return null
  if ((confirmation.busy.backgroundTerminals ?? 0) > 0) return null
  if (confirmation.busy.probeIncomplete) return null
  if (strategy === 'downloadOnly') return null
  if (strategy === 'whenIdle') {
    return confirmation.choices.includes('whenIdle') ? 'whenIdle' : null
  }
  if (strategy === 'now') {
    return confirmation.choices.includes('now') ? 'now' : null
  }
  return null
}

/** Whether a remote host's phase still requires the initiating desktop app to stay alive. */
export function blocksLocalRestart(phase: FleetNodePhase, restartTimedOut = false): boolean {
  if (phase === 'restarting') return !restartTimedOut
  return phase === 'downloading' || phase === 'awaiting_confirmation' || phase === 'awaiting_host'
}

/** Whether an update started on this node has not reached its download yet. */
export function isStartingFleetUpdate(node: FleetNodeSnapshot): boolean {
  return node.updating === true && (node.phase === 'checking' || node.phase === 'available')
}

/** Whether an update of this other computer, also one still starting, holds the local restart. */
function holdsLocalRestart(node: FleetNodeSnapshot): boolean {
  if (node.isSelf) return false
  return isStartingFleetUpdate(node) || blocksLocalRestart(node.phase, node.restartTimedOut)
}

/**
 * Whether a primary Kettu client node is actively participating in an update (or in the current
 * fleet batch), rather than merely advertising an unstarted update (`available` or non-batch
 * `ready`). Used so untouched clients do not dilute progress or inflate counts during a single
 * harness retry or targeted update. A check that is no step of an update never counts.
 */
export function isTrackedFleetClientNode(node: FleetNodeSnapshot): boolean {
  if (isStartingFleetUpdate(node)) return true
  if (node.phase === 'checking') return false
  if (node.inBatch) return true
  switch (node.phase) {
    case 'downloading':
    case 'ready_self_hold':
    case 'waiting_idle':
    case 'awaiting_confirmation':
    case 'awaiting_host':
    case 'restarting':
    case 'updated':
    case 'failed':
      return true
    default:
      return false
  }
}

/** Progress weight (0..100) contributed by a participating Kettu client node. */
export function fleetClientProgressWeight(node: FleetNodeSnapshot): number {
  switch (node.phase) {
    case 'updated':
      return 100
    case 'ready':
    case 'ready_self_hold':
    case 'waiting_idle':
    case 'awaiting_confirmation':
    case 'awaiting_host':
      return 85
    case 'restarting':
      return 92
    case 'downloading':
      return Math.round((node.progress ?? 0) * 0.8)
    default:
      return 0
  }
}

/** Builds a normalized snapshot for one computer (this computer or a paired remote host). */
export function deriveFleetNode(input: FleetNodeInput): FleetNodeSnapshot {
  const {
    id,
    name,
    platform,
    isSelf,
    currentVersion,
    connection,
    hasSsh,
    hostInfo,
    status,
    sshUpdate,
    isLocalWsl = false,
    wslUpdating = false,
    legacySshWaiting = null,
    restartSession,
    completedFromVersion,
    completedToVersion,
    localError,
    busySessions,
    fleetLatestVersion,
    fleetLatestChannel = 'stable',
    selfVersion = null,
    selfChannel = 'stable',
    inBatch,
    batchSkipped,
    now,
  } = input

  const liveVersion =
    !isSelf && hostInfo?.version && compareFleetVersions(hostInfo.version, currentVersion) > 0
      ? hostInfo.version
      : currentVersion
  const staleStatus = !isSelf && isStaleRemoteUpdateStatus(status, liveVersion)
  const staleHostInfo = Boolean(
    !isSelf && hostInfo?.version && compareFleetVersions(liveVersion, hostInfo.version) > 0,
  )
  const effectiveStatus = staleStatus ? null : status
  const effectiveLocalError = staleStatus || staleHostInfo ? null : localError

  const nodeUpdateChannel = updateChannelOf(effectiveStatus)
  const effectiveFleetLatest =
    fleetLatestVersion &&
    isFleetChannelCompatible(
      nodeUpdateChannel,
      effectiveFleetVersionChannel(fleetLatestVersion, fleetLatestChannel),
    )
      ? fleetLatestVersion
      : null
  const effectiveSelfVersion =
    selfVersion &&
    !isDevPlaceholderVersion(selfVersion) &&
    isFleetChannelCompatible(
      nodeUpdateChannel,
      effectiveFleetVersionChannel(selfVersion, selfChannel),
    )
      ? selfVersion
      : null

  const effectiveCurrent =
    effectiveStatus?.current || liveVersion || hostInfo?.version || currentVersion
  const base: Omit<FleetNodeSnapshot, 'channel' | 'phase' | 'canTrigger' | 'inPrimaryList'> = {
    id,
    name,
    platform,
    isSelf,
    currentVersion: effectiveCurrent,
    targetVersion: targetVersionOf(effectiveStatus),
    progress: null,
    status: effectiveStatus,
    hostInfo,
    busySessions,
    busyTerminals:
      effectiveStatus?.confirmation?.busy.terminals ??
      effectiveStatus?.restartWhenIdle?.terminals ??
      0,
    backgroundTerminals: effectiveStatus?.confirmation?.busy.backgroundTerminals ?? 0,
    terminalDetails: effectiveStatus?.confirmation?.busy.terminalDetails ?? [],
    systemdCgroupKill: effectiveStatus?.confirmation?.busy.systemdCgroupKill === true,
    unsavedFiles: effectiveStatus?.confirmation?.busy.unsavedFiles ?? 0,
    confirmation: effectiveStatus?.confirmation ?? null,
    hostConfirmation: effectiveStatus?.hostConfirmation ?? null,
    restartStartedAt: null,
    restartTimedOut: false,
    error: effectiveLocalError,
    logDetail: null,
    skipReason: null,
    manualCommand: null,
    inBatch,
    updating: input.updating,
    updatedFrom: completedFromVersion,
  }

  // Still named with its version in Settings, where it can be updated to, but nothing reminds of it.
  const versionSkipped = (
    channel: FleetNodeChannel,
    targetVersion: string | null,
  ): FleetNodeSnapshot => ({
    ...base,
    channel,
    phase: 'skipped',
    targetVersion,
    skipReason: 'version_skipped',
    canTrigger: false,
    inPrimaryList: false,
  })

  // 1. Cross-disconnect restart tracking wins over transient offline state while the host reboots,
  //    but converges out of `restarting` once version advances, stalls online, or passes TTL.
  if (!isSelf && restartSession) {
    const channel: FleetNodeChannel = hasSsh && hostInfo?.updates === false ? 'ssh' : 'remote-admin'
    const evaluation = evaluateRestartSession({
      session: restartSession,
      currentVersion,
      hostInfo,
      status,
      online: connection?.state === 'online',
      sshUpdateState: sshUpdate?.state ?? null,
      now,
    })
    if (evaluation.kind === 'active') {
      return {
        ...base,
        channel,
        phase: 'restarting',
        targetVersion: restartSession.targetVersion ?? base.targetVersion ?? effectiveFleetLatest,
        restartStartedAt: restartSession.startedAt,
        restartTimedOut: evaluation.timedOut,
        canTrigger: false,
        inPrimaryList: true,
      }
    }
    if (evaluation.kind === 'completed') {
      return {
        ...base,
        channel,
        phase: 'updated',
        currentVersion: evaluation.toVersion,
        targetVersion: evaluation.toVersion,
        progress: 100,
        updatedFrom: completedFromVersion ?? restartSession.fromVersion,
        canTrigger: false,
        inPrimaryList: true,
      }
    }
    if (evaluation.kind === 'stalled') {
      return {
        ...base,
        channel,
        phase: 'failed',
        targetVersion: restartSession.targetVersion ?? base.targetVersion ?? effectiveFleetLatest,
        error: localError ?? FLEET_RESTART_INCOMPLETE_ERROR,
        canTrigger: true,
        inPrimaryList: true,
      }
    }
  }

  // The distribution goes offline while this computer updates it.
  if (isLocalWsl && wslUpdating) {
    return {
      ...base,
      channel: 'remote-admin',
      phase: 'restarting',
      targetVersion: selfVersion,
      canTrigger: false,
      inPrimaryList: true,
    }
  }

  // 2. Recently completed batch update (verified after reconnect or self-restart).
  // Drop stale completion snapshots once the host advances to a newer version out-of-band.
  if (
    completedToVersion &&
    (!liveVersion || compareFleetVersions(liveVersion, completedToVersion) <= 0)
  ) {
    return {
      ...base,
      channel: isSelf ? 'local' : hasSsh && hostInfo?.updates === false ? 'ssh' : 'remote-admin',
      phase: 'updated',
      currentVersion: completedToVersion,
      targetVersion: completedToVersion,
      progress: 100,
      updatedFrom: completedFromVersion,
      canTrigger: false,
      inPrimaryList: true,
    }
  }

  // 3. Offline or stopped remote hosts are cleanly separated into the skipped section.
  if (!isSelf && connection && connection.state !== 'online') {
    return {
      ...base,
      channel: 'offline',
      phase: 'skipped',
      skipReason: 'offline',
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  // 3b. Newer hosts that explicitly report why remote self-update is unavailable
  //     (container, foreground daemon, development build, or package-manager install) must not
  //     fall through to legacy SSH fallback or the "old daemon" classification.
  if (!isSelf && hostInfo && hostInfo.updates === false && hostInfo.updatesUnavailableReason) {
    const reason = hostInfo.updatesUnavailableReason
    const trails = Boolean(
      effectiveFleetLatest && compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0,
    )
    if (reason === 'container') {
      return {
        ...base,
        channel: 'manual-daemon',
        phase: trails ? 'skipped' : 'uptodate',
        targetVersion: trails ? effectiveFleetLatest : null,
        skipReason: trails ? (batchSkipped ? null : 'container') : 'uptodate',
        manualCommand: trails ? containerManualUpdateCommand(effectiveFleetLatest) : null,
        canTrigger: false,
        inPrimaryList: false,
      }
    }
    if (reason === 'foreground') {
      return {
        ...base,
        channel: 'manual-daemon',
        phase: trails ? 'skipped' : 'uptodate',
        targetVersion: trails ? effectiveFleetLatest : null,
        skipReason: trails ? (batchSkipped ? null : 'foreground') : 'uptodate',
        manualCommand: trails ? 'kettu update' : null,
        canTrigger: false,
        inPrimaryList: false,
      }
    }
    return {
      ...base,
      channel: 'unsupported',
      phase: 'skipped',
      targetVersion: trails ? effectiveFleetLatest : null,
      skipReason: reason === 'development' ? 'development' : 'package_manager',
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  // 4. SSH-managed daemon that does not yet advertise remote `updates` RPC falls back to SSH update.
  if (!isSelf && hasSsh && hostInfo?.updates === false) {
    if (sshUpdate?.state === 'updating') {
      return {
        ...base,
        channel: 'ssh',
        phase: 'restarting',
        targetVersion: sshUpdate.version,
        canTrigger: false,
        inPrimaryList: true,
      }
    }
    if (legacySshWaiting) {
      return {
        ...base,
        channel: 'ssh',
        phase: 'waiting_idle',
        targetVersion: legacySshWaiting.targetVersion,
        progress: 100,
        busySessions: legacySshWaiting.sessions,
        busyTerminals: legacySshWaiting.terminals,
        backgroundTerminals: legacySshWaiting.backgroundTerminals,
        canTrigger: false,
        inPrimaryList: true,
      }
    }
    const activeSshFailure =
      sshUpdate?.state === 'failed' && compareFleetVersions(effectiveCurrent, sshUpdate.version) < 0
        ? sshUpdate
        : null
    if (activeSshFailure) {
      if (batchSkipped) {
        return {
          ...base,
          channel: 'ssh',
          phase: 'skipped',
          targetVersion: activeSshFailure.version,
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      return {
        ...base,
        channel: 'ssh',
        phase: 'failed',
        targetVersion: activeSshFailure.version,
        error: activeSshFailure.result?.reason ?? 'ssh_failed',
        logDetail: activeSshFailure.result?.detail ?? null,
        canTrigger: true,
        inPrimaryList: true,
      }
    }
    const sshTarget = input.selfVersion === undefined ? effectiveFleetLatest : effectiveSelfVersion
    if (effectiveLocalError) {
      if (batchSkipped) {
        return {
          ...base,
          channel: 'ssh',
          phase: 'skipped',
          targetVersion:
            sshTarget && compareFleetVersions(sshTarget, effectiveCurrent) > 0
              ? sshTarget
              : effectiveFleetLatest &&
                  compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0
                ? effectiveFleetLatest
                : null,
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      const target =
        sshTarget && compareFleetVersions(sshTarget, effectiveCurrent) > 0
          ? sshTarget
          : effectiveFleetLatest && compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0
            ? effectiveFleetLatest
            : null
      return {
        ...base,
        channel: 'ssh',
        phase: 'failed',
        targetVersion: target,
        error: effectiveLocalError,
        canTrigger: true,
        inPrimaryList: true,
      }
    }
    if (sshTarget && compareFleetVersions(sshTarget, effectiveCurrent) > 0) {
      return {
        ...base,
        channel: 'ssh',
        phase: batchSkipped ? 'skipped' : 'available',
        targetVersion: sshTarget,
        canTrigger: !batchSkipped,
        inPrimaryList: !batchSkipped,
      }
    }
    if (effectiveFleetLatest && compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0) {
      return {
        ...base,
        channel: 'manual-daemon',
        phase: 'skipped',
        targetVersion: effectiveFleetLatest,
        skipReason: batchSkipped ? null : 'old_daemon',
        manualCommand: 'kettu update',
        canTrigger: false,
        inPrimaryList: false,
      }
    }
    return {
      ...base,
      channel: 'ssh',
      phase: 'uptodate',
      skipReason: 'uptodate',
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  // 5. Non-SSH legacy daemon without remote update support: transparent manual guidance.
  if (!isSelf && hostInfo && hostInfo.updates === false) {
    const trails = Boolean(
      effectiveFleetLatest && compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0,
    )
    return {
      ...base,
      channel: 'manual-daemon',
      phase: trails ? 'skipped' : 'uptodate',
      targetVersion: trails ? effectiveFleetLatest : null,
      skipReason: trails ? (batchSkipped ? null : 'old_daemon') : 'uptodate',
      manualCommand: trails ? 'kettu update' : null,
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  const channel: FleetNodeChannel = isSelf ? 'local' : 'remote-admin'

  if (isLocalWsl && legacySshWaiting) {
    return {
      ...base,
      channel,
      phase: 'waiting_idle',
      targetVersion: legacySshWaiting.targetVersion,
      busySessions: legacySshWaiting.sessions,
      busyTerminals: legacySshWaiting.terminals,
      backgroundTerminals: legacySshWaiting.backgroundTerminals,
      canTrigger: false,
      inPrimaryList: true,
    }
  }

  // 6. Status not yet loaded from host (or stale pre-upgrade snapshot dropped).
  if (!effectiveStatus) {
    if (effectiveLocalError) {
      const trailsFleet = Boolean(
        effectiveFleetLatest && compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0,
      )
      return {
        ...base,
        channel,
        phase: 'failed',
        targetVersion: base.targetVersion ?? (trailsFleet ? effectiveFleetLatest : null),
        error: effectiveLocalError,
        canTrigger: false,
        inPrimaryList: true,
      }
    }
    return {
      ...base,
      channel,
      phase: 'unknown',
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  // 7. Development / package-manager / link-only builds cannot be auto-installed.
  if (effectiveStatus.state.kind === 'off') {
    const trails = Boolean(
      !isSelf &&
      effectiveFleetLatest &&
      compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0,
    )
    return {
      ...base,
      channel: 'unsupported',
      phase: 'skipped',
      targetVersion: trails ? effectiveFleetLatest : null,
      skipReason:
        effectiveStatus.state.reason === 'development' ? 'development' : 'package_manager',
      canTrigger: false,
      inPrimaryList: false,
    }
  }
  if (
    effectiveStatus.mode === 'link' ||
    (effectiveStatus.state.kind === 'available' && effectiveStatus.state.mode === 'link')
  ) {
    const rawVer = targetVersionOf(effectiveStatus)
    const ver =
      rawVer &&
      isFleetChannelCompatible(
        nodeUpdateChannel,
        effectiveFleetVersionChannel(rawVer, nodeUpdateChannel),
      )
        ? rawVer
        : null
    const trails = Boolean(ver && compareFleetVersions(ver, effectiveCurrent) > 0)
    if (trails && isUpdateSkipped(effectiveStatus, ver)) return versionSkipped('manual-link', ver)
    return {
      ...base,
      channel: 'manual-link',
      phase: trails ? 'skipped' : 'uptodate',
      targetVersion: trails ? ver : null,
      skipReason: trails ? (batchSkipped ? null : 'link_only') : 'uptodate',
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  // 8. Rich lifecycle phases (taking precedence over base state).
  const phase = effectiveStatus.phase
  if (phase === 'awaiting_host_confirmation') {
    return {
      ...base,
      channel,
      phase: 'awaiting_host',
      progress: 100,
      canTrigger: false,
      inPrimaryList: true,
    }
  }
  if (phase === 'awaiting_confirmation' && effectiveStatus.confirmation) {
    return {
      ...base,
      channel,
      phase: 'awaiting_confirmation',
      progress: 100,
      busySessions: effectiveStatus.confirmation.busy.sessions,
      busyTerminals: effectiveStatus.confirmation.busy.terminals,
      backgroundTerminals: effectiveStatus.confirmation.busy.backgroundTerminals ?? 0,
      terminalDetails: effectiveStatus.confirmation.busy.terminalDetails ?? [],
      systemdCgroupKill: effectiveStatus.confirmation.busy.systemdCgroupKill === true,
      unsavedFiles: effectiveStatus.confirmation.busy.unsavedFiles,
      canTrigger: false,
      inPrimaryList: true,
    }
  }
  if (phase === 'waiting_for_idle' || effectiveStatus.restartWhenIdle !== null) {
    return {
      ...base,
      channel,
      phase: 'waiting_idle',
      progress: 100,
      busySessions: effectiveStatus.restartWhenIdle?.sessions ?? busySessions,
      busyTerminals: effectiveStatus.restartWhenIdle?.terminals ?? 0,
      canTrigger: false,
      inPrimaryList: true,
    }
  }
  if (phase === 'restarting') {
    if (effectiveLocalError) {
      return {
        ...base,
        channel,
        phase: 'failed',
        error: effectiveLocalError,
        canTrigger: true,
        inPrimaryList: true,
      }
    }
    return {
      ...base,
      channel,
      phase: 'restarting',
      progress: 100,
      canTrigger: false,
      inPrimaryList: true,
    }
  }

  // 9. Base updater states.
  switch (effectiveStatus.state.kind) {
    case 'checking': {
      // A host that accepted a download can still be looking up the release.
      const updating = input.updating === true || phase === 'accepted'
      return {
        ...base,
        channel,
        phase: 'checking',
        canTrigger: false,
        updating,
        inPrimaryList: (inBatch && !batchSkipped) || updating,
      }
    }
    case 'moving':
      return {
        ...base,
        channel,
        phase: 'downloading',
        progress: 15,
        canTrigger: false,
        inPrimaryList: true,
      }
    case 'downloading': {
      const pct = Math.max(
        0,
        Math.min(100, Math.round(effectiveStatus.progress ?? effectiveStatus.state.percent)),
      )
      return {
        ...base,
        channel,
        phase: 'downloading',
        progress: pct,
        canTrigger: false,
        inPrimaryList: true,
      }
    }
    case 'ready': {
      const readyVersion = effectiveStatus.state.version
      const compatibleReady =
        isSelf ||
        (isFleetChannelCompatible(
          nodeUpdateChannel,
          effectiveFleetVersionChannel(readyVersion, nodeUpdateChannel),
        ) &&
          compareFleetVersions(readyVersion, effectiveCurrent) > 0)
      if (!compatibleReady) {
        return {
          ...base,
          channel,
          phase: 'uptodate',
          targetVersion: null,
          skipReason: 'uptodate',
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      const failedOutcome = phase === 'failed' && effectiveStatus.outcome?.kind === 'failed'
      if (batchSkipped) {
        return {
          ...base,
          channel,
          phase: 'skipped',
          progress: 100,
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      if (failedOutcome) {
        return {
          ...base,
          channel,
          phase: 'failed',
          progress: 100,
          error:
            effectiveStatus.outcome?.message ?? effectiveStatus.outcome?.code ?? 'Update failed',
          canTrigger: true,
          inPrimaryList: true,
        }
      }
      if (effectiveLocalError) {
        return {
          ...base,
          channel,
          phase: 'failed',
          progress: 100,
          error: effectiveLocalError,
          canTrigger: true,
          inPrimaryList: true,
        }
      }
      if (isUpdateSkipped(effectiveStatus, readyVersion)) {
        return versionSkipped(channel, readyVersion)
      }
      return {
        ...base,
        channel,
        phase: isSelf && inBatch ? 'ready_self_hold' : 'ready',
        progress: 100,
        canTrigger: !(isSelf && inBatch),
        inPrimaryList: true,
      }
    }
    case 'available': {
      const advertisedVersion = effectiveStatus.state.version
      const compatibleVersion =
        isSelf ||
        (isFleetChannelCompatible(
          nodeUpdateChannel,
          effectiveFleetVersionChannel(advertisedVersion, nodeUpdateChannel),
        ) &&
          compareFleetVersions(advertisedVersion, effectiveCurrent) > 0)
      if (!compatibleVersion) {
        return {
          ...base,
          channel,
          phase: 'uptodate',
          targetVersion: null,
          skipReason: 'uptodate',
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      if (phase === 'accepted') {
        return {
          ...base,
          channel,
          phase: 'downloading',
          progress: 0,
          canTrigger: false,
          inPrimaryList: true,
        }
      }
      if (batchSkipped) {
        return {
          ...base,
          channel,
          phase: 'skipped',
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      if (effectiveLocalError) {
        return {
          ...base,
          channel,
          phase: 'failed',
          error: effectiveLocalError,
          canTrigger: true,
          inPrimaryList: true,
        }
      }
      if (isUpdateSkipped(effectiveStatus, advertisedVersion)) {
        return versionSkipped(channel, advertisedVersion)
      }
      return {
        ...base,
        channel,
        phase: 'available',
        canTrigger: true,
        inPrimaryList: true,
      }
    }
    case 'error': {
      const viaSelf = isLocalWsl && failedToReachReleases(effectiveStatus)
      const checkFailed = viaSelf && effectiveStatus.outcome?.code === 'check_failed'
      if (
        checkFailed &&
        selfVersion &&
        !isDevPlaceholderVersion(selfVersion) &&
        compareFleetVersions(selfVersion, effectiveCurrent) === 0
      ) {
        return {
          ...base,
          channel,
          phase: 'uptodate',
          error: null,
          skipReason: 'uptodate',
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      const selfTarget =
        viaSelf &&
        effectiveSelfVersion &&
        compareFleetVersions(effectiveSelfVersion, effectiveCurrent) > 0
          ? effectiveSelfVersion
          : null
      if (checkFailed && selfTarget && !effectiveLocalError && !batchSkipped) {
        if (isUpdateSkipped(effectiveStatus, selfTarget)) {
          return versionSkipped(channel, selfTarget)
        }
        return {
          ...base,
          channel,
          phase: 'available',
          targetVersion: selfTarget,
          canTrigger: true,
          inPrimaryList: true,
        }
      }
      const trailsFleet = Boolean(
        effectiveFleetLatest && compareFleetVersions(effectiveFleetLatest, effectiveCurrent) > 0,
      )
      const fallbackTarget =
        selfTarget ?? base.targetVersion ?? (trailsFleet ? effectiveFleetLatest : null)
      if (batchSkipped) {
        return {
          ...base,
          channel,
          phase: 'skipped',
          targetVersion: fallbackTarget,
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      return {
        ...base,
        channel,
        phase: 'failed',
        targetVersion: fallbackTarget,
        error:
          (selfTarget && effectiveLocalError) ||
          effectiveStatus.state.message ||
          effectiveLocalError ||
          'Update failed',
        canTrigger: true,
        inPrimaryList: true,
      }
    }
    case 'idle': {
      if (effectiveLocalError && !batchSkipped) {
        return {
          ...base,
          channel,
          phase: 'failed',
          targetVersion: base.targetVersion,
          error: effectiveLocalError,
          canTrigger: true,
          inPrimaryList: true,
        }
      }
      if (effectiveStatus.updatedFrom && inBatch) {
        return {
          ...base,
          channel,
          phase: 'updated',
          progress: 100,
          updatedFrom: effectiveStatus.updatedFrom,
          canTrigger: false,
          inPrimaryList: true,
        }
      }
      if (!isSelf && effectiveStatus.state.checkedAt === null) {
        return {
          ...base,
          channel,
          phase: 'unknown',
          canTrigger: false,
          inPrimaryList: false,
        }
      }
      return {
        ...base,
        channel,
        phase: 'uptodate',
        skipReason: 'uptodate',
        canTrigger: false,
        inPrimaryList: false,
      }
    }
  }
}

/** Aggregates all node snapshots into the fleet-wide summary shown in Settings and the Sidebar card. */
export function deriveFleetSummary(
  rawNodes: readonly FleetNodeSnapshot[],
  options: {
    checkingAll: boolean
    batchActive: boolean
    extraRemoteBlocking?: boolean
    extraRemoteBlockingHosts?: readonly string[]
  },
): FleetSummary {
  const extraBlockingHosts = (options.extraRemoteBlockingHosts ?? []).filter(
    (name) => name.trim().length > 0,
  )
  const remoteActivelyBlocking =
    options.extraRemoteBlocking === true ||
    extraBlockingHosts.length > 0 ||
    rawNodes.some(holdsLocalRestart)
  const remotePendingRestartInBatch =
    options.batchActive &&
    rawNodes.some((node) => !node.isSelf && node.inBatch === true && node.phase === 'ready')
  const shouldHoldSelfRestart =
    options.batchActive && (remoteActivelyBlocking || remotePendingRestartInBatch)

  const selfRestartHoldHosts: string[] = []
  if (shouldHoldSelfRestart) {
    const seen = new Set<string>()
    const addHoldHost = (name: string): void => {
      const trimmed = name.trim()
      if (!trimmed || seen.has(trimmed)) return
      seen.add(trimmed)
      selfRestartHoldHosts.push(trimmed)
    }
    for (const node of rawNodes) {
      if (node.isSelf) continue
      if (holdsLocalRestart(node) || (node.inBatch === true && node.phase === 'ready')) {
        addHoldHost(node.name)
      }
    }
    for (const name of extraBlockingHosts) {
      addHoldHost(name)
    }
  }

  // Promote self `ready` into `ready_self_hold` whenever a batch is active so self never restarts first.
  const nodes = rawNodes.map((node): FleetNodeSnapshot => {
    // An update that is starting is not offered a second time.
    if (node.canTrigger && isStartingFleetUpdate(node)) return { ...node, canTrigger: false }
    if (node.isSelf && options.batchActive && node.phase === 'ready') {
      return { ...node, phase: 'ready_self_hold', canTrigger: false, inPrimaryList: true }
    }
    return node
  })

  // Primary list puts remote nodes in name order and self first (matching Settings › Hosts).
  const primaryNodes = nodes.filter((n) => n.inPrimaryList)
  const skippedNodes = nodes.filter((n) => !n.inPrimaryList)

  let highestTargetVersion: string | null = null
  for (const node of nodes) {
    if (
      node.targetVersion &&
      node.skipReason !== 'version_skipped' &&
      (!highestTargetVersion || compareFleetVersions(node.targetVersion, highestTargetVersion) > 0)
    ) {
      highestTargetVersion = node.targetVersion
    }
  }

  const triggerable = primaryNodes.filter((n) => n.canTrigger).length
  const active = primaryNodes.filter(
    (n) => n.phase === 'downloading' || n.phase === 'restarting' || isStartingFleetUpdate(n),
  ).length
  const updated = primaryNodes.filter((n) => n.phase === 'updated').length
  const waitingIdle = primaryNodes.filter((n) => n.phase === 'waiting_idle').length
  const needsAttention = primaryNodes.filter(
    (n) =>
      n.phase === 'awaiting_confirmation' ||
      n.phase === 'awaiting_host' ||
      (n.phase === 'restarting' && n.restartTimedOut),
  ).length
  const failed = primaryNodes.filter((n) => n.phase === 'failed').length
  const selfNode = primaryNodes.find((n) => n.isSelf) ?? null
  const selfReadyHold = selfNode?.phase === 'ready_self_hold'

  const offline = skippedNodes.filter((n) => n.skipReason === 'offline').length
  const uptodate = skippedNodes.filter((n) => n.skipReason === 'uptodate').length
  const manual = skippedNodes.filter(
    (n) =>
      isActionableManualSkipReason(n.skipReason) ||
      n.skipReason === 'development' ||
      n.skipReason === 'package_manager',
  ).length

  // Overall progress across actively participating primary nodes.
  const trackedPrimaryNodes = primaryNodes.filter(isTrackedFleetClientNode)
  let progressPercent = 0
  if (trackedPrimaryNodes.length > 0) {
    const sum = trackedPrimaryNodes.reduce((acc, node) => acc + fleetClientProgressWeight(node), 0)
    progressPercent = Math.round(sum / trackedPrimaryNodes.length)
  }

  let overallPhase: FleetOverallPhase = 'idle'
  if (options.checkingAll) {
    overallPhase = 'checking'
  } else if (needsAttention > 0 || failed > 0) {
    overallPhase = 'attention'
  } else if (selfReadyHold && !shouldHoldSelfRestart) {
    overallPhase = 'self_ready'
  } else if (active > 0 || waitingIdle > 0 || (selfReadyHold && remoteActivelyBlocking)) {
    overallPhase = 'running'
  } else if (remotePendingRestartInBatch) {
    overallPhase = 'attention'
  } else if (primaryNodes.length > 0 && updated === primaryNodes.length) {
    overallPhase = 'done'
  } else if (triggerable > 0) {
    overallPhase = 'available'
  }

  return {
    nodes,
    primaryNodes,
    skippedNodes,
    highestTargetVersion,
    overallPhase,
    progressPercent,
    shouldHoldSelfRestart,
    selfRestartHoldHosts,
    counts: {
      total: nodes.length,
      triggerable,
      active,
      updated,
      waitingIdle,
      needsAttention,
      failed,
      skipped: skippedNodes.length,
      offline,
      manual,
      uptodate,
    },
  }
}

export interface FleetRestartTaskPlan {
  /** Whether the local desktop restart task should be surfaced now. */
  showSelfRestart: boolean
  /** Remote host IDs whose pending restart tasks should be surfaced now. */
  remoteRestartHostIds: string[]
  /** Remote host display names currently holding back local restart during a batch update. */
  selfHoldHosts: string[]
  /** True when local restart is the final step of a batch whose remotes all settled cleanly. */
  selfRestartBatchCompleted: boolean
}

/**
 * Decides which pending Kettu restart tasks (local and remote) should be surfaced.
 *
 * - During a coordinated batch update (`batchActive === true`), local Kettu waits until all
 *   blocking or batch-ready remote hosts settle, and exposes `selfHoldHosts` so the UI names
 *   exactly which computers it is waiting for.
 * - Outside a batch update (`batchActive === false`), local and remote ready restarts are shown
 *   side-by-side so mutually paired computers never hide their own local restart behind each other.
 */
export function deriveFleetRestartTaskPlan(input: {
  summary: FleetSummary
  batchActive: boolean
  hasActiveWork: boolean
  hasPriorTasks: boolean
  remainingAutoTriggerable: number
  hasWaitingWork?: boolean
  hasRemoteHarnessUpdated?: boolean
}): FleetRestartTaskPlan {
  const {
    summary,
    batchActive,
    hasActiveWork,
    hasPriorTasks,
    remainingAutoTriggerable,
    hasWaitingWork = false,
    hasRemoteHarnessUpdated = false,
  } = input

  const surfaceReadyTasks =
    !hasActiveWork && (batchActive || hasPriorTasks || remainingAutoTriggerable === 0)

  const remoteRestartHostIds: string[] = []
  if (surfaceReadyTasks) {
    for (const node of summary.primaryNodes) {
      if (node.isSelf || !node.id || node.phase !== 'ready') continue
      remoteRestartHostIds.push(node.id)
    }
  }

  const selfNode = summary.primaryNodes.find((n) => n.isSelf) ?? null
  const selfIsReady = selfNode?.phase === 'ready' || selfNode?.phase === 'ready_self_hold'
  const selfHeldInBatch = Boolean(
    batchActive && selfNode?.phase === 'ready_self_hold' && summary.shouldHoldSelfRestart,
  )
  const selfHoldHosts = selfHeldInBatch ? [...summary.selfRestartHoldHosts] : []

  const showSelfRestart = batchActive
    ? Boolean(selfIsReady && !summary.shouldHoldSelfRestart)
    : Boolean(selfIsReady && surfaceReadyTasks)

  const hasRemoteUpdated =
    hasRemoteHarnessUpdated || summary.primaryNodes.some((n) => !n.isSelf && n.phase === 'updated')
  const selfRestartBatchCompleted = Boolean(
    showSelfRestart &&
    batchActive &&
    !hasPriorTasks &&
    !hasWaitingWork &&
    remainingAutoTriggerable === 0 &&
    remoteRestartHostIds.length === 0 &&
    hasRemoteUpdated,
  )

  return {
    showSelfRestart,
    remoteRestartHostIds,
    selfHoldHosts,
    selfRestartBatchCompleted,
  }
}
