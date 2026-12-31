// Multi-host client update orchestrator for the desktop renderer.
// Tracks update status across this computer and every paired remote host (desktop apps,
// service-managed daemons, and SSH-managed daemons), enforces safe confirmation and restart
// ordering (this computer always restarts last), and reconciles versions across disconnects.

import { useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import {
  deriveBrowserExtensionUpdateOffer,
  type BrowserExtensionUpdateStatus,
} from '@shared/browser-extension-updates'
import {
  deriveFleetCombinedView,
  deriveFleetHarnessSummary,
  fleetClientDismissId,
  type FleetCombinedView,
  type FleetHarnessHostInput,
  type FleetHarnessItem,
  type FleetHarnessSummary,
} from '@shared/fleet-harness-updates'
import {
  canOfferSelfVersionToHost,
  compareFleetVersions,
  computeFleetLatestByChannel,
  deriveFleetNode,
  deriveFleetSummary,
  evaluateRemoteUpdateResponse,
  evaluateRestartSession,
  failedToReachReleases,
  FLEET_CHANNEL_MISMATCH_ERROR,
  FLEET_CONFIRM_NOT_APPLIED_ERROR,
  FLEET_CONFIRM_TIMEOUT_ERROR,
  FLEET_HOST_BUSY_ERROR,
  FLEET_RESTART_INCOMPLETE_ERROR,
  FLEET_REMOTE_CHECK_STALE_MS,
  FLEET_RESTART_SESSION_TTL_MS,
  FLEET_RESTART_TIMEOUT_MS,
  FLEET_WORK_CHECK_FAILED_ERROR,
  fleetLatestForChannel,
  isConfirmationOutcomeSatisfied,
  isRestartSessionExpired,
  isStaleRemoteUpdateStatus,
  needsRemoteUpdateCheck,
  shouldAutoConfirmRemote,
  targetVersionOf,
  updateChannelOf,
  type FleetLegacySshWaiting,
  type FleetNodeSnapshot,
  type FleetRestartSession,
  type FleetSummary,
  type FleetUpdateStrategy,
  type FleetVersionByChannel,
} from '@shared/fleet-updates'
import type { HarnessId } from '@shared/thread'
import { evaluateSshAutoUpdate, type SshAutoUpdateAttempt } from '@shared/ssh-auto-update'
import {
  isHostAdminEvent,
  type HostAdminArgs,
  type HostAdminEvent,
  type HostAdminMethod,
  type HostAdminResult,
  type HostInfo,
} from '@shared/remote/host-admin'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { localDay } from '@shared/remote/relay-report'
import {
  isPrereleaseVersion,
  skippedVersionOnOffer,
  type UpdateBusySummary,
  type UpdateChannel,
  type UpdateConfirmationAction,
  type UpdateConfirmationRequest,
  type UpdateStatus,
} from '@shared/updates'
import { toast } from '@renderer/components/ui/toast'
import {
  confirmCommands,
  programCommandsForTargets,
} from '@renderer/features/updates/command-confirm-model'
import {
  endFleetHarnessBatch,
  fleetHarnessHostClosed,
  stopFleetHarnessBatch,
  updateFleetHarnesses,
} from '@renderer/features/updates/harness-updates'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { readJson, writeJson } from '@renderer/lib/storage'
import { clockTime, subscribeClock } from '@renderer/lib/use-now'
import { agentChecksOff, checkHostAgentUpdates, usableAgents, useAgentsStore } from './agents'
import {
  checkBrowserExtensionUpdates,
  useBrowserExtensionUpdatesStore,
} from './browser-extension-updates'
import { checkRunningWork, readRunningWork, WORK_CHECK_ATTEMPTS } from './host-running-work'
import {
  changeHarnessWait,
  isHostInstallingHarness,
  remoteBlockingHarnessHostIds,
  harnessRestartHoldHosts,
  refreshHarnessWait,
  fleetUpdateMembership,
  type HarnessWaits,
} from './fleet-harness-waits'
import { syncHostScopeAgents } from './host-scope'
import {
  dismissSshUpdate,
  dismissWslUpdate,
  updateSshHost,
  updateWslHost,
  useHostsStore,
} from './hosts'
import {
  allHostHarnessCounts,
  harnessRunningByHostKey,
  runningByHostCounts,
  runningByHostKey,
  useSessionsStore,
} from './sessions'
import { useSettingsStore } from './settings'
import { checkForUpdates, openUpdateDialog, setSettingsDot, useUpdatesStore } from './updates'

const RESTART_SESSIONS_KEY = 'fleetUpdates.restarts'
const SSH_AUTO_ATTEMPTS_KEY = 'fleetUpdates.sshAutoAttempts'
const DISMISSED_BANNER_KEY = 'fleetUpdates.dismissed'
const DISMISSED_IDS_KEY = 'fleetUpdates.dismissedIds'
const STABLE_CHECK_DAYS_KEY = 'fleetUpdates.stableCheckDays'
const MAX_DISMISSED_IDS = 200
const LEGACY_IDLE_POLL_MS = 3_000
const LEGACY_IDLE_CONFIRM_STREAK = 2
const AUTO_CHECK_COOLDOWN_MS = 5 * 60 * 1000
const CONFIRM_RPC_TIMEOUT_MS = 25_000
const SELF_KEY = '__self__'

export type LegacySshBusyProbeResult =
  | ({ ok: true } & Pick<
      UpdateBusySummary,
      'sessions' | 'terminals' | 'backgroundTerminals' | 'harnessInstalling'
    >)
  | { ok: false }

export type LegacySshBusyProbe = (host: HostStatus) => Promise<LegacySshBusyProbeResult>

export interface CompletedFleetNode {
  fromVersion: string
  toVersion: string
  at: number
}

export interface CheckedIdleTarget {
  current: string
  channel: UpdateChannel
  latestVersion: string
}

interface FleetUpdatesStore {
  strategy: FleetUpdateStrategy
  checkingAll: boolean
  batchActive: boolean
  /** Host keys (`__self__` or remote host id) included in the active or most recent batch. */
  batchMembers: Record<string, true>
  /** Host keys explicitly skipped by the user during the current batch. */
  batchSkipped: Record<string, true>
  /** Remote SSH host ids currently managed by desktop auto-sync (uses `whenIdle` strategy). */
  autoSyncMembers: Record<string, true>
  /** Legacy SSH hosts deferring installation until active sessions and terminals finish. */
  legacySshWaiting: Record<string, FleetLegacySshWaiting>
  harnessWaits: HarnessWaits
  hostInfos: Record<string, HostInfo>
  remoteStatuses: Record<string, UpdateStatus>
  /** Remote hosts that explicitly checked on their own channel and confirmed `idle` against a fleet version. */
  checkedIdleTargets: Record<string, CheckedIdleTarget>
  restartSessions: Record<string, FleetRestartSession>
  completed: Record<string, CompletedFleetNode>
  localErrors: Record<string, string>
  /** Action-in-flight flags per host key to prevent duplicate rapid clicks. */
  pendingActions: Record<string, string>
  /** Self-managed CLI harness keys awaiting per-host command confirmation during a batch. */
  pendingConfirmHarnesses: Record<string, true>
  /** Timestamp of the most recent fleet-wide update check initiated from this client. */
  lastCheckedAt: number | null
  /** Dismissed fleet banner version in the sidebar until a newer target version appears. */
  dismissedVersion: string | null
  /** Stable per-task/per-offer IDs dismissed from the sidebar (subset-matched against polling). */
  dismissedTaskIds: string[]
}

function readRestartSessions(): Record<string, FleetRestartSession> {
  if (isWeb) return {}
  const raw = readJson<unknown>(RESTART_SESSIONS_KEY, null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const now = Date.now()
  const kept: Record<string, FleetRestartSession> = {}
  for (const [hostId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const rec = value as Partial<FleetRestartSession>
    if (
      typeof rec.fromVersion === 'string' &&
      typeof rec.startedAt === 'number' &&
      now - rec.startedAt < FLEET_RESTART_SESSION_TTL_MS
    ) {
      kept[hostId] = {
        fromVersion: rec.fromVersion,
        targetVersion: typeof rec.targetVersion === 'string' ? rec.targetVersion : null,
        startedAt: rec.startedAt,
        sawDisconnect: rec.sawDisconnect === true,
      }
    }
  }
  return kept
}

function persistRestartSessions(sessions: Record<string, FleetRestartSession>): void {
  if (isWeb) return
  writeJson(RESTART_SESSIONS_KEY, sessions)
}

function readSshAutoAttempts(): Record<string, SshAutoUpdateAttempt> {
  if (isWeb) return {}
  const raw = readJson<unknown>(SSH_AUTO_ATTEMPTS_KEY, null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const kept: Record<string, SshAutoUpdateAttempt> = {}
  for (const [hostId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const rec = value as Partial<SshAutoUpdateAttempt>
    if (typeof rec.targetVersion === 'string' && typeof rec.at === 'number') {
      kept[hostId] = { targetVersion: rec.targetVersion, at: rec.at }
    }
  }
  return kept
}

function persistSshAutoAttempts(attempts: Record<string, SshAutoUpdateAttempt>): void {
  if (isWeb) return
  writeJson(SSH_AUTO_ATTEMPTS_KEY, attempts)
}

function readDismissedBanner(): string | null {
  if (isWeb) return null
  const raw = readJson<unknown>(DISMISSED_BANNER_KEY, null)
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

function persistDismissedBanner(key: string | null): void {
  if (isWeb) return
  writeJson(DISMISSED_BANNER_KEY, key)
}

function readDismissedTaskIds(): string[] {
  if (isWeb) return []
  const raw = readJson<unknown>(DISMISSED_IDS_KEY, [])
  if (!Array.isArray(raw)) return []
  return raw
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .slice(-MAX_DISMISSED_IDS)
}

function persistDismissedTaskIds(ids: readonly string[]): void {
  if (isWeb) return
  writeJson(DISMISSED_IDS_KEY, ids.slice(-MAX_DISMISSED_IDS))
}

/** Today's hosts on Stable that were already checked by themselves; other days are dropped. */
function stableHostsCheckedOn(day: string): string[] {
  const raw = readJson<{ day?: unknown; hosts?: unknown } | null>(STABLE_CHECK_DAYS_KEY, null)
  if (!raw || raw.day !== day || !Array.isArray(raw.hosts)) return []
  return raw.hosts.filter((id): id is string => typeof id === 'string')
}

export const useFleetUpdatesStore = create<FleetUpdatesStore>()(() => ({
  strategy: 'whenIdle',
  checkingAll: false,
  batchActive: false,
  batchMembers: {},
  batchSkipped: {},
  autoSyncMembers: {},
  legacySshWaiting: {},
  harnessWaits: {},
  hostInfos: {},
  remoteStatuses: {},
  checkedIdleTargets: {},
  restartSessions: readRestartSessions(),
  completed: {},
  localErrors: {},
  pendingActions: {},
  pendingConfirmHarnesses: {},
  lastCheckedAt: null,
  dismissedVersion: readDismissedBanner(),
  dismissedTaskIds: readDismissedTaskIds(),
}))

// Track auto-confirmed request ids, consumed confirmations (to reject out-of-order stale RPC
// replays), per-host explicit "Restart now" overrides, auto-triggered ready->restart transitions,
// stalled remote restarting snapshots, and SSH auto-sync deduplication / single-flight guards.
const autoConfirmedRequests = new Set<string>()
const consumedConfirmations = new Map<string, number>()
const immediateRestartHosts = new Set<string>()
const interactiveUpdateHosts = new Set<string>()
const autoRestartedVersions = new Map<string, string>()
const stalledRestartSignatures = new Map<string, string>()
const disconnectedWaits = new Map<string, object>()
let sshAutoAttempts: Record<string, SshAutoUpdateAttempt> = readSshAutoAttempts()
const sshAutoLaunching = new Set<string>()
const syncingHostInfo = new Map<string, Promise<void>>()
const pendingHostResyncs = new Map<
  string,
  { settleSameVersionRestart?: boolean; forceCheck?: boolean }
>()
const autoCheckAttempts = new Map<string, number>()
let restartExpiryTimer: ReturnType<typeof setTimeout> | null = null

const MAX_CONSUMED_CONFIRMATIONS = 200

function confirmationKey(hostId: string, requestId: string): string {
  return `${hostId}\0${requestId}`
}

function confirmationAutoKey(hostId: string, confirmation: UpdateConfirmationRequest): string {
  return `${hostId}\0${confirmation.requestId}\0${confirmation.requestedAt}`
}

function markConfirmationConsumed(hostId: string, requestId: string, requestedAt: number): void {
  const key = confirmationKey(hostId, requestId)
  const prev = consumedConfirmations.get(key)
  if (prev === undefined || requestedAt > prev) {
    consumedConfirmations.set(key, requestedAt)
  }
  if (consumedConfirmations.size > MAX_CONSUMED_CONFIRMATIONS) {
    const oldest = consumedConfirmations.keys().next().value
    if (oldest !== undefined) consumedConfirmations.delete(oldest)
  }
}

function isConsumedConfirmation(hostId: string, confirmation: UpdateConfirmationRequest): boolean {
  const consumedAt = consumedConfirmations.get(confirmationKey(hostId, confirmation.requestId))
  return consumedAt !== undefined && confirmation.requestedAt <= consumedAt
}

function isPostConfirmationPhase(phase: UpdateStatus['phase']): boolean {
  return (
    phase === 'waiting_for_idle' ||
    phase === 'awaiting_host_confirmation' ||
    phase === 'restarting' ||
    phase === 'cancelled' ||
    phase === 'failed'
  )
}

function withRpcTimeout<T>(promise: Promise<T>, timeoutMs: number, errorCode: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(errorCode)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

interface LegacyIdleWatcher {
  asked: boolean
  timer: ReturnType<typeof setInterval>
  streak: number
  failures: number
  checking: boolean
  targetVersion: string
}

const legacyIdleWatchers = new Map<string, LegacyIdleWatcher>()
let legacyIdlePollMs = LEGACY_IDLE_POLL_MS
let legacyBusyProbe: LegacySshBusyProbe | null = null
let fleetCleanup: (() => void) | null = null

function recordSshAutoAttempt(hostId: string, targetVersion: string | null): void {
  if (!targetVersion) return
  sshAutoAttempts = {
    ...sshAutoAttempts,
    [hostId]: { targetVersion, at: Date.now() },
  }
  persistSshAutoAttempts(sshAutoAttempts)
}

function clearSshAutoAttempt(hostId: string): void {
  if (!(hostId in sshAutoAttempts)) return
  const next = { ...sshAutoAttempts }
  delete next[hostId]
  sshAutoAttempts = next
  persistSshAutoAttempts(next)
}

function clearAllSshAutoAttempts(): void {
  if (Object.keys(sshAutoAttempts).length === 0) return
  sshAutoAttempts = {}
  persistSshAutoAttempts(sshAutoAttempts)
}

function setAutoSyncMember(hostId: string, active: boolean): void {
  useFleetUpdatesStore.setState((s) => {
    const has = Boolean(s.autoSyncMembers[hostId])
    if (has === active) return s
    const next = { ...s.autoSyncMembers }
    if (active) next[hostId] = true
    else delete next[hostId]
    return { autoSyncMembers: next }
  })
}

function setLegacySshWaiting(hostId: string, waiting: FleetLegacySshWaiting | null): void {
  useFleetUpdatesStore.setState((s) => {
    const prev = s.legacySshWaiting[hostId]
    if (waiting === null && prev === undefined) {
      return s
    }
    if (
      waiting !== null &&
      prev &&
      prev.targetVersion === waiting.targetVersion &&
      prev.sessions === waiting.sessions &&
      prev.terminals === waiting.terminals &&
      prev.harnessInstalling === waiting.harnessInstalling &&
      prev.backgroundTerminals === waiting.backgroundTerminals
    ) {
      return s
    }
    const next = { ...s.legacySshWaiting }
    if (waiting === null) delete next[hostId]
    else next[hostId] = waiting
    return { legacySshWaiting: next }
  })
}

function clearLegacyIdleWatcher(hostId: string): void {
  const existing = legacyIdleWatchers.get(hostId)
  if (existing) {
    clearInterval(existing.timer)
    legacyIdleWatchers.delete(hostId)
  }
  setLegacySshWaiting(hostId, null)
}

function clearAllLegacyIdleWatchers(): void {
  for (const watcher of legacyIdleWatchers.values()) {
    clearInterval(watcher.timer)
  }
  legacyIdleWatchers.clear()
  if (Object.keys(useFleetUpdatesStore.getState().legacySshWaiting).length > 0) {
    useFleetUpdatesStore.setState({ legacySshWaiting: {} })
  }
}

function stopAllSshAutoSync(): void {
  for (const hostId of Object.keys(useFleetUpdatesStore.getState().harnessWaits))
    setHarnessWait(hostId, 'auto')
  for (const [hostId, watcher] of legacyIdleWatchers)
    if (!watcher.asked) clearLegacyIdleWatcher(hostId)
  if (Object.keys(useFleetUpdatesStore.getState().autoSyncMembers).length > 0) {
    useFleetUpdatesStore.setState({ autoSyncMembers: {} })
  }
}

/** Test hook to customize legacy SSH busy probing and polling interval without mocking internals. */
export function configureSshAutoUpdateForTesting(options: {
  idlePollMs?: number
  busyProbe?: LegacySshBusyProbe | null
}): void {
  if (options.idlePollMs !== undefined) legacyIdlePollMs = options.idlePollMs
  if (options.busyProbe !== undefined) legacyBusyProbe = options.busyProbe
}

/** Resets in-memory and persisted SSH auto-update deduplication and active watchers (for tests). */
export function resetSshAutoUpdateState(): void {
  stopAllSshAutoSync()
  clearAllLegacyIdleWatchers()
  clearRestartExpiryTimer()
  consumedConfirmations.clear()
  immediateRestartHosts.clear()
  interactiveUpdateHosts.clear()
  stalledRestartSignatures.clear()
  disconnectedWaits.clear()
  useFleetUpdatesStore.setState({ harnessWaits: {} })
  sshAutoLaunching.clear()
  syncingHostInfo.clear()
  pendingHostResyncs.clear()
  autoCheckAttempts.clear()
  clearAllSshAutoAttempts()
  legacyIdlePollMs = LEGACY_IDLE_POLL_MS
  legacyBusyProbe = null
}

function restartSignatureOf(status: UpdateStatus): string {
  return `${status.current}|${status.requestId ?? ''}|${targetVersionOf(status) ?? ''}`
}

function clearRestartExpiryTimer(): void {
  if (restartExpiryTimer !== null) {
    clearTimeout(restartExpiryTimer)
    restartExpiryTimer = null
  }
}

/** Schedules a single timer for the earliest restart timeout or hard TTL expiry across all hosts. */
function scheduleRestartExpiry(now = Date.now()): void {
  clearRestartExpiryTimer()
  const sessions = Object.values(useFleetUpdatesStore.getState().restartSessions)
  if (sessions.length === 0) return

  let nextDeadline = Number.POSITIVE_INFINITY
  for (const session of sessions) {
    const timeoutAt = session.startedAt + FLEET_RESTART_TIMEOUT_MS
    const expireAt = session.startedAt + FLEET_RESTART_SESSION_TTL_MS
    const candidate = now < timeoutAt ? timeoutAt : expireAt
    if (candidate < nextDeadline) nextDeadline = candidate
  }
  if (!Number.isFinite(nextDeadline)) return

  const delay = Math.max(0, nextDeadline - now)
  restartExpiryTimer = setTimeout(() => {
    restartExpiryTimer = null
    reconcileRestartSessions()
  }, delay)
}

/**
 * Evaluates active restart sessions against live host state and clock time, clearing any that
 * completed, stalled online on the previous version, were superseded, or passed the hard TTL.
 */
export function reconcileRestartSessions(
  now = Date.now(),
  options?: { confirmedOnlineHostId?: string; settleSameVersionHostId?: string },
): void {
  const fleet = useFleetUpdatesStore.getState()
  const entries = Object.entries(fleet.restartSessions)
  if (entries.length === 0) {
    clearRestartExpiryTimer()
    return
  }

  const hosts = useHostsStore.getState().status?.hosts ?? []
  const hostById = new Map(hosts.map((h) => [h.id, h]))
  const sshUpdates = useHostsStore.getState().sshUpdates

  let nextRestarts: Record<string, FleetRestartSession> | null = null
  let nextErrors: Record<string, string> | null = null
  let nextAuto: Record<string, true> | null = null
  let nextCompleted: Record<string, CompletedFleetNode> | null = null
  const completedHostIds: string[] = []

  for (const [hostId, session] of entries) {
    const confirmedOnline = hostId === options?.confirmedOnlineHostId
    // Wait for an in-flight reconnect sync before declaring a same-version stall unless TTL expired.
    if (syncingHostInfo.has(hostId) && !confirmedOnline && !isRestartSessionExpired(session, now)) {
      continue
    }

    const host = hostById.get(hostId) ?? null
    const hostInfo = fleet.hostInfos[hostId] ?? null
    const status = fleet.remoteStatuses[hostId] ?? null
    const sshState = sshUpdates[hostId]?.state ?? null
    const online = host?.connection.state === 'online' || confirmedOnline

    let evaluation = evaluateRestartSession({
      session,
      currentVersion: host?.version ?? hostInfo?.version ?? session.fromVersion,
      hostInfo,
      status,
      online,
      sshUpdateState: sshState,
      now,
    })

    // Explicit reconnect confirmed the host is live on the old version without an active restart.
    if (
      evaluation.kind === 'active' &&
      online &&
      sshState !== 'updating' &&
      hostId === options?.settleSameVersionHostId &&
      status?.phase !== 'restarting'
    ) {
      evaluation = { kind: 'stalled', reason: 'reconnected_same_version' }
    }

    if (evaluation.kind === 'active') continue

    if (!nextRestarts) nextRestarts = { ...fleet.restartSessions }
    delete nextRestarts[hostId]

    if (evaluation.kind === 'completed') {
      completedHostIds.push(hostId)
      if (!nextErrors) nextErrors = { ...fleet.localErrors }
      delete nextErrors[hostId]
      if (!nextAuto) nextAuto = { ...fleet.autoSyncMembers }
      delete nextAuto[hostId]
      if (!nextCompleted) nextCompleted = { ...fleet.completed }
      nextCompleted[hostId] = {
        fromVersion: session.fromVersion,
        toVersion: evaluation.toVersion,
        at: now,
      }
      stalledRestartSignatures.delete(hostId)
      autoRestartedVersions.delete(hostId)
    } else if (evaluation.kind === 'stalled') {
      if (!nextErrors) nextErrors = { ...fleet.localErrors }
      nextErrors[hostId] = FLEET_RESTART_INCOMPLETE_ERROR
      if (!nextAuto) nextAuto = { ...fleet.autoSyncMembers }
      delete nextAuto[hostId]
      if (status?.phase === 'restarting') {
        stalledRestartSignatures.set(hostId, restartSignatureOf(status))
      }
      if (status?.state.kind === 'ready') {
        autoRestartedVersions.set(hostId, status.state.version)
      }
    } else if (evaluation.kind === 'expired') {
      if (!nextAuto) nextAuto = { ...fleet.autoSyncMembers }
      delete nextAuto[hostId]
      if (status?.phase === 'restarting') {
        stalledRestartSignatures.set(hostId, restartSignatureOf(status))
      }
    }
  }

  if (nextRestarts) {
    for (const hostId of completedHostIds) {
      clearLegacyIdleWatcher(hostId)
      const attempt = sshAutoAttempts[hostId]
      const done = nextCompleted?.[hostId]
      if (attempt && done && compareFleetVersions(done.toVersion, attempt.targetVersion) >= 0) {
        clearSshAutoAttempt(hostId)
      }
    }
    persistRestartSessions(nextRestarts)
    useFleetUpdatesStore.setState((s) => ({
      restartSessions: nextRestarts!,
      ...(nextErrors ? { localErrors: nextErrors } : {}),
      ...(nextAuto ? { autoSyncMembers: nextAuto } : {}),
      ...(nextCompleted ? { completed: { ...s.completed, ...nextCompleted } } : {}),
    }))
  }

  scheduleRestartExpiry(now)
}

function setHarnessWait(hostId: string, owner?: 'manual' | 'batch' | 'auto', active = false): void {
  useFleetUpdatesStore.setState((state) => {
    const harnessWaits = changeHarnessWait(state.harnessWaits, hostId, owner, active)
    return harnessWaits === state.harnessWaits ? state : { harnessWaits }
  })
}

function resumeDeferredRemoteRestarts(): void {
  for (const hostId of Object.keys(useFleetUpdatesStore.getState().harnessWaits)) {
    const store = useFleetUpdatesStore.getState()
    const wait = store.harnessWaits[hostId]
    if (!wait || disconnectedWaits.has(hostId) || isHostInstallingHarness(hostId)) continue
    const hosts = useHostsStore.getState().status?.hosts
    if (!hosts?.some((host) => host.id === hostId && host.connection.state === 'online')) continue
    const inBatch = Boolean(
      wait.batch && store.batchActive && store.batchMembers[hostId] && !store.batchSkipped[hostId],
    )
    if (wait.manual || inBatch) {
      if (wait.auto) recordSshAutoAttempt(hostId, selfBuild().selfVersion)
      void runFleetNode(hostId, { joinBatch: inBatch && !wait.manual, resumed: true })
      setHarnessWait(hostId)
    } else {
      setHarnessWait(hostId)
      if (!wait.auto) continue
      const status = store.remoteStatuses[hostId]
      if (status?.state.kind === 'ready' && store.autoSyncMembers[hostId])
        applyRemoteUpdateStatus(hostId, status)
      else void evaluateAutoUpdateSshHosts(hostId)
    }
  }
}

function hostKey(hostId: string | null): string {
  return hostId ?? SELF_KEY
}

function adminCall<M extends HostAdminMethod>(
  hostId: string,
  method: M,
  ...params: HostAdminArgs<M>
): Promise<HostAdminResult<M>> {
  return window.kettu.hosts.request(hostId, method, params[0]) as Promise<HostAdminResult<M>>
}

function setPending(key: string, label: string | null): void {
  useFleetUpdatesStore.setState((s) => {
    const next = { ...s.pendingActions }
    if (label === null) delete next[key]
    else next[key] = label
    return { pendingActions: next }
  })
}

function setLocalError(key: string, message: string | null): void {
  useFleetUpdatesStore.setState((s) => {
    const next = { ...s.localErrors }
    if (message === null) delete next[key]
    else next[key] = message
    return { localErrors: next }
  })
}

function recordRestartSession(hostId: string, session: FleetRestartSession | null): void {
  useFleetUpdatesStore.setState((s) => {
    const next = { ...s.restartSessions }
    if (session === null) delete next[hostId]
    else next[hostId] = session
    persistRestartSessions(next)
    return { restartSessions: next }
  })
  scheduleRestartExpiry()
}

function recordCompleted(hostId: string, fromVersion: string, toVersion: string): void {
  clearLegacyIdleWatcher(hostId)
  stalledRestartSignatures.delete(hostId)
  const attempt = sshAutoAttempts[hostId]
  if (attempt && compareFleetVersions(toVersion, attempt.targetVersion) >= 0) {
    clearSshAutoAttempt(hostId)
  }
  useFleetUpdatesStore.setState((s) => {
    const nextRestarts = { ...s.restartSessions }
    delete nextRestarts[hostId]
    persistRestartSessions(nextRestarts)
    const nextErrors = { ...s.localErrors }
    delete nextErrors[hostId]
    const nextAuto = { ...s.autoSyncMembers }
    delete nextAuto[hostId]
    return {
      restartSessions: nextRestarts,
      localErrors: nextErrors,
      autoSyncMembers: nextAuto,
      completed: {
        ...s.completed,
        [hostId]: { fromVersion, toVersion, at: Date.now() },
      },
    }
  })
  scheduleRestartExpiry()
}

function applyRemoteUpdateStatus(hostId: string, status: UpdateStatus): void {
  const prev = useFleetUpdatesStore.getState()
  const prevStatus = prev.remoteStatuses[hostId] ?? null

  // Reject stale or out-of-order confirmation snapshots whose requestId was already consumed.
  if (status.phase === 'awaiting_confirmation' && status.confirmation) {
    if (isConsumedConfirmation(hostId, status.confirmation)) {
      return
    }
    if (
      prevStatus &&
      !prevStatus.confirmation &&
      isPostConfirmationPhase(prevStatus.phase) &&
      prevStatus.requestId === status.confirmation.requestId &&
      status.confirmation.busy.unsavedFiles === 0 &&
      (status.confirmation.busy.backgroundTerminals ?? 0) === 0 &&
      !status.confirmation.busy.probeIncomplete
    ) {
      markConfirmationConsumed(
        hostId,
        status.confirmation.requestId,
        status.confirmation.requestedAt,
      )
      return
    }
  }

  // Reject stale pre-transition `accepted` snapshots after the same request already progressed
  // to native host confirmation or restarting.
  if (
    status.phase === 'accepted' &&
    status.requestId &&
    prevStatus?.requestId === status.requestId &&
    (prevStatus.phase === 'awaiting_host_confirmation' || prevStatus.phase === 'restarting')
  ) {
    return
  }

  // Once a previously shown confirmation clears or is replaced, record it as consumed so a late
  // RPC response cannot replay the old confirmation card.
  if (
    prevStatus?.confirmation &&
    (status.confirmation?.requestId !== prevStatus.confirmation.requestId ||
      status.confirmation.requestedAt !== prevStatus.confirmation.requestedAt)
  ) {
    markConfirmationConsumed(
      hostId,
      prevStatus.confirmation.requestId,
      prevStatus.confirmation.requestedAt,
    )
  }

  if (
    status.phase === 'restarting' ||
    status.phase === 'awaiting_host_confirmation' ||
    status.phase === 'cancelled' ||
    status.phase === 'failed' ||
    status.phase === 'idle' ||
    status.phase === 'off' ||
    status.state.kind === 'error'
  ) {
    immediateRestartHosts.delete(hostId)
  }

  const restart = prev.restartSessions[hostId]
  const now = Date.now()
  let stalledError: string | null = null
  let preserveLocalError = false

  if (restart) {
    const evaluation = evaluateRestartSession({
      session: restart,
      currentVersion: status.current,
      hostInfo: prev.hostInfos[hostId] ?? null,
      status,
      online: true,
      sshUpdateState: useHostsStore.getState().sshUpdates[hostId]?.state ?? null,
      now,
    })
    if (evaluation.kind === 'completed') {
      recordCompleted(hostId, restart.fromVersion, evaluation.toVersion)
      autoRestartedVersions.delete(hostId)
    } else if (evaluation.kind === 'stalled') {
      recordRestartSession(hostId, null)
      setAutoSyncMember(hostId, false)
      stalledError = FLEET_RESTART_INCOMPLETE_ERROR
      if (status.phase === 'restarting') {
        stalledRestartSignatures.set(hostId, restartSignatureOf(status))
      }
      if (status.state.kind === 'ready') {
        autoRestartedVersions.set(hostId, status.state.version)
      }
    } else if (evaluation.kind === 'superseded' || evaluation.kind === 'expired') {
      recordRestartSession(hostId, null)
      if (
        evaluation.kind === 'expired' ||
        status.phase === 'failed' ||
        status.phase === 'cancelled' ||
        status.state.kind === 'error'
      ) {
        setAutoSyncMember(hostId, false)
      }
      if (evaluation.kind === 'expired' && status.phase === 'restarting') {
        stalledRestartSignatures.set(hostId, restartSignatureOf(status))
      } else {
        stalledRestartSignatures.delete(hostId)
      }
    }
  } else if (status.phase === 'restarting') {
    const sig = restartSignatureOf(status)
    if (stalledRestartSignatures.get(hostId) === sig) {
      // Do not recreate a fresh restartSession from the same stuck restarting snapshot.
      preserveLocalError = true
    } else {
      stalledRestartSignatures.delete(hostId)
      recordRestartSession(hostId, {
        fromVersion: status.current,
        targetVersion: targetVersionOf(status),
        startedAt: now,
        sawDisconnect: false,
      })
    }
  } else if (
    status.phase === 'failed' ||
    status.phase === 'cancelled' ||
    status.state.kind === 'error'
  ) {
    stalledRestartSignatures.delete(hostId)
    setAutoSyncMember(hostId, false)
  } else if (
    status.phase === 'checking' ||
    status.phase === 'moving' ||
    status.phase === 'accepted' ||
    status.phase === 'downloading' ||
    status.phase === 'awaiting_confirmation' ||
    status.phase === 'waiting_for_idle' ||
    status.phase === 'awaiting_host_confirmation'
  ) {
    stalledRestartSignatures.delete(hostId)
  }

  const keepSameConfirmationError =
    status.phase === 'awaiting_confirmation' &&
    Boolean(status.confirmation) &&
    prevStatus?.phase === 'awaiting_confirmation' &&
    prevStatus.confirmation?.requestId === status.confirmation?.requestId

  if (interactiveUpdateHosts.has(hostId)) {
    const wasStarting =
      prevStatus?.phase === 'accepted' ||
      prevStatus?.phase === 'downloading' ||
      prevStatus?.phase === 'checking' ||
      prevStatus?.state.kind === 'downloading' ||
      prevStatus?.state.kind === 'checking'
    if (
      status.state.kind === 'idle' &&
      wasStarting &&
      compareFleetVersions(status.current, prevStatus?.current) <= 0
    ) {
      interactiveUpdateHosts.delete(hostId)
      notifyRemoteNoUpdate(hostId, status)
    } else if (
      (status.state.kind === 'downloading' && (status.progress ?? status.state.percent) > 5) ||
      status.state.kind === 'ready' ||
      status.state.kind === 'error' ||
      status.state.kind === 'off' ||
      status.phase === 'restarting' ||
      status.phase === 'failed' ||
      status.phase === 'cancelled'
    ) {
      interactiveUpdateHosts.delete(hostId)
    }
  }

  useFleetUpdatesStore.setState((s) => {
    const nextErrors = { ...s.localErrors }
    if (stalledError) {
      nextErrors[hostId] = stalledError
    } else if (!preserveLocalError && !keepSameConfirmationError && status.state.kind !== 'error') {
      delete nextErrors[hostId]
    }
    const existingIdle = s.checkedIdleTargets[hostId]
    const keepIdle =
      existingIdle &&
      status.state.kind === 'idle' &&
      existingIdle.current === status.current &&
      existingIdle.channel === updateChannelOf(status)
    let nextCheckedIdle = s.checkedIdleTargets
    if (existingIdle && !keepIdle) {
      nextCheckedIdle = { ...s.checkedIdleTargets }
      delete nextCheckedIdle[hostId]
    }
    return {
      remoteStatuses: { ...s.remoteStatuses, [hostId]: status },
      localErrors: nextErrors,
      ...(nextCheckedIdle !== s.checkedIdleTargets ? { checkedIdleTargets: nextCheckedIdle } : {}),
    }
  })

  // Auto-answer timing confirmation for hosts participating in a manual batch, SSH auto-sync, or
  // an explicit per-host "Restart now" override.
  // SSH auto-sync strictly uses `whenIdle` unless the user explicitly invoked `restartFleetNodeNow`.
  const store = useFleetUpdatesStore.getState()
  const inBatch = Boolean(
    store.batchActive && store.batchMembers[hostId] && !store.batchSkipped[hostId],
  )
  const inAutoSync = Boolean(
    useSettingsStore.getState().settings.remote.autoUpdateSshDaemons &&
    store.autoSyncMembers[hostId],
  )
  if (status.phase === 'awaiting_confirmation' && status.confirmation) {
    const reqId = status.confirmation.requestId
    const confirmKey = confirmationAutoKey(hostId, status.confirmation)
    const preferNow = immediateRestartHosts.has(hostId)
    if (preferNow) immediateRestartHosts.delete(hostId)
    const selfDeviceId = useHostsStore.getState().status?.self.deviceId ?? null
    const autoAction = preferNow
      ? shouldAutoConfirmRemote(status.confirmation, 'now', true, selfDeviceId)
      : inBatch
        ? shouldAutoConfirmRemote(status.confirmation, store.strategy, true, selfDeviceId)
        : inAutoSync
          ? shouldAutoConfirmRemote(status.confirmation, 'whenIdle', true, selfDeviceId)
          : null
    if (autoAction && !autoConfirmedRequests.has(confirmKey)) {
      autoConfirmedRequests.add(confirmKey)
      void confirmFleetNode(hostId, reqId, autoAction, { auto: !preferNow })
    }
  }

  // If a remote host finished downloading into plain `ready` during a batch or SSH auto-sync,
  // trigger its restart step automatically unless the batch selected `downloadOnly`. Hold the
  // restart if a harness update is actively installing on that host so it is never killed mid-run.
  if (
    (immediateRestartHosts.has(hostId) ||
      (inBatch ? store.strategy !== 'downloadOnly' : inAutoSync)) &&
    !store.localErrors[hostId] &&
    status.state.kind === 'ready' &&
    (!status.phase || status.phase === 'ready') &&
    status.restartWhenIdle === null &&
    !status.confirmation &&
    !status.hostConfirmation
  ) {
    if (
      !(immediateRestartHosts.has(hostId) || (inBatch && store.strategy === 'now')) &&
      (store.harnessWaits[hostId] || isHostInstallingHarness(hostId))
    ) {
      if (inBatch) setHarnessWait(hostId, 'batch', true)
      if (inAutoSync) setHarnessWait(hostId, 'auto', true)
    } else {
      const version = status.state.version
      if (autoRestartedVersions.get(hostId) !== version) {
        autoRestartedVersions.set(hostId, version)
        void triggerRemoteRestart(hostId, status)
      }
    }
  }
}

function hostNameForNotice(hostId: string): string {
  const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId) ?? null
  if (host) return hostDisplayName(host)
  return useFleetUpdatesStore.getState().hostInfos[hostId]?.name ?? hostId
}

function notifyRemoteNoUpdate(hostId: string, status: UpdateStatus | null | undefined): void {
  const channel = updateChannelOf(status)
  const channelLabel = i18n.t(
    channel === 'beta' ? 'updates:fleet.channelBeta' : 'updates:fleet.channelStable',
  )
  toast(
    i18n.t('updates:fleet.noUpdateOnChannel', {
      host: hostNameForNotice(hostId),
      channel: channelLabel,
    }),
    undefined,
    { tone: 'info' },
  )
}

function notifyRemoteUnavailable(hostId: string, kind: 'unsupported' | 'manual_link'): void {
  const key =
    kind === 'manual_link'
      ? 'updates:fleet.updateManualLinkHost'
      : 'updates:fleet.updateUnavailableHost'
  toast(i18n.t(key, { host: hostNameForNotice(hostId) }), undefined, { tone: 'info' })
}

function localUpdateChannel(localStatus: UpdateStatus | null): UpdateChannel {
  if (localStatus?.channel === 'beta' || localStatus?.channel === 'stable') {
    return localStatus.channel
  }
  return useSettingsStore.getState()?.settings?.updates?.channel === 'beta' ? 'beta' : 'stable'
}

function isLocalActiveBetaVersion(version: string | null | undefined): boolean {
  const betaStatus = useUpdatesStore.getState().beta?.status
  return Boolean(
    betaStatus?.isActiveBeta && version && compareFleetVersions(betaStatus.version, version) === 0,
  )
}

function latestKnownFleetVersionByChannel(): FleetVersionByChannel {
  const hostsStatus = useHostsStore.getState().status
  const localStatus = useUpdatesStore.getState().status
  const fleet = useFleetUpdatesStore.getState()
  const localChannel = localUpdateChannel(localStatus)
  const localCurrent = localStatus?.current ?? hostsStatus?.self.version ?? null
  const localTarget = targetVersionOf(localStatus)
  const localIsDev = localStatus?.state.kind === 'off' && localStatus.state.reason === 'development'

  const knownRemoteIds = new Set(Object.keys(fleet.remoteStatuses))
  const legacyRemoteVersions: {
    version: string
    updates: boolean
    updatesUnavailableReason?: HostInfo['updatesUnavailableReason']
  }[] = []
  for (const host of hostsStatus?.hosts ?? []) {
    if (knownRemoteIds.has(host.id)) continue
    const info = fleet.hostInfos[host.id]
    if (!info) continue
    legacyRemoteVersions.push({
      version: info.version || host.version,
      updates: info.updates,
      updatesUnavailableReason: info.updatesUnavailableReason,
    })
  }

  return computeFleetLatestByChannel({
    localChannel,
    localCurrent,
    localTarget,
    localIsActiveBeta: isLocalActiveBetaVersion(localCurrent),
    localIsDev,
    remoteStatuses: Object.values(fleet.remoteStatuses),
    legacyRemoteVersions,
  })
}

function confirmedIdleVersionOf(hostId: string, status: UpdateStatus | null): string | null {
  if (!status || status.state.kind !== 'idle') return null
  const recorded = useFleetUpdatesStore.getState().checkedIdleTargets[hostId]
  if (!recorded) return null
  if (recorded.current !== status.current || recorded.channel !== updateChannelOf(status)) {
    return null
  }
  return recorded.latestVersion
}

function recordCheckedIdleResult(hostId: string, status: UpdateStatus): void {
  const channel = updateChannelOf(status)
  if (status.state.kind === 'idle') {
    const latest = fleetLatestForChannel(latestKnownFleetVersionByChannel(), channel)
    if (latest && compareFleetVersions(latest, status.current) > 0) {
      useFleetUpdatesStore.setState((s) => ({
        checkedIdleTargets: {
          ...s.checkedIdleTargets,
          [hostId]: { current: status.current, channel, latestVersion: latest },
        },
      }))
      return
    }
  }
  if (hostId in useFleetUpdatesStore.getState().checkedIdleTargets) {
    useFleetUpdatesStore.setState((s) => {
      if (!(hostId in s.checkedIdleTargets)) return s
      const next = { ...s.checkedIdleTargets }
      delete next[hostId]
      return { checkedIdleTargets: next }
    })
  }
}

/**
 * Whether a host that skipped the version it found is to be asked for a newer one. Nothing else
 * checks a host again by itself once it has found a version.
 */
function skippedCheckDue(hostId: string, status: UpdateStatus, now: number): boolean {
  if (skippedVersionOnOffer(status) === null) return false
  if (status.phase && status.phase !== 'available' && status.phase !== 'ready') return false
  const last = autoCheckAttempts.get(hostId)
  return last === undefined || now - last >= FLEET_REMOTE_CHECK_STALE_MS
}

/** This computer's running version, and the channel that version belongs to. */
function selfBuild(): { selfVersion: string | null; selfChannel: UpdateChannel } {
  const localStatus = useUpdatesStore.getState().status
  const selfVersion = localStatus?.current ?? useHostsStore.getState().status?.self.version ?? null
  return {
    selfVersion,
    selfChannel: isLocalActiveBetaVersion(selfVersion) ? 'beta' : localUpdateChannel(localStatus),
  }
}

/**
 * Whether a host may be checked without being asked. A host on Stable gets this once a day, as
 * this computer does, and again only when this computer already has a newer Stable version.
 */
function canAutoCheckRemoteHost(hostId: string, status: UpdateStatus, now: number): boolean {
  const last = autoCheckAttempts.get(hostId)
  if (last !== undefined && now - last < AUTO_CHECK_COOLDOWN_MS) return false
  if (updateChannelOf(status) === 'beta') return true
  // A check that found only the skipped version reminded of nothing, so it was not the day's one.
  if (status.skipped) return true
  if (!stableHostsCheckedOn(localDay(now)).includes(hostId)) return true
  return canOfferSelfVersionToHost({
    hostVersion: status.current,
    remoteStatus: status,
    ...selfBuild(),
  })
}

function recordAutoCheck(hostId: string, status: UpdateStatus, now: number): void {
  autoCheckAttempts.set(hostId, now)
  if (updateChannelOf(status) === 'beta') return
  const day = localDay(now)
  const hosts = new Set(stableHostsCheckedOn(day)).add(hostId)
  writeJson(STABLE_CHECK_DAYS_KEY, { day, hosts: [...hosts] })
}

function applyRemoteHostInfo(hostId: string, info: HostInfo): void {
  const prev = useFleetUpdatesStore.getState()
  const prevInfo = prev.hostInfos[hostId] ?? null
  const prevStatus = prev.remoteStatuses[hostId] ?? null
  const prevCompleted = prev.completed[hostId] ?? null
  const versionAdvanced = Boolean(
    (prevInfo?.version && compareFleetVersions(info.version, prevInfo.version) > 0) ||
    (prevStatus?.current && compareFleetVersions(info.version, prevStatus.current) > 0),
  )
  const sshUpdate = useHostsStore.getState().sshUpdates[hostId]
  if (
    sshUpdate?.state === 'failed' &&
    (versionAdvanced || compareFleetVersions(info.version, sshUpdate.version) >= 0)
  ) {
    dismissSshUpdate(hostId)
  }
  const wslUpdate = useHostsStore.getState().wslUpdates[hostId]
  if (wslUpdate?.state === 'failed' && compareFleetVersions(info.version, wslUpdate.version) >= 0) {
    dismissWslUpdate(hostId)
  }
  const attempt = sshAutoAttempts[hostId]
  if (attempt && compareFleetVersions(info.version, attempt.targetVersion) >= 0) {
    clearSshAutoAttempt(hostId)
  }
  if (versionAdvanced) {
    stalledRestartSignatures.delete(hostId)
    autoRestartedVersions.delete(hostId)
  }
  const dropRemoteStatus = Boolean(
    prevStatus && (!info.updates || isStaleRemoteUpdateStatus(prevStatus, info.version)),
  )
  const dropCompleted = Boolean(
    prevCompleted && compareFleetVersions(info.version, prevCompleted.toVersion) > 0,
  )
  useFleetUpdatesStore.setState((s) => {
    const nextHostInfos = { ...s.hostInfos, [hostId]: info }
    let nextRemoteStatuses = s.remoteStatuses
    let nextCheckedIdle = s.checkedIdleTargets
    let nextErrors = s.localErrors
    let nextSkipped = s.batchSkipped
    let nextCompleted = s.completed

    if (dropRemoteStatus && hostId in s.remoteStatuses) {
      nextRemoteStatuses = { ...s.remoteStatuses }
      delete nextRemoteStatuses[hostId]
    }
    if ((!info.updates || versionAdvanced) && hostId in s.checkedIdleTargets) {
      nextCheckedIdle = { ...s.checkedIdleTargets }
      delete nextCheckedIdle[hostId]
    }
    if (versionAdvanced && hostId in s.localErrors) {
      nextErrors = { ...s.localErrors }
      delete nextErrors[hostId]
    }
    if (versionAdvanced && hostId in s.batchSkipped) {
      nextSkipped = { ...s.batchSkipped }
      delete nextSkipped[hostId]
    }
    if (dropCompleted && hostId in s.completed) {
      nextCompleted = { ...s.completed }
      delete nextCompleted[hostId]
    }
    return {
      hostInfos: nextHostInfos,
      ...(nextRemoteStatuses !== s.remoteStatuses ? { remoteStatuses: nextRemoteStatuses } : {}),
      ...(nextCheckedIdle !== s.checkedIdleTargets ? { checkedIdleTargets: nextCheckedIdle } : {}),
      ...(nextErrors !== s.localErrors ? { localErrors: nextErrors } : {}),
      ...(nextSkipped !== s.batchSkipped ? { batchSkipped: nextSkipped } : {}),
      ...(nextCompleted !== s.completed ? { completed: nextCompleted } : {}),
    }
  })
}

/**
 * Reads `host.info` and `updates.status` for one online remote host, triggers an initial/stale
 * `updates.check` when the remote updater is idle without a fresh check, and reconciles restarts.
 */
export async function syncRemoteHostUpdates(
  hostId: string,
  options?: {
    settleSameVersionRestart?: boolean
    forceCheck?: boolean
    resyncIfInFlight?: boolean
  },
): Promise<void> {
  if (isWeb) return
  const existing = syncingHostInfo.get(hostId)
  if (existing) {
    if (options?.resyncIfInFlight) {
      const prev = pendingHostResyncs.get(hostId)
      pendingHostResyncs.set(hostId, {
        settleSameVersionRestart:
          Boolean(prev?.settleSameVersionRestart) || Boolean(options.settleSameVersionRestart),
        forceCheck: Boolean(prev?.forceCheck) || Boolean(options.forceCheck),
      })
    }
    await existing
    const followUp = pendingHostResyncs.get(hostId)
    if (followUp && !syncingHostInfo.has(hostId)) {
      pendingHostResyncs.delete(hostId)
      return syncRemoteHostUpdates(hostId, followUp)
    }
    if (options?.settleSameVersionRestart) {
      reconcileRestartSessions(Date.now(), { settleSameVersionHostId: hostId })
    }
    return
  }
  let syncedOnline = false
  const run = (async (): Promise<void> => {
    try {
      const info = await adminCall(hostId, 'host.info')
      syncedOnline = true
      applyRemoteHostInfo(hostId, info)
      const restart = useFleetUpdatesStore.getState().restartSessions[hostId]
      if (restart && compareFleetVersions(info.version, restart.fromVersion) > 0) {
        recordCompleted(hostId, restart.fromVersion, info.version)
        autoRestartedVersions.delete(hostId)
      }
      if (info.updates) {
        const status = await adminCall(hostId, 'updates.status')
        applyRemoteUpdateStatus(hostId, status)
        const now = Date.now()
        const latestByChannel = latestKnownFleetVersionByChannel()
        if (
          skippedCheckDue(hostId, status, now) ||
          (needsRemoteUpdateCheck(status, now, {
            fleetLatestByChannel: latestByChannel,
            confirmedIdleVersion: confirmedIdleVersionOf(hostId, status),
          }) &&
            (options?.forceCheck || canAutoCheckRemoteHost(hostId, status, now)))
        ) {
          recordAutoCheck(hostId, status, now)
          try {
            const checked = await adminCall(hostId, 'updates.check')
            applyRemoteUpdateStatus(hostId, checked)
            recordCheckedIdleResult(hostId, checked)
          } catch {
            // Keep the already-read status; manual checks or a later reconnect can retry.
          }
        }
      }
      void evaluateAutoUpdateSshHosts(hostId)
    } catch {
      // Host may have disconnected mid-read; connection events will retry when it returns.
    }
  })().finally(() => {
    if (syncingHostInfo.get(hostId) === run) syncingHostInfo.delete(hostId)
    reconcileRestartSessions(
      Date.now(),
      syncedOnline
        ? {
            confirmedOnlineHostId: hostId,
            ...(options?.settleSameVersionRestart ? { settleSameVersionHostId: hostId } : {}),
          }
        : undefined,
    )
    const queued = pendingHostResyncs.get(hostId)
    if (queued && !syncingHostInfo.has(hostId)) {
      pendingHostResyncs.delete(hostId)
      void syncRemoteHostUpdates(hostId, queued)
    }
  })
  syncingHostInfo.set(hostId, run)
  return run
}

/** Explicitly checks Kettu updates on a single online paired remote host. */
export async function checkFleetNode(hostId: string): Promise<void> {
  if (isWeb) return
  const key = hostKey(hostId)
  setPending(key, 'checking')
  setLocalError(key, null)
  useFleetUpdatesStore.setState((s) => {
    if (!(key in s.batchSkipped)) return s
    const next = { ...s.batchSkipped }
    delete next[key]
    return { batchSkipped: next }
  })
  try {
    const info = await adminCall(hostId, 'host.info')
    applyRemoteHostInfo(hostId, info)
    if (info.updates) {
      autoCheckAttempts.set(hostId, Date.now())
      const status = await adminCall(hostId, 'updates.check')
      applyRemoteUpdateStatus(hostId, status)
      recordCheckedIdleResult(hostId, status)
    }
    reconcileRestartSessions(Date.now(), { confirmedOnlineHostId: hostId })
  } catch (error) {
    setLocalError(key, errorMessage(error))
  } finally {
    setPending(key, null)
  }
}

/** Called from bootstrap when a remote host opens or reconnects. */
export function fleetHostOpened(hostId: string): void {
  const sync = syncRemoteHostUpdates(hostId, { resyncIfInFlight: true })
  void refreshHarnessWait(hostId, disconnectedWaits, sync, resumeDeferredRemoteRestarts, () => {
    setHarnessWait(hostId)
    setLocalError(hostId, FLEET_WORK_CHECK_FAILED_ERROR)
  })
}

/** Called from bootstrap when a remote host disconnects. */
export function fleetHostClosed(hostId: string): void {
  immediateRestartHosts.delete(hostId)
  interactiveUpdateHosts.delete(hostId)
  if (useFleetUpdatesStore.getState().harnessWaits[hostId]) disconnectedWaits.set(hostId, {})
  else disconnectedWaits.delete(hostId)
  fleetHarnessHostClosed(hostId)
  const watcher = legacyIdleWatchers.get(hostId)
  if (watcher) {
    if (
      watcher.asked &&
      useFleetUpdatesStore.getState().legacySshWaiting[hostId]?.harnessInstalling
    ) {
      disconnectedWaits.set(hostId, {})
      setHarnessWait(
        hostId,
        useFleetUpdatesStore.getState().batchMembers[hostId] ? 'batch' : 'manual',
        true,
      )
    }
    clearLegacyIdleWatcher(hostId)
    if (!useFleetUpdatesStore.getState().restartSessions[hostId]) {
      clearSshAutoAttempt(hostId)
    }
  }
  const restart = useFleetUpdatesStore.getState().restartSessions[hostId]
  if (restart) {
    if (!restart.sawDisconnect) {
      recordRestartSession(hostId, { ...restart, sawDisconnect: true })
    }
  } else if (!useFleetUpdatesStore.getState().harnessWaits[hostId]?.auto) {
    setAutoSyncMember(hostId, false)
  }
}

/** Called from bootstrap for every remote host admin event. */
export function fleetHostEvent(hostId: string, event: unknown): void {
  if (!isHostAdminEvent(event as { type?: unknown })) return
  const adminEvent = event as HostAdminEvent
  if (adminEvent.type === 'updates.changed') {
    applyRemoteUpdateStatus(hostId, adminEvent.status)
  }
}

async function defaultLegacySshBusyProbe(host: HostStatus): Promise<LegacySshBusyProbeResult> {
  const knownBusy = runningSessionsByHost(useSessionsStore.getState().byId).get(host.id) ?? 0
  const work = await readRunningWork(host)
  if (!work.ok) return work
  return {
    ok: true,
    sessions: Math.max(work.sessions.length, knownBusy),
    harnessInstalling: work.harnessInstalling || isHostInstallingHarness(host.id),
    terminals: work.terminals.length,
    backgroundTerminals: work.terminals.filter((terminal) => terminal.background).length,
  }
}

function probeLegacySshBusyWork(host: HostStatus): Promise<LegacySshBusyProbeResult> {
  return (legacyBusyProbe ?? defaultLegacySshBusyProbe)(host)
}

const checkHostWork = (host: HostStatus): Promise<LegacySshBusyProbeResult> =>
  checkRunningWork(() => probeLegacySshBusyWork(host))

const hasLegacyWork = (work: Extract<LegacySshBusyProbeResult, { ok: true }>): boolean =>
  work.sessions > 0 || work.terminals > 0 || work.harnessInstalling === true

async function runSshHostUpdate(
  hostId: string,
  fromVersion: string,
  targetVersion: string,
): Promise<void> {
  clearLegacyIdleWatcher(hostId)
  if (useHostsStore.getState().sshUpdates[hostId]?.state === 'updating') return
  const key = hostKey(hostId)
  // An SSH update installs this desktop's running version; never start an uncompletable restart
  // session when the target does not advance past the remote daemon's current version.
  if (fromVersion && targetVersion && compareFleetVersions(targetVersion, fromVersion) <= 0) {
    recordRestartSession(hostId, null)
    setLocalError(key, FLEET_RESTART_INCOMPLETE_ERROR)
    return
  }
  stalledRestartSignatures.delete(hostId)
  recordRestartSession(hostId, {
    fromVersion,
    targetVersion,
    startedAt: Date.now(),
    sawDisconnect: false,
  })
  setPending(key, 'updating')
  setLocalError(key, null)
  try {
    await updateSshHost(hostId, targetVersion)
    const sshAfter = useHostsStore.getState().sshUpdates[hostId]
    if (sshAfter?.state === 'failed') {
      recordRestartSession(hostId, null)
      if (sshAfter.result.reason !== 'busy') {
        setLocalError(key, sshAfter.result.detail ?? sshAfter.result.reason)
      }
    } else {
      reconcileRestartSessions()
    }
  } finally {
    setPending(key, null)
  }
}

/** This computer's version when it may update a WSL host that cannot reach the releases itself. */
function wslTargetFromSelf(
  host: HostStatus | null,
  remoteStatus: UpdateStatus | null,
): string | null {
  if (!host?.wsl || !remoteStatus || !failedToReachReleases(remoteStatus)) return null
  const { selfVersion, selfChannel } = selfBuild()
  const offered = canOfferSelfVersionToHost({
    hostVersion: remoteStatus.current || host.version,
    remoteStatus,
    selfVersion,
    selfChannel,
  })
  return offered ? selfVersion : null
}

/**
 * Updates a local WSL host through this computer, once nothing runs on it. A batch follows its
 * strategy: this update installs and restarts in one go, so `downloadOnly` leaves the host alone.
 */
async function startWslHostUpdate(
  host: HostStatus,
  targetVersion: string,
  strategy: FleetUpdateStrategy,
): Promise<void> {
  if (strategy === 'downloadOnly') return
  if (strategy === 'now') {
    await runWslHostUpdate(host.id, host.version, targetVersion)
    return
  }
  const probe = await checkHostWork(host)
  if (useHostsStore.getState().wslUpdates[host.id]?.state === 'updating') return
  if (!probe.ok) {
    setLocalError(hostKey(host.id), FLEET_WORK_CHECK_FAILED_ERROR)
    return
  }
  if (!hasLegacyWork(probe)) {
    await runWslHostUpdate(host.id, host.version, targetVersion)
    return
  }
  startLegacySshIdleWatch(host.id, targetVersion, probe, true)
}

async function runWslHostUpdate(
  hostId: string,
  fromVersion: string,
  targetVersion: string,
): Promise<void> {
  clearLegacyIdleWatcher(hostId)
  if (useHostsStore.getState().wslUpdates[hostId]?.state === 'updating') return
  const key = hostKey(hostId)
  setPending(key, 'updating')
  setLocalError(key, null)
  try {
    await updateWslHost(hostId, targetVersion)
    const after = useHostsStore.getState().wslUpdates[hostId]
    if (after?.state === 'failed') {
      setLocalError(
        key,
        after.result.reason === 'busy'
          ? FLEET_HOST_BUSY_ERROR
          : (after.result.detail ?? after.result.reason),
      )
    } else {
      recordCompleted(hostId, fromVersion, targetVersion)
    }
  } finally {
    setPending(key, null)
  }
}

/** Whether a host waiting for its work to finish still updates once it is idle. */
const updatesWhenIdle = (host: HostStatus): boolean =>
  Boolean(host.wsl) ||
  (Boolean(host.ssh) && useSettingsStore.getState().settings.remote.autoUpdateSshDaemons)

function startLegacySshIdleWatch(
  hostId: string,
  targetVersion: string,
  work: Extract<LegacySshBusyProbeResult, { ok: true }>,
  /** The user asked for this update, so it does not depend on automatic updates being on. */
  asked = false,
): void {
  const stillUpdates = (host: HostStatus): boolean => asked || updatesWhenIdle(host)
  const setWaiting = (busy: Extract<LegacySshBusyProbeResult, { ok: true }>): void =>
    setLegacySshWaiting(hostId, {
      targetVersion,
      sessions: busy.sessions,
      terminals: busy.terminals,
      backgroundTerminals: busy.backgroundTerminals ?? 0,
      ...(busy.harnessInstalling ? { harnessInstalling: true } : {}),
    })
  clearLegacyIdleWatcher(hostId)
  setWaiting(work)

  const watcher: LegacyIdleWatcher = {
    asked,
    timer: setInterval(() => void poll(), legacyIdlePollMs),
    streak: 0,
    failures: 0,
    checking: false,
    targetVersion,
  }
  legacyIdleWatchers.set(hostId, watcher)

  async function poll(): Promise<void> {
    if (legacyIdleWatchers.get(hostId) !== watcher || watcher.checking) return
    watcher.checking = true
    try {
      const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId) ?? null
      const fleet = useFleetUpdatesStore.getState()
      const { sshUpdates, wslUpdates } = useHostsStore.getState()
      if (
        !host ||
        !stillUpdates(host) ||
        host.connection.state !== 'online' ||
        sshUpdates[hostId]?.state === 'updating' ||
        wslUpdates[hostId]?.state === 'updating' ||
        Boolean(fleet.restartSessions[hostId])
      ) {
        clearLegacyIdleWatcher(hostId)
        return
      }

      const probe = await probeLegacySshBusyWork(host)
      if (legacyIdleWatchers.get(hostId) !== watcher) return
      if (!stillUpdates(host)) {
        clearLegacyIdleWatcher(hostId)
        return
      }
      if (!probe.ok) {
        watcher.streak = 0
        watcher.failures++
        if (watcher.failures >= WORK_CHECK_ATTEMPTS) {
          clearLegacyIdleWatcher(hostId)
          setLocalError(hostKey(hostId), FLEET_WORK_CHECK_FAILED_ERROR)
        }
        return
      }
      watcher.failures = 0
      setWaiting(probe)
      if (!hasLegacyWork(probe)) {
        watcher.streak++
        if (watcher.streak >= LEGACY_IDLE_CONFIRM_STREAK) {
          clearLegacyIdleWatcher(hostId)
          const latestHost =
            useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId) ?? null
          if (latestHost && stillUpdates(latestHost) && latestHost.connection.state === 'online') {
            const run = latestHost.wsl ? runWslHostUpdate : runSshHostUpdate
            await run(hostId, latestHost.version, targetVersion)
          }
        }
        return
      }
      watcher.streak = 0
    } finally {
      watcher.checking = false
    }
  }
}

async function launchRemoteAdminSshAutoUpdate(hostId: string): Promise<void> {
  setAutoSyncMember(hostId, true)
  const key = hostKey(hostId)
  setLocalError(key, null)
  const remoteStatus = useFleetUpdatesStore.getState().remoteStatuses[hostId] ?? null
  if (remoteStatus?.state.kind === 'ready') {
    await triggerRemoteRestart(hostId, remoteStatus)
    return
  }
  setPending(key, 'downloading')
  try {
    const next = await adminCall(hostId, 'updates.download')
    if (next) applyRemoteUpdateStatus(hostId, next)
  } catch (error) {
    setAutoSyncMember(hostId, false)
    setLocalError(key, errorMessage(error))
  } finally {
    setPending(key, null)
  }
}

async function launchLegacySshAutoUpdate(
  host: HostStatus,
  fromVersion: string,
  targetVersion: string,
): Promise<void> {
  const probe = await checkHostWork(host)
  if (!useSettingsStore.getState().settings.remote.autoUpdateSshDaemons) return
  const currentHost = useHostsStore.getState().status?.hosts?.find((h) => h.id === host.id) ?? null
  if (!currentHost?.ssh || currentHost.connection.state !== 'online') {
    clearSshAutoAttempt(host.id)
    return
  }
  if (sshUpdateUnderWay(host.id)) return
  if (!probe.ok) {
    setLocalError(hostKey(host.id), FLEET_WORK_CHECK_FAILED_ERROR)
    return
  }
  // Nobody asked for this update, so background work, which may never end, holds it back.
  if ((probe.backgroundTerminals ?? 0) > 0) return
  if (hasLegacyWork(probe)) {
    startLegacySshIdleWatch(host.id, targetVersion, probe)
    return
  }
  await runSshHostUpdate(host.id, fromVersion, targetVersion)
}

const sshUpdateUnderWay = (hostId: string): boolean =>
  useHostsStore.getState().sshUpdates[hostId]?.state === 'updating' ||
  Boolean(useFleetUpdatesStore.getState().restartSessions[hostId])

/** Tries an SSH update again whose check of running work failed, starting with that check. */
async function retrySshHostUpdate(
  host: HostStatus,
  fromVersion: string,
  targetVersion: string,
): Promise<void> {
  const key = hostKey(host.id)
  setPending(key, 'updating')
  try {
    const probe = await checkHostWork(host)
    if (sshUpdateUnderWay(host.id)) return
    if (!probe.ok) {
      setLocalError(key, FLEET_WORK_CHECK_FAILED_ERROR)
      return
    }
    if (hasLegacyWork(probe)) {
      startLegacySshIdleWatch(host.id, targetVersion, probe, true)
      return
    }
    await runSshHostUpdate(host.id, fromVersion, targetVersion)
  } finally {
    setPending(key, null)
  }
}

/**
 * Evaluates connected SSH hosts (or one specific host) and triggers safe automatic daemon updates
 * whenever `remote.autoUpdateSshDaemons` is enabled and the remote daemon trails Kettu Desktop.
 */
export async function evaluateAutoUpdateSshHosts(onlyHostId?: string): Promise<void> {
  if (isWeb) return
  const enabled = useSettingsStore.getState()?.settings?.remote?.autoUpdateSshDaemons === true
  if (!enabled) return

  const hostsStatus = useHostsStore.getState().status
  if (!hostsStatus?.hosts) return
  const localStatus = useUpdatesStore.getState().status
  const desktopVersion = localStatus?.current ?? hostsStatus.self.version ?? null
  const desktopIsDev =
    localStatus?.state.kind === 'off' && localStatus.state.reason === 'development'
  const desktopChannel = localUpdateChannel(localStatus)
  const desktopIsBetaBuild = isLocalActiveBetaVersion(desktopVersion)

  const candidates = onlyHostId
    ? hostsStatus.hosts.filter((h) => h.id === onlyHostId)
    : hostsStatus.hosts

  const tasks: Promise<void>[] = []
  for (const host of candidates) {
    if (sshAutoLaunching.has(host.id)) continue
    const fleet = useFleetUpdatesStore.getState()
    const sshUpdate = useHostsStore.getState().sshUpdates[host.id] ?? null
    const decision = evaluateSshAutoUpdate({
      enabled,
      desktopVersion,
      desktopIsDev,
      desktopChannel,
      desktopIsBetaBuild,
      host: {
        id: host.id,
        hasSsh: Boolean(host.ssh),
        connectionState: host.connection.state,
        version: host.version,
      },
      hostInfo: fleet.hostInfos[host.id] ?? null,
      remoteStatus: fleet.remoteStatuses[host.id] ?? null,
      sshUpdateState: sshUpdate?.state ?? null,
      hasRestartSession: Boolean(fleet.restartSessions[host.id]),
      hasPendingAction: Boolean(fleet.pendingActions[host.id]),
      hasLegacyIdleWait:
        legacyIdleWatchers.has(host.id) || Boolean(fleet.legacySshWaiting[host.id]),
      attemptedVersion: sshAutoAttempts[host.id]?.targetVersion ?? null,
    })

    if (decision.action === 'wait_for_info') {
      if (!syncingHostInfo.has(host.id)) {
        void syncRemoteHostUpdates(host.id)
      }
      continue
    }
    if (decision.action !== 'trigger' || disconnectedWaits.has(host.id)) continue
    if (isHostInstallingHarness(host.id)) {
      setHarnessWait(host.id, 'auto', true)
      continue
    }

    if (fleet.harnessWaits[host.id]) continue

    // Record attempt immediately before launching so concurrent evaluations or failures never loop.
    recordSshAutoAttempt(host.id, decision.targetVersion)
    sshAutoLaunching.add(host.id)
    const run = (
      decision.channel === 'remote-admin'
        ? launchRemoteAdminSshAutoUpdate(host.id)
        : launchLegacySshAutoUpdate(host, decision.fromVersion, decision.targetVersion)
    ).finally(() => {
      sshAutoLaunching.delete(host.id)
    })
    tasks.push(run)
  }

  if (tasks.length > 0) await Promise.allSettled(tasks)
}

/** Initializes subscriptions for fleet-wide update awareness (desktop only). */
export function initFleetUpdates(): () => void {
  if (isWeb) return () => {}
  if (fleetCleanup) return fleetCleanup

  const syncAllOnline = (): void => {
    reconcileRestartSessions()
    const hosts = useHostsStore.getState().status?.hosts ?? []
    const now = Date.now()
    const latestByChannel = latestKnownFleetVersionByChannel()
    for (const host of hosts) {
      if (host.connection.state !== 'online') continue
      const store = useFleetUpdatesStore.getState()
      const info = store.hostInfos[host.id]
      const remoteStatus = store.remoteStatuses[host.id] ?? null
      const sshUpdate = useHostsStore.getState().sshUpdates[host.id]
      if (
        sshUpdate?.state === 'failed' &&
        host.version &&
        compareFleetVersions(host.version, sshUpdate.version) >= 0
      ) {
        dismissSshUpdate(host.id)
      }
      const versionChanged =
        Boolean(host.version) &&
        ((info !== undefined && info.version !== host.version) ||
          (remoteStatus !== null && remoteStatus.current !== host.version))
      const needsCheck =
        Boolean(info?.updates) &&
        (!remoteStatus ||
          skippedCheckDue(host.id, remoteStatus, now) ||
          (needsRemoteUpdateCheck(remoteStatus, now, {
            fleetLatestByChannel: latestByChannel,
            confirmedIdleVersion: confirmedIdleVersionOf(host.id, remoteStatus),
          }) &&
            canAutoCheckRemoteHost(host.id, remoteStatus, now)))
      if (!info || versionChanged || needsCheck) {
        void syncRemoteHostUpdates(host.id, versionChanged ? { resyncIfInFlight: true } : undefined)
      }
    }
    void evaluateAutoUpdateSshHosts()
  }

  syncAllOnline()

  const unsubHosts = useHostsStore.subscribe((state, previous) => {
    if (state.status !== previous.status) {
      syncAllOnline()
    } else if (state.sshUpdates !== previous.sshUpdates) {
      reconcileRestartSessions()
    }
  })

  const unsubSettings = useSettingsStore.subscribe((state, previous) => {
    const prevOn = previous?.settings?.remote?.autoUpdateSshDaemons === true
    const nextOn = state?.settings?.remote?.autoUpdateSshDaemons === true
    if (!nextOn && prevOn) {
      stopAllSshAutoSync()
      return
    }
    if (nextOn && !prevOn) {
      // Explicit user re-enable clears prior deduplication; initial settings load preserves it.
      if (previous.loaded) clearAllSshAutoAttempts()
      syncAllOnline()
      return
    }
    if (!previous.loaded && state.loaded && nextOn) {
      syncAllOnline()
    }
  })

  const unsubUpdates = useUpdatesStore.subscribe((state, previous) => {
    const localChanged =
      state.status?.current !== previous.status?.current ||
      state.status?.channel !== previous.status?.channel ||
      targetVersionOf(state.status) !== targetVersionOf(previous.status) ||
      state.beta?.status?.isActiveBeta !== previous.beta?.status?.isActiveBeta
    if (localChanged) {
      syncAllOnline()
    }
    if (
      state.fleetHarnessInstalling !== previous.fleetHarnessInstalling ||
      state.fleetHarnessQueued !== previous.fleetHarnessQueued
    ) {
      resumeDeferredRemoteRestarts()
    }
  })

  const unsubAgents = useAgentsStore.subscribe((state, previous) => {
    if (state.hosts !== previous.hosts) {
      resumeDeferredRemoteRestarts()
    }
  })

  fleetCleanup = () => {
    clearRestartExpiryTimer()
    unsubHosts()
    unsubSettings()
    unsubUpdates()
    unsubAgents()
    fleetCleanup = null
  }
  return fleetCleanup
}

export interface FleetDismissSnapshot {
  prevKey: string | null
  prevIds: string[]
  prevDot: boolean
}

export function dismissFleetBanner(key: string | null, markDot = false): void {
  if (key === null) {
    resetFleetCompleted()
  }
  persistDismissedBanner(key)
  useFleetUpdatesStore.setState({ dismissedVersion: key })
  if (markDot) setSettingsDot(true)
}

/**
 * Persists stable dismissed task/offer IDs so background polling, host reconnects, or volatile
 * requestId changes never bounce the sidebar card back. Returns a snapshot for instant Undo.
 */
export function dismissFleetTasks(
  ids: readonly string[],
  options: { dismissKey?: string | null; markDot?: boolean } = {},
): FleetDismissSnapshot {
  const prevState = useFleetUpdatesStore.getState()
  const prevDot = useUpdatesStore.getState().settingsDot
  const snapshot: FleetDismissSnapshot = {
    prevKey: prevState.dismissedVersion,
    prevIds: prevState.dismissedTaskIds,
    prevDot,
  }
  const merged = [...new Set([...prevState.dismissedTaskIds, ...ids])].slice(-MAX_DISMISSED_IDS)
  const nextKey = options.dismissKey ?? (merged.length > 0 ? merged.join('|') : null)
  persistDismissedTaskIds(merged)
  persistDismissedBanner(nextKey)
  useFleetUpdatesStore.setState({ dismissedTaskIds: merged, dismissedVersion: nextKey })
  if (options.markDot) setSettingsDot(true)
  return snapshot
}

/** Reverts a sidebar dismissal captured by `dismissFleetTasks` (used by the Undo toast). */
export function restoreFleetDismissed(snapshot: FleetDismissSnapshot): void {
  persistDismissedTaskIds(snapshot.prevIds)
  persistDismissedBanner(snapshot.prevKey)
  useFleetUpdatesStore.setState({
    dismissedTaskIds: snapshot.prevIds,
    dismissedVersion: snapshot.prevKey,
  })
  setSettingsDot(snapshot.prevDot)
}

/**
 * Skips a Kettu version on one computer (null: this one), or with a null version stops skipping,
 * which brings its reminder back even where the card was closed on it before.
 */
export async function skipKettuVersion(
  hostId: string | null,
  version: string | null,
): Promise<UpdateStatus> {
  const previous =
    hostId === null
      ? useUpdatesStore.getState().status
      : useFleetUpdatesStore.getState().remoteStatuses[hostId]
  const status =
    hostId === null
      ? await window.kettu.updates.skip(version)
      : await adminCall(hostId, 'updates.skip', { version })
  if (hostId === null) useUpdatesStore.setState({ status })
  else applyRemoteUpdateStatus(hostId, status)
  if (version === null && previous?.skipped) {
    const id = fleetClientDismissId(hostId, previous.skipped)
    const { dismissedTaskIds } = useFleetUpdatesStore.getState()
    if (dismissedTaskIds.includes(id)) {
      const kept = dismissedTaskIds.filter((entry) => entry !== id)
      persistDismissedTaskIds(kept)
      persistDismissedBanner(null)
      useFleetUpdatesStore.setState({ dismissedTaskIds: kept, dismissedVersion: null })
    }
  }
  return status
}

export function resetFleetCompleted(): void {
  if (Object.keys(useFleetUpdatesStore.getState().harnessWaits).length) {
    useFleetUpdatesStore.setState({ completed: {} })
    return
  }
  autoRestartedVersions.clear()
  autoConfirmedRequests.clear()
  consumedConfirmations.clear()
  immediateRestartHosts.clear()
  interactiveUpdateHosts.clear()
  stalledRestartSignatures.clear()
  endFleetHarnessBatch()
  useFleetUpdatesStore.setState({
    batchActive: false,
    batchMembers: {},
    batchSkipped: {},
    autoSyncMembers: {},
    completed: {},
    localErrors: {},
    pendingConfirmHarnesses: {},
    checkedIdleTargets: {},
  })
}

/** Checks for Kettu client and harness updates across this computer and every online remote host. */
export async function checkAllFleetUpdates(): Promise<void> {
  if (isWeb) return
  if (useFleetUpdatesStore.getState().checkingAll) return
  persistDismissedBanner(null)
  persistDismissedTaskIds([])
  useFleetUpdatesStore.setState({
    checkingAll: true,
    dismissedVersion: null,
    dismissedTaskIds: [],
    checkedIdleTargets: {},
  })
  try {
    const hosts = useHostsStore.getState().status?.hosts ?? []
    const online = hosts.filter((h) => h.connection.state === 'online')

    const checkedIdleStatuses: Array<{ hostId: string; status: UpdateStatus }> = []
    const tasks: Promise<unknown>[] = [
      checkForUpdates().catch((error: unknown) => {
        setLocalError(SELF_KEY, errorMessage(error))
      }),
      ...(agentChecksOff(useAgentsStore.getState().byId)
        ? []
        : [
            useAgentsStore
              .getState()
              .checkUpdates()
              .catch(() => {}),
          ]),
      ...(useBrowserExtensionUpdatesStore.getState().status?.hasOfflineExtension
        ? [checkBrowserExtensionUpdates().catch(() => {})]
        : []),
      ...online.map(async (host) => {
        const harnessCheck = agentChecksOff(useAgentsStore.getState().hosts[host.id]?.byId)
          ? null
          : checkHostAgentUpdates(host.id)
              .then((statuses) => {
                syncHostScopeAgents(host.id, statuses)
              })
              .catch(() => {
                // Gracefully degrade when a host has no checkable harnesses, lacks npm, or disconnects.
              })
        const clientCheck = (async () => {
          try {
            const info = await adminCall(host.id, 'host.info')
            applyRemoteHostInfo(host.id, info)
            if (info.updates) {
              autoCheckAttempts.set(host.id, Date.now())
              const status = await adminCall(host.id, 'updates.check')
              applyRemoteUpdateStatus(host.id, status)
              if (status.state.kind === 'idle') {
                checkedIdleStatuses.push({ hostId: host.id, status })
              }
              recordCheckedIdleResult(host.id, status)
            }
            reconcileRestartSessions(Date.now(), { confirmedOnlineHostId: host.id })
          } catch (error) {
            setLocalError(host.id, errorMessage(error))
          }
        })()
        await Promise.allSettled([clientCheck, harnessCheck])
      }),
    ]
    await Promise.allSettled(tasks)
    // Re-record confirmed-idle targets after all parallel checks (including local) have settled.
    for (const entry of checkedIdleStatuses) {
      const latestStatus = useFleetUpdatesStore.getState().remoteStatuses[entry.hostId]
      if (latestStatus && latestStatus.state.kind === 'idle') {
        recordCheckedIdleResult(entry.hostId, latestStatus)
      }
    }
  } finally {
    useFleetUpdatesStore.setState({ checkingAll: false, lastCheckedAt: Date.now() })
  }
}

async function triggerRemoteRestart(
  hostId: string,
  knownStatus?: UpdateStatus | null,
): Promise<void> {
  const key = hostKey(hostId)
  setPending(key, 'restarting')
  setLocalError(key, null)
  try {
    const currentStatus =
      knownStatus ?? useFleetUpdatesStore.getState().remoteStatuses[hostId] ?? null
    const info = useFleetUpdatesStore.getState().hostInfos[hostId] ?? null
    const fromVersion = currentStatus?.current ?? info?.version ?? ''
    const targetVersion = targetVersionOf(currentStatus)
    // Legacy hosts without `remoteUpdateFlow` may disconnect immediately without returning a phase.
    if (info && !info.remoteUpdateFlow && fromVersion) {
      recordRestartSession(hostId, {
        fromVersion,
        targetVersion,
        startedAt: Date.now(),
        sawDisconnect: false,
      })
    }
    const next = await adminCall(hostId, 'updates.restart')
    if (next) {
      const current = useFleetUpdatesStore.getState().remoteStatuses[hostId]
      const staleAccepted =
        next.phase === 'accepted' &&
        Boolean(next.requestId) &&
        current?.requestId === next.requestId &&
        (current.phase === 'awaiting_confirmation' || isPostConfirmationPhase(current.phase))
      if (!staleAccepted) applyRemoteUpdateStatus(hostId, next)
    }
  } catch (error) {
    immediateRestartHosts.delete(hostId)
    // If the host disconnected because it already began restarting, keep tracking cleanly.
    const restart = useFleetUpdatesStore.getState().restartSessions[hostId]
    if (!restart) setLocalError(key, errorMessage(error))
  } finally {
    setPending(key, null)
  }
}

/** Triggers an update on a single node (local desktop, remote admin host, or SSH daemon). */
export async function updateFleetNode(
  hostId: string | null,
  options: { joinBatch?: boolean } = {},
): Promise<void> {
  const key = hostKey(hostId)
  const store = useFleetUpdatesStore.getState()
  useFleetUpdatesStore.setState((state) =>
    fleetUpdateMembership(state, key, options.joinBatch === true),
  )
  if (hostId !== null && options.joinBatch && store.strategy === 'downloadOnly') {
    if (
      store.hostInfos[hostId]?.remoteSwitch !== true ||
      store.remoteStatuses[hostId]?.state.kind === 'ready'
    )
      return
  }
  if (
    hostId !== null &&
    (store.harnessWaits[hostId] || isHostInstallingHarness(hostId)) &&
    !(options.joinBatch && store.strategy === 'now')
  ) {
    setLocalError(key, null)
    setHarnessWait(hostId, options.joinBatch ? 'batch' : 'manual', true)
    return
  }
  if (hostId !== null) setHarnessWait(hostId)
  await runFleetNode(hostId, options)
}

async function runFleetNode(
  hostId: string | null,
  options: { joinBatch?: boolean; force?: boolean; resumed?: boolean },
): Promise<void> {
  const key = hostKey(hostId)
  const store = useFleetUpdatesStore.getState()
  const strategy = options.force ? 'now' : options.joinBatch ? store.strategy : 'whenIdle'
  setLocalError(key, null)
  if (hostId !== null) {
    if (strategy === 'now') immediateRestartHosts.add(hostId)
    else immediateRestartHosts.delete(hostId)
    stalledRestartSignatures.delete(hostId)
    autoRestartedVersions.delete(hostId)
    if (store.restartSessions[hostId]) {
      recordRestartSession(hostId, null)
    }
  }

  // 1. Local desktop app: download only during a batch (restarting is always deferred to last).
  if (hostId === null) {
    const localStatus = useUpdatesStore.getState().status
    if (!localStatus) return
    if (localStatus.state.kind === 'ready') {
      if (!options.joinBatch) openUpdateDialog(true)
      return
    }
    if (localStatus.state.kind === 'available' || localStatus.state.kind === 'error') {
      setPending(SELF_KEY, 'downloading')
      try {
        await window.kettu.updates.download()
      } catch (error) {
        setLocalError(SELF_KEY, errorMessage(error))
      } finally {
        setPending(SELF_KEY, null)
      }
    }
    return
  }

  // 2. Remote host: SSH fallback when a legacy daemon does not expose remote `updates` RPC.
  const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId) ?? null
  const info = store.hostInfos[hostId] ?? null
  if (info?.updates === false) {
    if (!host?.ssh || info.updatesUnavailableReason) {
      if (!options.joinBatch) notifyRemoteUnavailable(hostId, 'unsupported')
      return
    }
    const localStatus = useUpdatesStore.getState().status
    const selfChannel = localUpdateChannel(localStatus)
    const target = localStatus?.current ?? useHostsStore.getState().status?.self.version ?? ''
    const selfBuildChannel: UpdateChannel =
      selfChannel === 'beta' ||
      isLocalActiveBetaVersion(target) ||
      Boolean(target && isPrereleaseVersion(target))
        ? 'beta'
        : 'stable'
    const fromVersion = info.version || host.version
    if (
      !canOfferSelfVersionToHost({
        hostVersion: fromVersion,
        remoteStatus: null,
        selfVersion: target,
        selfChannel: selfBuildChannel,
      })
    ) {
      if (selfBuildChannel === 'beta') {
        setLocalError(key, FLEET_CHANNEL_MISMATCH_ERROR)
      } else if (!options.joinBatch) {
        notifyRemoteNoUpdate(hostId, null)
      }
      return
    }
    if (strategy === 'downloadOnly') return
    if (
      strategy !== 'now' &&
      (options.resumed || store.localErrors[hostId] === FLEET_WORK_CHECK_FAILED_ERROR)
    ) {
      await retrySshHostUpdate(host, fromVersion, target)
    } else {
      await runSshHostUpdate(hostId, fromVersion, target)
    }
    return
  }

  // 3. Remote Desktop or service-managed Daemon supporting `updates.*` RPC.
  let remoteStatus = useFleetUpdatesStore.getState().remoteStatuses[hostId] ?? null
  if (remoteStatus?.state.kind === 'ready') {
    if (strategy === 'downloadOnly') return
    if (
      remoteStatus.confirmation ||
      remoteStatus.restartWhenIdle ||
      remoteStatus.hostConfirmation ||
      remoteStatus.phase === 'restarting'
    )
      return
    autoRestartedVersions.set(hostId, remoteStatus.state.version)
    await triggerRemoteRestart(hostId, remoteStatus)
    return
  }
  if (
    remoteStatus &&
    (remoteStatus.mode === 'link' ||
      (remoteStatus.state.kind === 'available' && remoteStatus.state.mode === 'link'))
  ) {
    if (!options.joinBatch) notifyRemoteUnavailable(hostId, 'manual_link')
    return
  }

  setPending(key, 'downloading')
  try {
    // Its own download already failed, so checking again would only repeat that.
    const wslRetryTarget =
      remoteStatus?.outcome?.code === 'download_failed'
        ? wslTargetFromSelf(host, remoteStatus)
        : null
    if (host && wslRetryTarget) {
      await startWslHostUpdate(host, wslRetryTarget, strategy)
      return
    }
    // Refresh metadata before downloading when the remote host is unchecked, idle, or recovering
    // from a prior error so both desktop apps and daemons evaluate their own release channel.
    if (
      !remoteStatus ||
      remoteStatus.state.kind === 'idle' ||
      remoteStatus.state.kind === 'error'
    ) {
      autoCheckAttempts.set(hostId, Date.now())
      const checked = await adminCall(hostId, 'updates.check')
      applyRemoteUpdateStatus(hostId, checked)
      recordCheckedIdleResult(hostId, checked)
      remoteStatus = checked
      if (checked.state.kind === 'ready') {
        if (options.joinBatch && !useFleetUpdatesStore.getState().batchMembers[hostId]) return
        if (strategy === 'whenIdle' && isHostInstallingHarness(hostId)) {
          setHarnessWait(hostId, options.joinBatch ? 'batch' : 'manual', true)
          return
        }
        if (
          !checked.confirmation &&
          !checked.restartWhenIdle &&
          !checked.hostConfirmation &&
          autoRestartedVersions.get(hostId) !== checked.state.version &&
          strategy !== 'downloadOnly' &&
          !useFleetUpdatesStore.getState().harnessWaits[hostId]
        ) {
          autoRestartedVersions.set(hostId, checked.state.version)
          await triggerRemoteRestart(hostId, checked)
        }
        return
      }
      if (checked.state.kind === 'downloading' || checked.state.kind === 'moving') {
        return
      }
      if (
        checked.mode === 'link' ||
        (checked.state.kind === 'available' && checked.state.mode === 'link')
      ) {
        if (!options.joinBatch) notifyRemoteUnavailable(hostId, 'manual_link')
        return
      }
      const wslTarget = wslTargetFromSelf(host, checked)
      if (host && wslTarget) {
        await startWslHostUpdate(host, wslTarget, strategy)
        return
      }
      if (checked.state.kind !== 'available') {
        if (!options.joinBatch) {
          if (checked.state.kind === 'idle') notifyRemoteNoUpdate(hostId, checked)
          else if (checked.state.kind === 'off') notifyRemoteUnavailable(hostId, 'unsupported')
        }
        return
      }
    }
    if (!options.joinBatch) interactiveUpdateHosts.add(hostId)
    const next = await adminCall(hostId, 'updates.download')
    if (next) applyRemoteUpdateStatus(hostId, next)
    const outcome = evaluateRemoteUpdateResponse(next)
    if (outcome.kind !== 'started') {
      interactiveUpdateHosts.delete(hostId)
      if (outcome.kind === 'up_to_date') {
        if (!options.joinBatch) notifyRemoteNoUpdate(hostId, next)
      } else if (outcome.kind === 'manual_link' || outcome.kind === 'unsupported') {
        if (!options.joinBatch) notifyRemoteUnavailable(hostId, outcome.kind)
      } else {
        setLocalError(key, outcome.error)
      }
    }
  } catch (error) {
    interactiveUpdateHosts.delete(hostId)
    setLocalError(key, errorMessage(error))
  } finally {
    setPending(key, null)
  }
}

const canJoinFleetBatch = (node: FleetNodeSnapshot): boolean =>
  node.canTrigger || Boolean(node.id && useFleetUpdatesStore.getState().harnessWaits[node.id])

/** Starts a coordinated update across every currently triggerable client in the fleet. */
export async function startFleetUpdateAll(): Promise<void> {
  if (isWeb) return
  const summary = computeFleetSummary(Date.now())
  const targets = summary.primaryNodes.filter(canJoinFleetBatch)
  if (targets.length === 0) return

  const fleet = useFleetUpdatesStore.getState()
  const members: Record<string, true> = fleet.batchActive ? { ...fleet.batchMembers } : {}
  for (const node of targets) members[hostKey(node.id)] = true

  persistDismissedBanner(null)
  useFleetUpdatesStore.setState({
    batchActive: true,
    batchMembers: members,
    batchSkipped: {},
    dismissedVersion: null,
  })

  // Launch remote nodes and local download in parallel; local restart stays held until remote settles.
  await Promise.allSettled(targets.map((node) => updateFleetNode(node.id, { joinBatch: true })))
}

/**
 * Starts a coordinated fleet update covering every triggerable Kettu client AND every triggerable
 * harness across this computer and all online remote hosts. Auto-managed items start immediately;
 * self-managed CLIs that require command confirmation queue as per-host confirmation tasks unless
 * they are the only updates available.
 */
export async function startFleetUpdateAllWithHarnesses(): Promise<void> {
  if (isWeb) return
  const clientSummary = computeFleetSummary(Date.now())
  const harnessSummary = computeFleetHarnessSummary()
  const clientTargets = clientSummary.primaryNodes.filter(canJoinFleetBatch)
  const autoHarnesses = harnessSummary.triggerableItems.filter((item) => !item.requiresConfirm)
  const confirmHarnesses = harnessSummary.triggerableItems.filter((item) => item.requiresConfirm)
  if (clientTargets.length === 0 && autoHarnesses.length === 0 && confirmHarnesses.length === 0) {
    return
  }

  if (clientTargets.length === 0 && autoHarnesses.length === 0) {
    const confirmTargets = confirmHarnesses.map(({ hostId, agentId }) => ({ hostId, agentId }))
    const confirmed = await confirmCommands(programCommandsForTargets(confirmTargets))
    if (!confirmed) return
    persistDismissedBanner(null)
    useFleetUpdatesStore.setState({ dismissedVersion: null, pendingConfirmHarnesses: {} })
    updateFleetHarnesses(confirmTargets)
    return
  }

  const pendingConfirmHarnesses: Record<string, true> = {}
  for (const item of confirmHarnesses) pendingConfirmHarnesses[item.key] = true

  persistDismissedBanner(null)
  useFleetUpdatesStore.setState((s) => ({
    dismissedVersion: null,
    pendingConfirmHarnesses,
    batchActive: s.batchActive || confirmHarnesses.length > 0,
  }))

  if (autoHarnesses.length > 0) {
    updateFleetHarnesses(autoHarnesses.map(({ hostId, agentId }) => ({ hostId, agentId })))
  }
  if (clientTargets.length > 0) {
    await startFleetUpdateAll()
  }
}

/** Starts updates for all currently triggerable harnesses across this computer and online hosts. */
export async function startFleetUpdateAllHarnesses(): Promise<void> {
  if (isWeb) return
  const harnessSummary = computeFleetHarnessSummary()
  const autoHarnesses = harnessSummary.triggerableItems.filter((item) => !item.requiresConfirm)
  const confirmHarnesses = harnessSummary.triggerableItems.filter((item) => item.requiresConfirm)
  if (autoHarnesses.length === 0 && confirmHarnesses.length === 0) return

  if (autoHarnesses.length === 0) {
    const confirmTargets = confirmHarnesses.map(({ hostId, agentId }) => ({ hostId, agentId }))
    const confirmed = await confirmCommands(programCommandsForTargets(confirmTargets))
    if (!confirmed) return
    persistDismissedBanner(null)
    useFleetUpdatesStore.setState({ dismissedVersion: null, pendingConfirmHarnesses: {} })
    updateFleetHarnesses(confirmTargets)
    return
  }

  const pendingConfirmHarnesses: Record<string, true> = {
    ...useFleetUpdatesStore.getState().pendingConfirmHarnesses,
  }
  for (const item of confirmHarnesses) pendingConfirmHarnesses[item.key] = true

  persistDismissedBanner(null)
  useFleetUpdatesStore.setState((s) => ({
    dismissedVersion: null,
    pendingConfirmHarnesses,
    batchActive: s.batchActive || confirmHarnesses.length > 0,
  }))
  updateFleetHarnesses(autoHarnesses.map(({ hostId, agentId }) => ({ hostId, agentId })))
}

/** Dismisses pending self-managed CLI command confirmation entries for the given harness items. */
export function dismissPendingConfirmHarnesses(items: readonly FleetHarnessItem[]): void {
  if (items.length === 0) return
  useFleetUpdatesStore.setState((s) => {
    const next = { ...s.pendingConfirmHarnesses }
    let changed = false
    for (const item of items) {
      if (item.key in next) {
        delete next[item.key]
        changed = true
      }
    }
    return changed ? { pendingConfirmHarnesses: next } : s
  })
}

/** Confirms and runs pending self-managed CLI updates grouped for a single host. */
export async function confirmPendingHostCommands(
  items: readonly FleetHarnessItem[],
): Promise<boolean> {
  const targets = items.map(({ hostId, agentId }) => ({ hostId, agentId }))
  if (targets.length === 0) return false
  const confirmed = await confirmCommands(programCommandsForTargets(targets))
  if (!confirmed) return false
  useFleetUpdatesStore.setState((s) => {
    const next = { ...s.pendingConfirmHarnesses }
    for (const item of items) delete next[item.key]
    return { pendingConfirmHarnesses: next }
  })
  updateFleetHarnesses(targets)
  return true
}

/** Answers a remote host's `awaiting_confirmation` prompt in place. Returns true when settled. */
export async function confirmFleetNode(
  hostId: string,
  requestId: string,
  action: UpdateConfirmationAction,
  options?: { auto?: boolean },
): Promise<boolean> {
  const auto = options?.auto === true
  const key = hostKey(hostId)
  if (!auto) immediateRestartHosts.delete(hostId)
  const prevConfirmation = useFleetUpdatesStore.getState().remoteStatuses[hostId]?.confirmation
  const knownRequestedAt =
    prevConfirmation?.requestId === requestId ? prevConfirmation.requestedAt : null
  setPending(key, `confirm:${action}`)
  setLocalError(key, null)
  try {
    const next = await withRpcTimeout(
      adminCall(hostId, 'updates.confirm', { requestId, action }),
      CONFIRM_RPC_TIMEOUT_MS,
      FLEET_CONFIRM_TIMEOUT_ERROR,
    )
    const consumedAt =
      next?.confirmation?.requestId === requestId
        ? Math.max(knownRequestedAt ?? 0, next.confirmation.requestedAt)
        : (knownRequestedAt ?? Number.POSITIVE_INFINITY)
    if (next) {
      const current = useFleetUpdatesStore.getState().remoteStatuses[hostId]
      const returnedStaleConfirmation =
        next.phase === 'awaiting_confirmation' && next.confirmation?.requestId === requestId
      const returnedStaleAccepted =
        next.phase === 'accepted' &&
        next.requestId === requestId &&
        current?.requestId === requestId &&
        isPostConfirmationPhase(current.phase)
      if (returnedStaleConfirmation) {
        // Older remote hosts may return a pre-transition `awaiting_confirmation` snapshot before
        // publishing the next phase; refresh first before deciding whether confirmation applied.
        if (current?.confirmation?.requestId === requestId) {
          await syncRemoteHostUpdates(hostId, { resyncIfInFlight: true })
        }
        const latestState = useFleetUpdatesStore.getState()
        const latest = latestState.remoteStatuses[hostId]
        const hasRestartOrCompleted = Boolean(
          latestState.restartSessions[hostId] || latestState.completed[hostId],
        )
        const satisfied = isConfirmationOutcomeSatisfied(action, latest, hasRestartOrCompleted)
        if (latest?.confirmation?.requestId !== requestId || satisfied) {
          markConfirmationConsumed(hostId, requestId, consumedAt)
        }
        if (satisfied) return true
        if (!auto || latest?.confirmation?.requestId === requestId) {
          setLocalError(key, latest?.outcome?.message || FLEET_CONFIRM_NOT_APPLIED_ERROR)
        }
        return false
      }
      markConfirmationConsumed(hostId, requestId, consumedAt)
      if (!returnedStaleAccepted) {
        applyRemoteUpdateStatus(hostId, next)
      }
      const latestState = useFleetUpdatesStore.getState()
      const latest = latestState.remoteStatuses[hostId]
      const hasRestartOrCompleted = Boolean(
        latestState.restartSessions[hostId] || latestState.completed[hostId],
      )
      if (latest?.phase === 'failed' || latest?.state.kind === 'error') {
        return false
      }
      if (!isConfirmationOutcomeSatisfied(action, latest, hasRestartOrCompleted)) {
        if (!auto) {
          setLocalError(key, latest?.outcome?.message || FLEET_CONFIRM_NOT_APPLIED_ERROR)
        }
        return false
      }
      return true
    }
    markConfirmationConsumed(hostId, requestId, consumedAt)
    return true
  } catch (error) {
    // Another device or an earlier automatic response may have already settled this confirmation;
    // refresh to the true remote state first, then surface feedback when a manual action did not
    // reach its requested outcome.
    await syncRemoteHostUpdates(hostId, { resyncIfInFlight: true })
    const latestState = useFleetUpdatesStore.getState()
    const latest = latestState.remoteStatuses[hostId]
    if (latest?.confirmation?.requestId !== requestId) {
      markConfirmationConsumed(hostId, requestId, knownRequestedAt ?? Number.POSITIVE_INFINITY)
    }
    const hasRestartOrCompleted = Boolean(
      latestState.restartSessions[hostId] || latestState.completed[hostId],
    )
    const satisfied = isConfirmationOutcomeSatisfied(action, latest, hasRestartOrCompleted)
    const shouldSurfaceError = auto ? latest?.confirmation?.requestId === requestId : !satisfied
    if (shouldSurfaceError) {
      setLocalError(key, errorMessage(error))
    }
    return satisfied
  } finally {
    setPending(key, null)
  }
}

/** Forces an immediate restart on a remote host currently waiting for idle or ready. */
export async function restartFleetNodeNow(hostId: string): Promise<void> {
  const store = useFleetUpdatesStore.getState()
  if (store.harnessWaits[hostId]) {
    if (disconnectedWaits.has(hostId)) return
    setHarnessWait(hostId)
    if (
      store.remoteStatuses[hostId]?.state.kind !== 'ready' ||
      store.hostInfos[hostId]?.updates === false
    ) {
      await runFleetNode(hostId, { force: true })
      return
    }
  }
  stalledRestartSignatures.delete(hostId)
  const waiting = store.legacySshWaiting[hostId]
  if (waiting) {
    autoRestartedVersions.delete(hostId)
    const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId) ?? null
    const info = store.hostInfos[hostId] ?? null
    const fromVersion = info?.version || host?.version || ''
    const run = host?.wsl ? runWslHostUpdate : runSshHostUpdate
    await run(hostId, fromVersion, waiting.targetVersion)
    return
  }
  const remoteStatus = store.remoteStatuses[hostId]
  if (remoteStatus?.state.kind === 'ready') {
    autoRestartedVersions.set(hostId, remoteStatus.state.version)
  } else {
    autoRestartedVersions.delete(hostId)
  }
  // Override batch/auto-sync `whenIdle` strategy for this explicit immediate restart request so
  // the resulting timing confirmation proceeds with `now` (while still protecting unsaved files).
  immediateRestartHosts.add(hostId)
  await triggerRemoteRestart(hostId)
}

/** Cancels an active download or idle wait on one host. */
export async function cancelFleetNode(hostId: string | null): Promise<void> {
  if (hostId !== null) {
    if (useFleetUpdatesStore.getState().harnessWaits[hostId]) {
      const store = useFleetUpdatesStore.getState()
      if (store.harnessWaits[hostId]?.auto) recordSshAutoAttempt(hostId, selfBuild().selfVersion)
      if (store.batchActive && store.batchMembers[hostId])
        useFleetUpdatesStore.setState({ batchSkipped: { ...store.batchSkipped, [hostId]: true } })
      setAutoSyncMember(hostId, false)
      setHarnessWait(hostId)
      return
    }
    immediateRestartHosts.delete(hostId)
    setAutoSyncMember(hostId, false)
    if (
      legacyIdleWatchers.has(hostId) ||
      useFleetUpdatesStore.getState().legacySshWaiting[hostId]
    ) {
      clearLegacyIdleWatcher(hostId)
      return
    }
  }
  const key = hostKey(hostId)
  setPending(key, 'cancelling')
  try {
    if (hostId === null) {
      await window.kettu.updates.cancel()
    } else {
      const prevConfirmation = useFleetUpdatesStore.getState().remoteStatuses[hostId]?.confirmation
      const next = await adminCall(hostId, 'updates.cancel')
      if (prevConfirmation) {
        markConfirmationConsumed(hostId, prevConfirmation.requestId, prevConfirmation.requestedAt)
      }
      if (next) {
        if (
          prevConfirmation &&
          next.phase === 'awaiting_confirmation' &&
          next.confirmation?.requestId === prevConfirmation.requestId
        ) {
          if (
            useFleetUpdatesStore.getState().remoteStatuses[hostId]?.confirmation?.requestId ===
            prevConfirmation.requestId
          ) {
            await syncRemoteHostUpdates(hostId)
          }
        } else {
          applyRemoteUpdateStatus(hostId, next)
        }
      }
    }
  } catch (error) {
    setLocalError(key, errorMessage(error))
  } finally {
    setPending(key, null)
  }
}

/**
 * Skips a single host for the remainder of the current batch (e.g. unsaved files or failures).
 * Returns true when skipped, or false if cancelling a pending remote confirmation failed.
 */
export async function skipFleetNode(hostId: string | null): Promise<boolean> {
  const key = hostKey(hostId)
  if (hostId !== null) {
    setHarnessWait(hostId, 'batch')
    const status = useFleetUpdatesStore.getState().remoteStatuses[hostId]
    if (status?.confirmation) {
      const settled = await confirmFleetNode(hostId, status.confirmation.requestId, 'cancel')
      if (!settled) return false
    }
    immediateRestartHosts.delete(hostId)
    stalledRestartSignatures.delete(hostId)
  }
  useFleetUpdatesStore.setState((s) => {
    const nextErrors = { ...s.localErrors }
    delete nextErrors[key]
    const nextRestarts = { ...s.restartSessions }
    let restartsChanged = false
    if (hostId !== null && hostId in nextRestarts) {
      delete nextRestarts[hostId]
      restartsChanged = true
      persistRestartSessions(nextRestarts)
    }
    return {
      batchSkipped: { ...s.batchSkipped, [key]: true },
      localErrors: nextErrors,
      ...(restartsChanged ? { restartSessions: nextRestarts } : {}),
    }
  })
  return true
}

/** Cancels every non-restarting client node and active harness update in the current batch. */
export async function cancelFleetBatch(): Promise<void> {
  const summary = computeFleetSummary(Date.now())
  const fleet = useFleetUpdatesStore.getState()
  const cancellable = summary.primaryNodes.filter(
    (node) =>
      node.inBatch &&
      !(node.id && fleet.harnessWaits[node.id]) &&
      (node.phase === 'downloading' ||
        node.phase === 'waiting_idle' ||
        node.phase === 'awaiting_confirmation'),
  )
  useFleetUpdatesStore.setState({
    batchActive: false,
    batchMembers: {},
    pendingConfirmHarnesses: {},
  })
  for (const hostId of Object.keys(fleet.harnessWaits)) setHarnessWait(hostId, 'batch')
  stopFleetHarnessBatch()
  await Promise.allSettled(cancellable.map((node) => cancelFleetNode(node.id)))
}

/** Retries one failed host without touching hosts that already succeeded. */
export async function retryFleetNode(hostId: string | null): Promise<void> {
  // An install that failed left its download ready, so only the restart is left to try again.
  if (hostId === null && useUpdatesStore.getState().status?.state.kind === 'ready') {
    await updateFleetNode(null)
    return
  }
  // The strategy of a batch could restart without checking, or do nothing at all.
  const joinBatch =
    useFleetUpdatesStore.getState().localErrors[hostKey(hostId)] !== FLEET_WORK_CHECK_FAILED_ERROR
  await updateFleetNode(hostId, { joinBatch })
}

/** Nudges immediate reconnection for a host whose restart took longer than expected. */
export async function reconnectFleetNode(hostId: string): Promise<void> {
  const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId)
  if (host?.ssh) {
    await window.kettu.hosts.reconnect(hostId).catch(() => {})
  } else {
    await window.kettu.hosts.retry().catch(() => {})
  }
  await syncRemoteHostUpdates(hostId, { settleSameVersionRestart: true })
}

/** Triggers the final local desktop restart dialog once remote hosts have settled. */
export function restartLocalToFinish(): void {
  openUpdateDialog(true)
}

function runningSessionsByHost(
  byId: ReturnType<typeof useSessionsStore.getState>['byId'],
): ReadonlyMap<string | null, number> {
  return runningByHostCounts(byId)
}

/** The running sessions per host as one string, which changes only when a count does. */
function busyKey(byId: ReturnType<typeof useSessionsStore.getState>['byId']): string {
  return runningByHostKey(byId)
}

function harnessMapsOf(
  byHost: ReadonlyMap<
    string | null,
    readonly { harnessId: HarnessId; total: number; running: number }[]
  >,
  hostId: string | null,
): {
  runningByHarness: Partial<Record<HarnessId, number>>
  totalByHarness: Partial<Record<HarnessId, number>>
} {
  const runningByHarness: Partial<Record<HarnessId, number>> = {}
  const totalByHarness: Partial<Record<HarnessId, number>> = {}
  for (const entry of byHost.get(hostId) ?? []) {
    if (entry.running > 0) runningByHarness[entry.harnessId] = entry.running
    if (entry.total > 0) totalByHarness[entry.harnessId] = entry.total
  }
  return { runningByHarness, totalByHarness }
}

/** Computes a complete cross-host harness update snapshot synchronously from current stores. */
export function computeFleetHarnessSummary(): FleetHarnessSummary {
  const hostsStatus = useHostsStore.getState().status
  const agents = useAgentsStore.getState()
  const updates = useUpdatesStore.getState()
  const countsByHost = allHostHarnessCounts(useSessionsStore.getState().byId)

  const hosts: FleetHarnessHostInput[] = []
  const selfMaps = harnessMapsOf(countsByHost, null)
  hosts.push({
    hostId: null,
    hostName: hostsStatus?.self.name ?? '',
    platform: hostsStatus?.self.platform ?? 'darwin',
    isSelf: true,
    online: true,
    statuses: usableAgents(agents.order, agents.byId),
    taskErrors: agents.taskErrors,
    ...selfMaps,
  })

  for (const host of hostsStatus?.hosts ?? []) {
    const remoteAgents = agents.hosts[host.id]
    const remoteMaps = harnessMapsOf(countsByHost, host.id)
    hosts.push({
      hostId: host.id,
      hostName: hostDisplayName(host),
      platform: host.platform,
      isSelf: false,
      online: host.connection.state === 'online',
      statuses: remoteAgents ? usableAgents(remoteAgents.order, remoteAgents.byId) : [],
      taskErrors: agents.hostsTaskErrors[host.id],
      ...remoteMaps,
    })
  }

  return deriveFleetHarnessSummary({
    hosts,
    waiting: updates.fleetHarnessWaiting,
    queued: updates.fleetHarnessQueued,
    installing: updates.fleetHarnessInstalling,
    batch: updates.fleetHarnessBatch,
  })
}

/** Reactive hook returning the live cross-host harness update summary. */
export function useFleetHarnessSummary(): FleetHarnessSummary {
  const hosts = useHostsStore(
    useShallow((s) => ({
      self: s.status?.self ?? null,
      hosts: s.status?.hosts ?? null,
    })),
  )
  const localById = useAgentsStore((s) => s.byId)
  const localOrder = useAgentsStore((s) => s.order)
  const localTaskErrors = useAgentsStore((s) => s.taskErrors)
  const remoteHosts = useAgentsStore((s) => s.hosts)
  const remoteTaskErrors = useAgentsStore((s) => s.hostsTaskErrors)
  const waiting = useUpdatesStore((s) => s.fleetHarnessWaiting)
  const queued = useUpdatesStore((s) => s.fleetHarnessQueued)
  const installing = useUpdatesStore((s) => s.fleetHarnessInstalling)
  const batch = useUpdatesStore((s) => s.fleetHarnessBatch)
  const harnessBusy = useSessionsStore((s) => harnessRunningByHostKey(s.byId))

  return useMemo(
    () => computeFleetHarnessSummary(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      hosts,
      localById,
      localOrder,
      localTaskErrors,
      remoteHosts,
      remoteTaskErrors,
      waiting,
      queued,
      installing,
      batch,
      harnessBusy,
    ],
  )
}

/** Computes a complete fleet snapshot synchronously from current store states. */
export function computeFleetSummary(now: number): FleetSummary {
  const hostsStatus = useHostsStore.getState().status
  const { sshUpdates, wslUpdates } = useHostsStore.getState()
  const localStatus = useUpdatesStore.getState().status
  const fleet = useFleetUpdatesStore.getState()
  const busyByHost = runningSessionsByHost(useSessionsStore.getState().byId)
  const updatesState = useUpdatesStore.getState()
  const blockingHarnessHostIds = remoteBlockingHarnessHostIds(
    updatesState.fleetHarnessInstalling,
    updatesState.fleetHarnessQueued,
  )

  // Determine the highest known version per channel so beta hosts never bleed into stable hosts.
  const latestByChannel = latestKnownFleetVersionByChannel()
  const selfChannel = localUpdateChannel(localStatus)
  const selfVersion = localStatus?.current ?? hostsStatus?.self.version ?? null
  const selfBuildChannel: UpdateChannel =
    selfChannel === 'beta' ||
    isLocalActiveBetaVersion(selfVersion) ||
    Boolean(selfVersion && isPrereleaseVersion(selfVersion))
      ? 'beta'
      : 'stable'

  const nodes: FleetNodeSnapshot[] = []
  if (hostsStatus?.self) {
    const self = hostsStatus.self
    nodes.push(
      deriveFleetNode({
        id: null,
        name: self.name,
        platform: self.platform,
        isSelf: true,
        currentVersion: localStatus?.current ?? self.version,
        connection: null,
        hasSsh: false,
        hostInfo: null,
        status: localStatus,
        sshUpdate: null,
        restartSession: null,
        completedFromVersion: null,
        completedToVersion: null,
        localError: fleet.localErrors[SELF_KEY] ?? null,
        busySessions: busyByHost.get(null) ?? 0,
        fleetLatestVersion: fleetLatestForChannel(latestByChannel, selfChannel),
        fleetLatestChannel: selfChannel,
        inBatch: Boolean(fleet.batchActive && fleet.batchMembers[SELF_KEY]),
        batchSkipped: Boolean(fleet.batchSkipped[SELF_KEY]),
        now,
      }),
    )
  }

  const remoteHosts: HostStatus[] = [...(hostsStatus?.hosts ?? [])].sort((a, b) =>
    hostDisplayName(a).localeCompare(hostDisplayName(b)),
  )
  for (const host of remoteHosts) {
    const ssh = sshUpdates[host.id]
    const done = fleet.completed[host.id] ?? null
    const remoteStatus = fleet.remoteStatuses[host.id] ?? null
    const remoteChannel = updateChannelOf(remoteStatus)
    nodes.push(
      deriveFleetNode({
        id: host.id,
        name: hostDisplayName(host),
        platform: host.platform,
        isSelf: false,
        currentVersion: host.version,
        connection: host.connection,
        hasSsh: Boolean(host.ssh),
        hostInfo: fleet.hostInfos[host.id] ?? null,
        status: remoteStatus,
        sshUpdate: ssh
          ? ssh.state === 'updating'
            ? { state: 'updating', version: ssh.version }
            : { state: 'failed', version: ssh.version, result: ssh.result }
          : null,
        isLocalWsl: Boolean(host.wsl),
        wslUpdating: wslUpdates[host.id]?.state === 'updating',
        harnessWait: Boolean(fleet.harnessWaits[host.id]),
        legacySshWaiting: fleet.legacySshWaiting[host.id] ?? null,
        restartSession: fleet.restartSessions[host.id] ?? null,
        completedFromVersion: done?.fromVersion ?? null,
        completedToVersion: done?.toVersion ?? null,
        localError: fleet.localErrors[host.id] ?? null,
        busySessions: busyByHost.get(host.id) ?? 0,
        fleetLatestVersion: fleetLatestForChannel(latestByChannel, remoteChannel),
        fleetLatestChannel: remoteChannel,
        selfVersion,
        selfChannel: selfBuildChannel,
        confirmedIdleVersion: confirmedIdleVersionOf(host.id, remoteStatus),
        inBatch: Boolean(fleet.batchActive && fleet.batchMembers[host.id]),
        batchSkipped: Boolean(fleet.batchSkipped[host.id]),
        now,
      }),
    )
  }

  const extraRemoteBlockingHosts = harnessRestartHoldHosts(
    blockingHarnessHostIds,
    fleet,
    remoteHosts,
    fleet.hostInfos,
  )

  return deriveFleetSummary(nodes, {
    checkingAll: fleet.checkingAll,
    batchActive: fleet.batchActive,
    extraRemoteBlockingHosts,
  })
}

const noopSubscribe = (): (() => void) => () => {}
const zeroTime = (): number => 0

/** Reactive hook returning the live fleet update summary for Settings, Sidebar, and About. */
export function useFleetSummary(): FleetSummary {
  const hosts = useHostsStore(
    useShallow((s) => ({
      self: s.status?.self ?? null,
      hosts: s.status?.hosts ?? null,
      sshUpdates: s.sshUpdates,
      wslUpdates: s.wslUpdates,
    })),
  )
  const localStatus = useUpdatesStore((s) => s.status)
  const localActiveBetaVersion = useUpdatesStore((s) =>
    s.beta?.status?.isActiveBeta ? s.beta.status.version : null,
  )
  const localChannelSetting = useSettingsStore((s) => s.settings.updates.channel)
  const remoteHarnessBlockingKey = useUpdatesStore((s) =>
    remoteBlockingHarnessHostIds(s.fleetHarnessInstalling, s.fleetHarnessQueued).join('\0'),
  )
  const fleet = useFleetUpdatesStore(
    useShallow((s) => ({
      checkingAll: s.checkingAll,
      batchActive: s.batchActive,
      batchMembers: s.batchMembers,
      batchSkipped: s.batchSkipped,
      legacySshWaiting: s.legacySshWaiting,
      harnessWaits: s.harnessWaits,
      pendingActions: s.pendingActions,
      hostInfos: s.hostInfos,
      remoteStatuses: s.remoteStatuses,
      checkedIdleTargets: s.checkedIdleTargets,
      restartSessions: s.restartSessions,
      completed: s.completed,
      localErrors: s.localErrors,
    })),
  )
  // The summary reads only how many sessions run on each host, so other session updates pass.
  const busy = useSessionsStore((s) => busyKey(s.byId))
  const hasRestartSessions = Object.keys(fleet.restartSessions).length > 0
  // Only listen to the 30 s clock while at least one host restart session is being timed.
  const now = useSyncExternalStore(
    hasRestartSessions ? subscribeClock : noopSubscribe,
    hasRestartSessions ? clockTime : zeroTime,
    zeroTime,
  )

  return useMemo(
    () => computeFleetSummary(now),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      hosts,
      localStatus,
      localActiveBetaVersion,
      localChannelSetting,
      remoteHarnessBlockingKey,
      fleet,
      busy,
      now,
    ],
  )
}

