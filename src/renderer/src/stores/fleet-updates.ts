// Multi-host client update orchestrator for the desktop renderer.
// Tracks update status across this computer and every paired remote host (desktop apps,
// service-managed daemons, and SSH-managed daemons), enforces safe confirmation and restart
// ordering (this computer always restarts last), and reconciles versions across disconnects.

import { useMemo } from 'react'
import { create } from 'zustand'
import {
  compareFleetVersions,
  deriveFleetNode,
  deriveFleetSummary,
  shouldAutoConfirmRemote,
  targetVersionOf,
  type FleetNodeSnapshot,
  type FleetRestartSession,
  type FleetSummary,
  type FleetUpdateStrategy,
} from '@shared/fleet-updates'
import {
  isHostAdminEvent,
  type HostAdminEvent,
  type HostAdminMethod,
  type HostAdminParams,
  type HostAdminResult,
  type HostInfo,
} from '@shared/remote/host-admin'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import type { UpdateConfirmationAction, UpdateStatus } from '@shared/updates'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useNow } from '@renderer/lib/use-now'
import { updateSshHost, useHostsStore } from './hosts'
import { useSessionsStore } from './sessions'
import { checkForUpdates, openUpdateDialog, useUpdatesStore } from './updates'

const RESTART_SESSIONS_KEY = 'fleetUpdates.restarts'
const RESTART_SESSION_TTL_MS = 15 * 60 * 1000
const SELF_KEY = '__self__'

export interface CompletedFleetNode {
  fromVersion: string
  toVersion: string
  at: number
}

