// Pure state model and policy rules for orchestrating Kettu client updates across this computer
// and all paired remote hosts (desktop apps, service daemons, and SSH-managed daemons).

import type { Platform } from './platform'
import type { HostInfo } from './remote/host-admin'
import type { HostStatus, SshManageResult } from './remote/hosts'
import type {
  UpdateConfirmationAction,
  UpdateConfirmationRequest,
  UpdateHostConfirmation,
  UpdateStatus,
} from './updates'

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
  'offline' | 'uptodate' | 'development' | 'package_manager' | 'link_only' | 'old_daemon'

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
  terminals: number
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
  /** Set while a legacy SSH daemon auto-update waits for active sessions/terminals to finish. */
  legacySshWaiting?: FleetLegacySshWaiting | null
  restartSession: FleetRestartSession | null
  completedFromVersion: string | null
  completedToVersion: string | null
  localError: string | null
  busySessions: number
  /** Latest known target version across the fleet, used to tell whether an SSH host trails. */
  fleetLatestVersion: string | null
  /** True when this host is actively participating in a batch initiated from this client. */
  inBatch: boolean
  /** True when the user explicitly skipped this host during the current batch. */
  batchSkipped: boolean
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

/** Timeout after which a restarting host shows a gentle prompt to check for an OS dialog. */
export const FLEET_RESTART_TIMEOUT_MS = 90_000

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

/** Returns >0 if `a > b`, <0 if `a < b`, 0 if equal or unparseable. */
export function compareFleetVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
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
 * Unsaved desktop files are NEVER auto-confirmed, even when the user chose `now`.
 */