export interface FleetSidebarState {
  summary: FleetSummary
  harnesses: FleetHarnessSummary
  combined: FleetCombinedView
  batchActive: boolean
  pendingConfirmHarnesses: Record<string, true>
  lastCheckedAt: number | null
  browserExtension: BrowserExtensionUpdateStatus | null
  /** This computer's paired client device id, when loaded. */
  selfDeviceId?: string | null
}

/** Combined reactive view across Kettu client updates and cross-host harness updates. */
export function useFleetCombinedView(): FleetSidebarState {
  const summary = useFleetSummary()
  const harnesses = useFleetHarnessSummary()
  const browserExtension = useBrowserExtensionUpdatesStore((s) => s.status)
  const selfDeviceId = useHostsStore((s) => s.status?.self.deviceId ?? null)
  const {
    dismissedKey,
    dismissedTaskIds,
    batchActive,
    pendingConfirmHarnesses,
    storeLastCheckedAt,
    remoteStatuses,
  } = useFleetUpdatesStore(
    useShallow((s) => ({
      dismissedKey: s.dismissedVersion,
      dismissedTaskIds: s.dismissedTaskIds,
      batchActive: s.batchActive,
      pendingConfirmHarnesses: s.pendingConfirmHarnesses,
      storeLastCheckedAt: s.lastCheckedAt,
      remoteStatuses: s.remoteStatuses,
    })),
  )
  const localCheckedAt = useUpdatesStore((s) =>
    s.status?.state.kind === 'idle' ? s.status.state.checkedAt : null,
  )

  const combined = useMemo(() => {
    const extOffer = deriveBrowserExtensionUpdateOffer(browserExtension)
    return deriveFleetCombinedView(summary, harnesses, {
      dismissedKey,
      dismissedTaskIds,
      batchActive,
      pendingConfirmKeys: Object.keys(pendingConfirmHarnesses),
      browserExtension: extOffer
        ? { version: extOffer.version, dismissed: extOffer.skipped }
        : null,
    })
  }, [
    summary,
    harnesses,
    browserExtension,
    dismissedKey,
    dismissedTaskIds,
    batchActive,
    pendingConfirmHarnesses,
  ])

  const lastCheckedAt = useMemo(() => {
    let latest = storeLastCheckedAt
    if (localCheckedAt !== null) {
      latest = latest === null ? localCheckedAt : Math.max(latest, localCheckedAt)
    }
    for (const status of Object.values(remoteStatuses)) {
      if (status.state.kind === 'idle' && status.state.checkedAt !== null) {
        latest = latest === null ? status.state.checkedAt : Math.max(latest, status.state.checkedAt)
      }
    }
    return latest
  }, [storeLastCheckedAt, localCheckedAt, remoteStatuses])

  return {
    summary,
    harnesses,
    combined,
    batchActive,
    pendingConfirmHarnesses,
    lastCheckedAt,
    browserExtension,
    selfDeviceId,
  }
}

/**
 * Returns the active fleet state when the sidebar should render the multi-host update card
 * instead of the single-host UpdateCard (at least one remote host participates in a Kettu client
 * or harness update offer/batch, and the offer has not been dismissed for this combined key).
 */
export function useFleetSidebarSummary(): FleetSidebarState | null {
  const state = useFleetCombinedView()
  return state.combined.shouldShowSidebar ? state : null
}