interface FleetUpdatesStore {
  strategy: FleetUpdateStrategy
  checkingAll: boolean
  batchActive: boolean
  /** Host keys (`__self__` or remote host id) included in the active or most recent batch. */
  batchMembers: Record<string, true>
  /** Host keys explicitly skipped by the user during the current batch. */
  batchSkipped: Record<string, true>
  hostInfos: Record<string, HostInfo>
  remoteStatuses: Record<string, UpdateStatus>
  restartSessions: Record<string, FleetRestartSession>
  completed: Record<string, CompletedFleetNode>
  localErrors: Record<string, string>
  /** Action-in-flight flags per host key to prevent duplicate rapid clicks. */
  pendingActions: Record<string, string>
  /** Dismissed fleet banner version in the sidebar until a newer target version appears. */
  dismissedVersion: string | null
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
      now - rec.startedAt <= RESTART_SESSION_TTL_MS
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

export const useFleetUpdatesStore = create<FleetUpdatesStore>()(() => ({
  strategy: 'whenIdle',
  checkingAll: false,
  batchActive: false,
  batchMembers: {},
  batchSkipped: {},
  hostInfos: {},
  remoteStatuses: {},
  restartSessions: readRestartSessions(),
  completed: {},
  localErrors: {},
  pendingActions: {},
  dismissedVersion: null,
}))

// Track auto-confirmed request ids and auto-triggered ready->restart transitions per host.
const autoConfirmedRequests = new Set<string>()
const autoRestartedVersions = new Map<string, string>()

function hostKey(hostId: string | null): string {
  return hostId ?? SELF_KEY
}

function adminCall<M extends HostAdminMethod>(
  hostId: string,
  method: M,
  ...params: HostAdminParams<M> extends undefined ? [] : [HostAdminParams<M>]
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
}

function recordCompleted(hostId: string, fromVersion: string, toVersion: string): void {
  useFleetUpdatesStore.setState((s) => {
    const nextRestarts = { ...s.restartSessions }
    delete nextRestarts[hostId]
    persistRestartSessions(nextRestarts)
    const nextErrors = { ...s.localErrors }
    delete nextErrors[hostId]
    return {
      restartSessions: nextRestarts,
      localErrors: nextErrors,
      completed: {
        ...s.completed,
        [hostId]: { fromVersion, toVersion, at: Date.now() },
      },
    }
  })
}

function applyRemoteUpdateStatus(hostId: string, status: UpdateStatus): void {
  const prev = useFleetUpdatesStore.getState()
  const restart = prev.restartSessions[hostId]

  // Reconcile a cross-disconnect restart once the host reports a newer running version.
  if (restart && compareFleetVersions(status.current, restart.fromVersion) > 0) {
    recordCompleted(hostId, restart.fromVersion, status.current)
    autoRestartedVersions.delete(hostId)
  } else if (status.phase === 'restarting' && !prev.restartSessions[hostId]) {
    recordRestartSession(hostId, {
      fromVersion: status.current,
      targetVersion: targetVersionOf(status),
      startedAt: Date.now(),
      sawDisconnect: false,
    })
  } else if (
    restart &&
    (status.phase === 'failed' || status.phase === 'cancelled' || status.state.kind === 'error')
  ) {
    recordRestartSession(hostId, null)
  }

  useFleetUpdatesStore.setState((s) => {
    const nextErrors = { ...s.localErrors }
    if (status.state.kind !== 'error') delete nextErrors[hostId]
    return {
      remoteStatuses: { ...s.remoteStatuses, [hostId]: status },
      localErrors: nextErrors,
    }
  })

  // Auto-answer timing confirmation for hosts actively participating in this batch when safe.
  const store = useFleetUpdatesStore.getState()
  const inBatch = Boolean(store.batchActive && store.batchMembers[hostId])
  if (status.phase === 'awaiting_confirmation' && status.confirmation) {
    const reqId = status.confirmation.requestId
    const autoAction = shouldAutoConfirmRemote(status.confirmation, store.strategy, inBatch)
    if (autoAction && !autoConfirmedRequests.has(reqId)) {
      autoConfirmedRequests.add(reqId)
      void confirmFleetNode(hostId, reqId, autoAction)
    }
  }

  // If a remote desktop host finished downloading into plain `ready` during a batch, trigger its
  // restart step automatically unless the user selected `downloadOnly`.
  if (
    inBatch &&
    store.strategy !== 'downloadOnly' &&
    status.state.kind === 'ready' &&
    (!status.phase || status.phase === 'ready') &&
    status.restartWhenIdle === null &&
    !status.confirmation &&
    !status.hostConfirmation
  ) {
    const version = status.state.version
    if (autoRestartedVersions.get(hostId) !== version) {
      autoRestartedVersions.set(hostId, version)
      void triggerRemoteRestart(hostId, status)
    }
  }
}

/** Reads `host.info` and `updates.status` for one online remote host and reconciles restarts. */
export async function syncRemoteHostUpdates(hostId: string): Promise<void> {
  if (isWeb) return
  try {
    const info = await adminCall(hostId, 'host.info')
    useFleetUpdatesStore.setState((s) => ({
      hostInfos: { ...s.hostInfos, [hostId]: info },
    }))
    const restart = useFleetUpdatesStore.getState().restartSessions[hostId]
    if (restart && compareFleetVersions(info.version, restart.fromVersion) > 0) {
      recordCompleted(hostId, restart.fromVersion, info.version)
      autoRestartedVersions.delete(hostId)
    }
    if (info.updates) {
      const status = await adminCall(hostId, 'updates.status')
      applyRemoteUpdateStatus(hostId, status)
    }
  } catch {
    // Host may have disconnected mid-read; connection events will retry when it returns.
  }
}

/** Called from bootstrap when a remote host opens or reconnects. */
export function fleetHostOpened(hostId: string): void {
  void syncRemoteHostUpdates(hostId)
}

/** Called from bootstrap when a remote host disconnects. */
export function fleetHostClosed(hostId: string): void {
  const restart = useFleetUpdatesStore.getState().restartSessions[hostId]
  if (restart && !restart.sawDisconnect) {
    recordRestartSession(hostId, { ...restart, sawDisconnect: true })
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

/** Initializes subscriptions for fleet-wide update awareness (desktop only). */
export function initFleetUpdates(): void {
  if (isWeb) return
  const syncAllOnline = (): void => {
    const hosts = useHostsStore.getState().status?.hosts ?? []
    for (const host of hosts) {
      if (host.connection.state !== 'online') continue
      const store = useFleetUpdatesStore.getState()
      if (!store.hostInfos[host.id]) {
        void syncRemoteHostUpdates(host.id)
      }
    }
  }
  syncAllOnline()
  useHostsStore.subscribe((state, previous) => {
    if (state.status !== previous.status) syncAllOnline()
  })
}

export function setFleetStrategy(strategy: FleetUpdateStrategy): void {
  useFleetUpdatesStore.setState({ strategy })
}

export function dismissFleetBanner(version: string | null): void {
  useFleetUpdatesStore.setState({ dismissedVersion: version })
}

export function resetFleetCompleted(): void {
  autoRestartedVersions.clear()
  autoConfirmedRequests.clear()
  useFleetUpdatesStore.setState({
    batchActive: false,
    batchMembers: {},
    batchSkipped: {},
    completed: {},
    localErrors: {},
  })
}

/** Checks for updates across this computer and every currently online remote host in parallel. */
export async function checkAllFleetUpdates(): Promise<void> {
  if (isWeb) return
  if (useFleetUpdatesStore.getState().checkingAll) return
  useFleetUpdatesStore.setState({ checkingAll: true, dismissedVersion: null })
  try {
    const hosts = useHostsStore.getState().status?.hosts ?? []
    const online = hosts.filter((h) => h.connection.state === 'online')

    const tasks: Promise<unknown>[] = [
      checkForUpdates().catch((error: unknown) => {
        setLocalError(SELF_KEY, errorMessage(error))
      }),
      ...online.map(async (host) => {
        try {
          const info = await adminCall(host.id, 'host.info')
          useFleetUpdatesStore.setState((s) => ({
            hostInfos: { ...s.hostInfos, [host.id]: info },
          }))
          if (info.updates) {
            const status = await adminCall(host.id, 'updates.check')
            applyRemoteUpdateStatus(host.id, status)
          }
        } catch (error) {
          setLocalError(host.id, errorMessage(error))
        }
      }),
    ]
    await Promise.allSettled(tasks)
  } finally {
    useFleetUpdatesStore.setState({ checkingAll: false })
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
    if (next) applyRemoteUpdateStatus(hostId, next)
  } catch (error) {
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
  if (options.joinBatch) {
    useFleetUpdatesStore.setState((s) => {
      const skipped = { ...s.batchSkipped }
      delete skipped[key]
      return {
        batchActive: true,
        batchMembers: { ...s.batchMembers, [key]: true },
        batchSkipped: skipped,
      }
    })
  }
  setLocalError(key, null)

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

  // 2. Remote host: SSH fallback when host does not expose remote `updates` RPC.
  const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId) ?? null
  const info = store.hostInfos[hostId] ?? null
  if (host?.ssh && info?.updates === false) {
    const target = useHostsStore.getState().status?.self.version ?? host.version
    const fromVersion = info.version || host.version
    recordRestartSession(hostId, {
      fromVersion,
      targetVersion: target,
      startedAt: Date.now(),
      sawDisconnect: false,
    })
    setPending(key, 'updating')
    try {
      await updateSshHost(hostId, target)
      const sshAfter = useHostsStore.getState().sshUpdates[hostId]
      if (sshAfter?.state === 'failed') {
        recordRestartSession(hostId, null)
        setLocalError(key, sshAfter.result.detail ?? sshAfter.result.reason)
      }
    } finally {
      setPending(key, null)
    }
    return
  }

  // 3. Remote Desktop or service-managed Daemon supporting `updates.*` RPC.
  const remoteStatus = useFleetUpdatesStore.getState().remoteStatuses[hostId] ?? null
  if (remoteStatus?.state.kind === 'ready') {
    if (useFleetUpdatesStore.getState().strategy === 'downloadOnly' && options.joinBatch) return
    await triggerRemoteRestart(hostId, remoteStatus)
    return
  }

  setPending(key, 'downloading')
  try {
    const next = await adminCall(hostId, 'updates.download')
    if (next) applyRemoteUpdateStatus(hostId, next)
  } catch (error) {
    setLocalError(key, errorMessage(error))
  } finally {
    setPending(key, null)
  }
}

/** Starts a coordinated update across every currently triggerable client in the fleet. */
export async function startFleetUpdateAll(): Promise<void> {
  if (isWeb) return
  const summary = computeFleetSummary(Date.now())
  const targets = summary.primaryNodes.filter((n) => n.canTrigger)
  if (targets.length === 0) return

  autoRestartedVersions.clear()
  autoConfirmedRequests.clear()

  const members: Record<string, true> = { ...useFleetUpdatesStore.getState().batchMembers }
  for (const node of targets) members[hostKey(node.id)] = true

  useFleetUpdatesStore.setState({
    batchActive: true,
    batchMembers: members,
    batchSkipped: {},
    dismissedVersion: null,
  })

  // Launch remote nodes and local download in parallel; local restart stays held until remote settles.
  await Promise.allSettled(targets.map((node) => updateFleetNode(node.id, { joinBatch: true })))
}

/** Answers a remote host's `awaiting_confirmation` prompt in place. */
export async function confirmFleetNode(
  hostId: string,
  requestId: string,
  action: UpdateConfirmationAction,
): Promise<void> {
  const key = hostKey(hostId)
  setPending(key, `confirm:${action}`)
  setLocalError(key, null)
  try {
    const next = await adminCall(hostId, 'updates.confirm', { requestId, action })
    if (next) applyRemoteUpdateStatus(hostId, next)
  } catch (error) {
    // Another device may have already settled this confirmation; refresh quietly on conflict.
    await syncRemoteHostUpdates(hostId)
    const latest = useFleetUpdatesStore.getState().remoteStatuses[hostId]
    if (latest?.confirmation?.requestId === requestId) {
      setLocalError(key, errorMessage(error))
    }
  } finally {
    setPending(key, null)
  }
}

/** Forces an immediate restart on a remote host currently waiting for idle or ready. */
export async function restartFleetNodeNow(hostId: string): Promise<void> {
  await triggerRemoteRestart(hostId)
}

/** Cancels an active download or idle wait on one host. */
export async function cancelFleetNode(hostId: string | null): Promise<void> {
  const key = hostKey(hostId)
  setPending(key, 'cancelling')
  try {
    if (hostId === null) {
      await window.kettu.updates.cancel()
    } else {
      const next = await adminCall(hostId, 'updates.cancel')
      if (next) applyRemoteUpdateStatus(hostId, next)
    }
  } catch (error) {
    setLocalError(key, errorMessage(error))
  } finally {
    setPending(key, null)
  }
}

/** Skips a single host for the remainder of the current batch (e.g. unsaved files). */
export async function skipFleetNode(hostId: string): Promise<void> {
  const status = useFleetUpdatesStore.getState().remoteStatuses[hostId]
  if (status?.confirmation) {
    await confirmFleetNode(hostId, status.confirmation.requestId, 'cancel')
  }
  useFleetUpdatesStore.setState((s) => ({
    batchSkipped: { ...s.batchSkipped, [hostId]: true },
  }))
}

/** Cancels every non-restarting node in the current batch. */
export async function cancelFleetBatch(): Promise<void> {
  const summary = computeFleetSummary(Date.now())
  const cancellable = summary.primaryNodes.filter(
    (n) =>
      n.phase === 'downloading' ||
      n.phase === 'waiting_idle' ||
      n.phase === 'awaiting_confirmation',
  )
  await Promise.allSettled(cancellable.map((n) => cancelFleetNode(n.id)))
  useFleetUpdatesStore.setState({ batchActive: false })
}

/** Retries one failed host without touching hosts that already succeeded. */
export async function retryFleetNode(hostId: string | null): Promise<void> {
  await updateFleetNode(hostId, { joinBatch: true })
}

/** Retries every failed host in the current fleet summary. */
export async function retryAllFailedFleetNodes(): Promise<void> {
  const summary = computeFleetSummary(Date.now())
  const failed = summary.primaryNodes.filter((n) => n.phase === 'failed')
  await Promise.allSettled(failed.map((n) => retryFleetNode(n.id)))
}

/** Nudges immediate reconnection for a host whose restart took longer than expected. */
export async function reconnectFleetNode(hostId: string): Promise<void> {
  const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId)
  if (host?.ssh) {
    await window.kettu.hosts.reconnect(hostId).catch(() => {})
  } else {
    await window.kettu.hosts.retry().catch(() => {})
  }
  await syncRemoteHostUpdates(hostId)
}

/** Triggers the final local desktop restart dialog once remote hosts have settled. */
export function restartLocalToFinish(): void {
  openUpdateDialog(true)
}

function runningSessionsByHost(
  byId: Record<
    string,
    { projectPath: string; status: string; origin?: string; archivedAt: number | null }
  >,
): Map<string | null, number> {
  const counts = new Map<string | null, number>()
  for (const session of Object.values(byId)) {
    if (session.archivedAt !== null || session.origin === 'subagent') continue
    if (session.status !== 'running' && session.status !== 'awaiting_permission') continue
    const hostId = hostOfPath(session.projectPath)
    counts.set(hostId, (counts.get(hostId) ?? 0) + 1)
  }
  return counts
}

/** Computes a complete fleet snapshot synchronously from current store states. */
export function computeFleetSummary(now: number): FleetSummary {
  const hostsStatus = useHostsStore.getState().status
  const sshUpdates = useHostsStore.getState().sshUpdates
  const localStatus = useUpdatesStore.getState().status
  const fleet = useFleetUpdatesStore.getState()
  const busyByHost = runningSessionsByHost(useSessionsStore.getState().byId)

  // Determine the highest known version across self and online hosts (used to evaluate SSH/legacy daemons).
  let latest: string | null = targetVersionOf(localStatus) ?? hostsStatus?.self.version ?? null
  for (const status of Object.values(fleet.remoteStatuses)) {
    const candidate = targetVersionOf(status) ?? status.current
    if (candidate && (!latest || compareFleetVersions(candidate, latest) > 0)) latest = candidate
  }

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
        fleetLatestVersion: latest,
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
        status: fleet.remoteStatuses[host.id] ?? null,
        sshUpdate: ssh
          ? ssh.state === 'updating'
            ? { state: 'updating', version: ssh.version }
            : { state: 'failed', version: ssh.version, result: ssh.result }
          : null,
        restartSession: fleet.restartSessions[host.id] ?? null,
        completedFromVersion: done?.fromVersion ?? null,
        completedToVersion: done?.toVersion ?? null,
        localError: fleet.localErrors[host.id] ?? null,
        busySessions: busyByHost.get(host.id) ?? 0,
        fleetLatestVersion: latest,
        inBatch: Boolean(fleet.batchActive && fleet.batchMembers[host.id]),
        batchSkipped: Boolean(fleet.batchSkipped[host.id]),
        now,
      }),
    )
  }

  return deriveFleetSummary(nodes, {
    checkingAll: fleet.checkingAll,
    batchActive: fleet.batchActive,
  })
}

