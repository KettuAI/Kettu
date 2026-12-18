// Pure policy and semver comparison helpers for automatically keeping connected SSH host daemons
// updated alongside Kettu Desktop.

import type { HostInfo } from './remote/host-admin'
import type { HostStatus } from './remote/hosts'
import type { UpdateChannel, UpdatePhase, UpdateStatus } from './updates'

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
  /** Canonical version string without any leading `v` or build metadata. */
  normalized: string
}

export interface SshAutoUpdateAttempt {
  targetVersion: string
  at: number
}

export type SshAutoUpdateSkipReason =
  | 'disabled'
  | 'not_ssh'
  | 'offline'
  | 'invalid_desktop_version'
  | 'invalid_remote_version'
  | 'not_older'
  | 'in_flight'
  | 'unsupported_remote'
  | 'channel_mismatch'
  | 'already_attempted'

export type SshAutoUpdateDecision =
  | { action: 'skip'; reason: SshAutoUpdateSkipReason }
  | { action: 'wait_for_info' }
  | {
      action: 'trigger'
      channel: 'remote-admin' | 'ssh'
      fromVersion: string
      targetVersion: string
    }

export interface SshAutoUpdateCandidateInput {
  enabled: boolean
  desktopVersion: string | null | undefined
  /** True when the desktop updater reports an unpackaged development build. */
  desktopIsDev?: boolean
  /** Update channel of the local desktop app (`'stable'` or `'beta'`); defaults to `'stable'`. */
  desktopChannel?: UpdateChannel
  /** True when the running desktop version is an active beta build (standard X.Y.Z without prerelease suffix). */
  desktopIsBetaBuild?: boolean
  host: {
    id: string
    hasSsh: boolean
    connectionState: HostStatus['connection']['state']
    version: string
  }
  hostInfo: HostInfo | null
  remoteStatus: UpdateStatus | null
  sshUpdateState: 'updating' | 'failed' | null
  hasRestartSession: boolean
  hasPendingAction: boolean
  hasLegacyIdleWait: boolean
  /** Previously attempted desktop target version for this host, used to prevent retry loops. */
  attemptedVersion: string | null
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const DIGITS_RE = /^\d+$/

const IN_FLIGHT_PHASES: ReadonlySet<UpdatePhase> = new Set([
  'checking',
  'moving',
  'accepted',
  'downloading',
  'awaiting_confirmation',
  'waiting_for_idle',
  'awaiting_host_confirmation',
  'restarting',
])

/** Parses a strict semantic version (`major.minor.patch[-prerelease][+build]`). */
export function parseSemver(version: string | null | undefined): ParsedSemver | null {
  if (!version) return null
  const trimmed = version.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null
  }
  const prerelease = match[4] ?? null
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: prerelease
      ? `${major}.${minor}.${patch}-${prerelease}`
      : `${major}.${minor}.${patch}`,
  }
}

/**
 * Compares two strict semantic versions according to SemVer 2.0.0 precedence.
 * Returns >0 if `a > b`, <0 if `a < b`, 0 if equal, or null when either string is not valid semver.
 */
export function compareStrictSemver(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) return null
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.prerelease === right.prerelease) return 0
  if (left.prerelease === null) return 1
  if (right.prerelease === null) return -1

  const leftIds = left.prerelease.split('.')
  const rightIds = right.prerelease.split('.')
  const len = Math.min(leftIds.length, rightIds.length)
  for (let i = 0; i < len; i++) {
    const l = leftIds[i]!
    const r = rightIds[i]!
    if (l === r) continue
    const lNum = DIGITS_RE.test(l)
    const rNum = DIGITS_RE.test(r)
    if (lNum && rNum) return Number(l) - Number(r)
    if (lNum) return -1
    if (rNum) return 1
    return l < r ? -1 : 1
  }
  return leftIds.length - rightIds.length
}

/**
 * Whether `version` is a real packaged desktop release version eligible to drive remote daemon
 * updates. Rejects `0.0.0` local development builds and prerelease builds that have no published
 * stable daemon release.
 */
export function isValidDesktopReleaseVersion(version: string | null | undefined): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) return false
  if (parsed.prerelease !== null) return false
  return true
}

/**
 * Whether `version` is a real installed remote daemon version eligible for automatic updates.
 * Rejects `0.0.0` development checkouts so auto-update never overwrites a developer's local daemon.
 */
export function isValidRemoteDaemonVersion(version: string | null | undefined): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) return false
  return true
}

/**
 * Whether a remote SSH daemon version is strictly older than the running Kettu Desktop release.
 * Returns false if either version is invalid, `0.0.0`, or if the desktop build is a prerelease.
 */
export function isSshDaemonStrictlyOlder(
  remoteVersion: string | null | undefined,
  desktopVersion: string | null | undefined,
): boolean {
  if (!isValidDesktopReleaseVersion(desktopVersion)) return false
  if (!isValidRemoteDaemonVersion(remoteVersion)) return false
  const cmp = compareStrictSemver(remoteVersion, desktopVersion)
  return cmp !== null && cmp < 0
}