export function shouldAutoConfirmRemote(
  confirmation: UpdateConfirmationRequest | null | undefined,
  strategy: FleetUpdateStrategy,
  inBatch: boolean,
): UpdateConfirmationAction | null {
  if (!inBatch || !confirmation) return null
  // Hard safety guard: unsaved editor files must always be decided explicitly per host.
  if (confirmation.busy.unsavedFiles > 0) return null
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
export function blocksLocalRestart(phase: FleetNodePhase): boolean {
  return (
    phase === 'downloading' ||
    phase === 'restarting' ||
    phase === 'awaiting_confirmation' ||
    phase === 'awaiting_host'
  )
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
    legacySshWaiting = null,
    restartSession,
    completedFromVersion,
    completedToVersion,
    localError,
    busySessions,
    fleetLatestVersion,
    inBatch,
    batchSkipped,
    now,
  } = input

  const effectiveCurrent = status?.current || hostInfo?.version || currentVersion
  const base: Omit<FleetNodeSnapshot, 'channel' | 'phase' | 'canTrigger' | 'inPrimaryList'> = {
    id,
    name,
    platform,
    isSelf,
    currentVersion: effectiveCurrent,
    targetVersion: targetVersionOf(status),
    progress: null,
    status,
    hostInfo,
    busySessions,
    busyTerminals: status?.confirmation?.busy.terminals ?? status?.restartWhenIdle?.terminals ?? 0,
    unsavedFiles: status?.confirmation?.busy.unsavedFiles ?? 0,
    confirmation: status?.confirmation ?? null,
    hostConfirmation: status?.hostConfirmation ?? null,
    restartStartedAt: restartSession?.startedAt ?? null,
    restartTimedOut: restartSession
      ? now - restartSession.startedAt >= FLEET_RESTART_TIMEOUT_MS
      : false,
    error: localError,
    logDetail: null,
    skipReason: null,
    manualCommand: null,
    updatedFrom: completedFromVersion,
  }

  // 1. Cross-disconnect restart tracking wins over transient offline state while the host reboots.
  if (!isSelf && restartSession) {
    const channel: FleetNodeChannel = hasSsh && hostInfo?.updates === false ? 'ssh' : 'remote-admin'
    return {
      ...base,
      channel,
      phase: 'restarting',
      targetVersion: restartSession.targetVersion ?? base.targetVersion ?? fleetLatestVersion,
      canTrigger: false,
      inPrimaryList: true,
    }
  }

  // 2. Recently completed batch update (verified after reconnect or self-restart).
  if (completedToVersion) {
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
        canTrigger: false,
        inPrimaryList: true,
      }
    }
    if (sshUpdate?.state === 'failed') {
      return {
        ...base,
        channel: 'ssh',
        phase: 'failed',
        targetVersion: sshUpdate.version,
        error: sshUpdate.result?.reason ?? 'ssh_failed',
        logDetail: sshUpdate.result?.detail ?? null,
        canTrigger: true,
        inPrimaryList: true,
      }
    }
    const target = fleetLatestVersion
    if (target && compareFleetVersions(target, effectiveCurrent) > 0) {
      return {
        ...base,
        channel: 'ssh',
        phase: batchSkipped ? 'skipped' : 'available',
        targetVersion: target,
        canTrigger: !batchSkipped,
        inPrimaryList: !batchSkipped,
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
      fleetLatestVersion && compareFleetVersions(fleetLatestVersion, effectiveCurrent) > 0,
    )
    return {
      ...base,
      channel: 'manual-daemon',
      phase: trails ? 'skipped' : 'uptodate',
      targetVersion: trails ? fleetLatestVersion : null,
      skipReason: trails ? 'old_daemon' : 'uptodate',
      manualCommand: trails ? 'kettu update' : null,
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  const channel: FleetNodeChannel = isSelf ? 'local' : 'remote-admin'

  // 6. Status not yet loaded from host.
  if (!status) {
    if (localError) {
      return {
        ...base,
        channel,
        phase: 'failed',
        error: localError,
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
  if (status.state.kind === 'off') {
    return {
      ...base,
      channel: 'unsupported',
      phase: 'skipped',
      skipReason: status.state.reason === 'development' ? 'development' : 'package_manager',
      canTrigger: false,
      inPrimaryList: false,
    }
  }
  if (
    status.mode === 'link' ||
    (status.state.kind === 'available' && status.state.mode === 'link')
  ) {
    const ver = targetVersionOf(status)
    const trails = Boolean(ver && compareFleetVersions(ver, effectiveCurrent) > 0)
    return {
      ...base,
      channel: 'manual-link',
      phase: trails ? 'skipped' : 'uptodate',
      targetVersion: ver,
      skipReason: trails ? 'link_only' : 'uptodate',
      canTrigger: false,
      inPrimaryList: false,
    }
  }

  // 8. Rich lifecycle phases (taking precedence over base state).
  const phase = status.phase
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
  if (phase === 'awaiting_confirmation' && status.confirmation) {
    return {
      ...base,
      channel,
      phase: 'awaiting_confirmation',
      progress: 100,
      busySessions: status.confirmation.busy.sessions,
      busyTerminals: status.confirmation.busy.terminals,
      unsavedFiles: status.confirmation.busy.unsavedFiles,
      canTrigger: false,
      inPrimaryList: true,
    }
  }
  if (phase === 'waiting_for_idle' || status.restartWhenIdle !== null) {
    return {
      ...base,
      channel,
      phase: 'waiting_idle',
      progress: 100,
      busySessions: status.restartWhenIdle?.sessions ?? busySessions,
      busyTerminals: status.restartWhenIdle?.terminals ?? 0,
      canTrigger: false,
      inPrimaryList: true,
    }
  }
  if (phase === 'restarting') {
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
  switch (status.state.kind) {
    case 'checking':
      return {
        ...base,
        channel,
        phase: 'checking',
        canTrigger: false,
        inPrimaryList: inBatch,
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
      const pct = Math.max(0, Math.min(100, Math.round(status.progress ?? status.state.percent)))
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
      const failedOutcome = phase === 'failed' && status.outcome?.kind === 'failed'
      if (failedOutcome) {
        return {
          ...base,
          channel,
          phase: 'failed',
          progress: 100,
          error: status.outcome?.message ?? status.outcome?.code ?? 'Update failed',
          canTrigger: true,
          inPrimaryList: true,
        }
      }
      return {
        ...base,
        channel,
        phase: isSelf && inBatch ? 'ready_self_hold' : 'ready',
        progress: 100,
        canTrigger: !batchSkipped && !(isSelf && inBatch),
        inPrimaryList: !batchSkipped,
      }
    }
    case 'available':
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
      return {
        ...base,
        channel,
        phase: batchSkipped ? 'skipped' : 'available',
        canTrigger: !batchSkipped,
        inPrimaryList: !batchSkipped,
      }
    case 'error':
      return {
        ...base,
        channel,
        phase: 'failed',
        error: status.state.message || localError || 'Update failed',
        canTrigger: true,
        inPrimaryList: true,
      }
    case 'idle':
      if (localError) {
        return {
          ...base,
          channel,
          phase: 'failed',
          error: localError,
          canTrigger: true,
          inPrimaryList: true,
        }
      }
      if (status.updatedFrom && inBatch) {
        return {
          ...base,
          channel,
          phase: 'updated',
          progress: 100,
          updatedFrom: status.updatedFrom,
          canTrigger: false,
          inPrimaryList: true,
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

/** Aggregates all node snapshots into the fleet-wide summary shown in Settings and the Sidebar card. */
export function deriveFleetSummary(
  rawNodes: readonly FleetNodeSnapshot[],
  options: { checkingAll: boolean; batchActive: boolean },
): FleetSummary {
  const remoteBlocking = rawNodes.some((node) => !node.isSelf && blocksLocalRestart(node.phase))
  const shouldHoldSelfRestart = options.batchActive && remoteBlocking

  // Promote self `ready` into `ready_self_hold` whenever a batch is active so self never restarts first.
  const nodes = rawNodes.map((node): FleetNodeSnapshot => {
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
      (!highestTargetVersion || compareFleetVersions(node.targetVersion, highestTargetVersion) > 0)
    ) {
      highestTargetVersion = node.targetVersion
    }
  }

  const triggerable = primaryNodes.filter((n) => n.canTrigger).length
  const active = primaryNodes.filter(
    (n) => n.phase === 'downloading' || n.phase === 'restarting' || n.phase === 'checking',
  ).length
  const updated = primaryNodes.filter((n) => n.phase === 'updated').length
  const waitingIdle = primaryNodes.filter((n) => n.phase === 'waiting_idle').length
  const needsAttention = primaryNodes.filter(
    (n) => n.phase === 'awaiting_confirmation' || n.phase === 'awaiting_host' || n.restartTimedOut,
  ).length
  const failed = primaryNodes.filter((n) => n.phase === 'failed').length
  const selfNode = primaryNodes.find((n) => n.isSelf) ?? null
  const selfReadyHold = selfNode?.phase === 'ready_self_hold'

  const offline = skippedNodes.filter((n) => n.skipReason === 'offline').length
  const uptodate = skippedNodes.filter((n) => n.skipReason === 'uptodate').length
  const manual = skippedNodes.length - offline - uptodate

  // Overall progress across primary nodes.
  let progressPercent = 0
  if (primaryNodes.length > 0) {
    const sum = primaryNodes.reduce((acc, node) => {
      switch (node.phase) {
        case 'updated':
          return acc + 100
        case 'ready':
        case 'ready_self_hold':
        case 'waiting_idle':
        case 'awaiting_confirmation':
        case 'awaiting_host':
          return acc + 85
        case 'restarting':
          return acc + 92
        case 'downloading':
          return acc + Math.round((node.progress ?? 0) * 0.8)
        default:
          return acc
      }
    }, 0)
    progressPercent = Math.round(sum / primaryNodes.length)
  }

  let overallPhase: FleetOverallPhase = 'idle'
  if (options.checkingAll) {
    overallPhase = 'checking'
  } else if (needsAttention > 0 || failed > 0) {
    overallPhase = 'attention'
  } else if (selfReadyHold && !remoteBlocking) {
    overallPhase = 'self_ready'
  } else if (active > 0 || waitingIdle > 0 || (selfReadyHold && remoteBlocking)) {
    overallPhase = 'running'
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