/** Reactive hook returning the live fleet update summary for Settings, Sidebar, and About. */
export function useFleetSummary(): FleetSummary {
  const hostsStatus = useHostsStore((s) => s.status)
  const sshUpdates = useHostsStore((s) => s.sshUpdates)
  const localStatus = useUpdatesStore((s) => s.status)
  const fleet = useFleetUpdatesStore()
  const sessionsById = useSessionsStore((s) => s.byId)
  const now = useNow()

  return useMemo(
    () => computeFleetSummary(now),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostsStatus, sshUpdates, localStatus, fleet, sessionsById, now],
  )
}

/**
 * Returns the active fleet summary when the sidebar should render the multi-host update card
 * instead of the single-host UpdateCard (at least one remote host participates in an offer or
 * batch, and the offer has not been dismissed for this version).
 */
export function useFleetSidebarSummary(): FleetSummary | null {
  const summary = useFleetSummary()
  const dismissed = useFleetUpdatesStore((s) => s.dismissedVersion)
  const batchActive = useFleetUpdatesStore((s) => s.batchActive)

  const hasRemoteActionable = summary.primaryNodes.some((n) => !n.isSelf)
  if (!hasRemoteActionable && !batchActive) return null
  if (summary.overallPhase === 'idle' || summary.overallPhase === 'checking') return null
  if (
    summary.overallPhase === 'available' &&
    dismissed !== null &&
    dismissed === summary.highestTargetVersion
  ) {
    return null
  }
  return summary
}