/** Whether a remote host's reported UpdateStatus already has an update operation underway. */
export function isRemoteStatusInFlight(status: UpdateStatus | null): boolean {
  if (!status) return false
  if (status.phase && IN_FLIGHT_PHASES.has(status.phase)) return true
  if (status.restartWhenIdle !== null) return true
  if (status.confirmation || status.hostConfirmation) return true
  return (
    status.state.kind === 'checking' ||
    status.state.kind === 'moving' ||
    status.state.kind === 'downloading'
  )
}

/**
 * Evaluates whether a connected SSH host should be automatically updated to match Kettu Desktop,
 * choosing native remote `AdminUpdates` (`whenIdle`-capable) over the legacy SSH installer whenever
 * advertised by the remote daemon.
 */
export function evaluateSshAutoUpdate(input: SshAutoUpdateCandidateInput): SshAutoUpdateDecision {
  if (!input.enabled) return { action: 'skip', reason: 'disabled' }
  if (!input.host.hasSsh) return { action: 'skip', reason: 'not_ssh' }
  if (input.host.connectionState !== 'online') return { action: 'skip', reason: 'offline' }
  if (input.desktopIsDev || !isValidDesktopReleaseVersion(input.desktopVersion)) {
    return { action: 'skip', reason: 'invalid_desktop_version' }
  }

  const desktopParsed = parseSemver(input.desktopVersion)!
  const effectiveRemote =
    input.remoteStatus?.current || input.hostInfo?.version || input.host.version
  if (!isValidRemoteDaemonVersion(effectiveRemote)) {
    return { action: 'skip', reason: 'invalid_remote_version' }
  }
  if (!isSshDaemonStrictlyOlder(effectiveRemote, desktopParsed.normalized)) {
    return { action: 'skip', reason: 'not_older' }
  }

  if (
    input.hasRestartSession ||
    input.sshUpdateState === 'updating' ||
    input.hasPendingAction ||
    input.hasLegacyIdleWait ||
    isRemoteStatusInFlight(input.remoteStatus)
  ) {
    return { action: 'skip', reason: 'in_flight' }
  }

  if (input.attemptedVersion === desktopParsed.normalized) {
    return { action: 'skip', reason: 'already_attempted' }
  }

  // Wait until host.info (and updates.status when supported) have been fetched so we prefer the
  // daemon's native AdminUpdates whenIdle flow instead of falling back prematurely to SSH.
  if (!input.hostInfo) return { action: 'wait_for_info' }

  const remoteParsed = parseSemver(effectiveRemote)!
  const desktopIsBeta = input.desktopIsBetaBuild === true || input.desktopChannel === 'beta'
  if (input.hostInfo.updates) {
    if (!input.remoteStatus) return { action: 'wait_for_info' }
    if (input.remoteStatus.state.kind === 'off') {
      return { action: 'skip', reason: 'unsupported_remote' }
    }
    const remoteChannel: UpdateChannel = input.remoteStatus.channel === 'beta' ? 'beta' : 'stable'
    if (desktopIsBeta && remoteChannel !== 'beta') {
      return { action: 'skip', reason: 'channel_mismatch' }
    }
    return {
      action: 'trigger',
      channel: 'remote-admin',
      fromVersion: remoteParsed.normalized,
      targetVersion: desktopParsed.normalized,
    }
  }

  // Hosts that explicitly report why remote updates are unavailable (container, foreground,
  // development, or package manager) cannot be updated over SSH either.
  if (input.hostInfo.updatesUnavailableReason) {
    return { action: 'skip', reason: 'unsupported_remote' }
  }

  // Legacy SSH daemons do not have update channels and always track stable releases; never push a
  // beta desktop version over them via SSH fallback.
  if (desktopIsBeta) {
    return { action: 'skip', reason: 'channel_mismatch' }
  }

  return {
    action: 'trigger',
    channel: 'ssh',
    fromVersion: remoteParsed.normalized,
    targetVersion: desktopParsed.normalized,
  }
}

export interface BusySessionLike {
  origin?: string
  archivedAt: number | null
  status: string
}

export interface BusyTerminalLike {
  busy: boolean
  exitCode: number | null
}

/** Counts active non-subagent sessions and busy terminals that would be interrupted by a restart. */
export function countBusyHostWork(
  sessions: readonly BusySessionLike[],
  terminals: readonly BusyTerminalLike[],
): { sessions: number; terminals: number } {
  let busySessions = 0
  for (const session of sessions) {
    if (session.origin === 'subagent' || session.archivedAt !== null) continue
    if (session.status === 'running' || session.status === 'awaiting_permission') {
      busySessions++
    }
  }
  let busyTerminals = 0
  for (const terminal of terminals) {
    if (terminal.busy && terminal.exitCode === null) {
      busyTerminals++
    }
  }
  return { sessions: busySessions, terminals: busyTerminals }
}
