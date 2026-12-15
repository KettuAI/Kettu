import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import {
  collectCancellableHarnessTargets,
  fleetHarnessKey,
  MultiHostHarnessQueue,
  parseFleetHarnessKey,
  type CancellableHarnessHostInput,
  type FleetHarnessBatchEntry,
  type FleetHarnessRoute,
  type FleetHarnessTarget,
} from '@shared/fleet-harness-updates'
import { hostDisplayName } from '@shared/remote/hosts'
import { harnessOf, type AgentId } from '@shared/thread'
import { hostListed } from '@renderer/app/host-sessions'
import { errorMessage, hostAt } from '@renderer/lib/host'
import {
  agentsOn,
  markHostAgentUpdated,
  setHostTaskError,
  useAgentsStore,
  type HostAgents,
} from '@renderer/stores/agents'
import { cachedHostScopeOf } from '@renderer/stores/host-scope'
import { useHostsStore } from '@renderer/stores/hosts'
import { refreshHostSessions } from '@renderer/stores/archived-sessions'
import { hostHarnessCounts, hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useUpdatesStore, type HarnessBatchEntry } from '@renderer/stores/updates'
import { offerRoute, updateOffer, type AgentUpdateRoute } from './agent-updates'
import { confirmCommands, programCommandsForTargets } from './command-confirm-model'

/** Sessions of the agent's harness with a turn running now on `hostId` (`null` = this computer). */
export function runningSessions(agentId: AgentId, hostId: string | null = null): SessionSummary[] {
  const harness = harnessOf(agentId)
  return Object.values(useSessionsStore.getState().byId).filter(
    (s) =>
      hostOfSession(s) === hostId &&
      harnessOf(s.agentId) === harness &&
      (s.status === 'running' || s.status === 'awaiting_permission'),
  )
}

function isTargetHostOnline(hostId: string | null): boolean {
  if (hostId === null) return true
  const host = useHostsStore.getState().status?.hosts?.find((h) => h.id === hostId)
  return host?.connection.state === 'online'
}

function hostLabelOf(hostId: string | null): string {
  const status = useHostsStore.getState().status
  if (hostId === null) return status?.self.name ?? ''
  const host = status?.hosts?.find((h) => h.id === hostId)
  return host ? hostDisplayName(host) : hostId
}

/** The route a retry takes, which a failed update names, by `(hostId, agentId)` key. */
const retries = new Map<string, FleetHarnessRoute>()
/** Targets explicitly forced via "Update now", skipping remote pre-flight idle deferral. */
const forcedRuns = new Set<string>()
/** In-flight `agents.cancelTask` RPCs keyed by `(hostId, harnessId)` to coalesce rapid clicks. */
const cancellingTasks = new Map<string, Promise<void>>()

function statusesOf(host: HostAgents | undefined): AgentStatus[] {
  if (!host) return []
  const seen = new Set<AgentId>()
  const out: AgentStatus[] = []
  for (const id of host.order) {
    const status = host.byId[id]
    if (status) {
      seen.add(id)
      out.push(status)
    }
  }
  for (const status of Object.values(host.byId)) {
    if (status && !seen.has(status.id)) out.push(status)
  }
  return out
}

function setFleetBatch(
  change: (batch: FleetHarnessBatchEntry[]) => FleetHarnessBatchEntry[],
): void {
  useUpdatesStore.setState((state) => {
    const fleetHarnessBatch = change(state.fleetHarnessBatch)
    const harnessBatch: HarnessBatchEntry[] = fleetHarnessBatch
      .filter((entry) => entry.hostId === null)
      .map(({ agentId, name, from, to, ended }) => ({ agentId, name, from, to, ended }))
    return { fleetHarnessBatch, harnessBatch }
  })
}

function syncRemoteTaskError(
  hostId: string,
  agentId: AgentId,
  error: { kind: 'update'; message: string } | null,
): void {
  setHostTaskError(hostId, agentId, error)
  const scope = cachedHostScopeOf(hostId)
  if (!scope) return
  scope.useAgentsStore.setState((state) => {
    if (error === null) {
      if (!(agentId in state.taskErrors)) return state
      const next = { ...state.taskErrors }
      delete next[agentId]
      return { taskErrors: next }
    }
    return { taskErrors: { ...state.taskErrors, [agentId]: error } }
  })
}

function syncRemoteUpdated(hostId: string, agentId: AgentId): void {
  markHostAgentUpdated(hostId, agentId)
  const scope = cachedHostScopeOf(hostId)
  if (!scope) return
  scope.useAgentsStore.setState((state) => ({
    updated: { ...state.updated, [agentId]: true },
  }))
}

async function runRemoteAgentUpdate(
  hostId: string,
  agentId: AgentId,
  route: FleetHarnessRoute,
): Promise<void> {
  syncRemoteTaskError(hostId, agentId, null)
  try {
    await hostAt(hostId, route === 'cli' ? 'agents.updateCli' : 'agents.update', { agentId })
    const status = agentsOn(useAgentsStore.getState(), hostId).byId[agentId]
    if (status && !status.task && (route === 'cli' ? !status.cli?.update : !status.update)) {
      syncRemoteUpdated(hostId, agentId)
    }
  } catch (error) {
    const status = agentsOn(useAgentsStore.getState(), hostId).byId[agentId]
    if (status?.task?.state !== 'failed') {
      syncRemoteTaskError(hostId, agentId, { kind: 'update', message: errorMessage(error) })
    }
  }
}

async function run(target: FleetHarnessTarget): Promise<void> {
  const { hostId, agentId } = target
  const key = fleetHarnessKey(hostId, agentId)
  const forced = forcedRuns.delete(key)

  if (!isTargetHostOnline(hostId)) {
    // Host disconnected before its turn: leave it cleanly out of the active batch.
    setFleetBatch((batch) => batch.filter((entry) => entry.key !== key))
    retries.delete(key)
    return
  }

  // Before touching a remote host whose session list has not loaded yet, read its live sessions so
  // we never interrupt active sessions blindly.
  if (hostId !== null && !forced && !hostListed(hostId)) {
    try {
      await refreshHostSessions(hostId)
    } catch (error) {
      syncRemoteTaskError(hostId, agentId, { kind: 'update', message: errorMessage(error) })
      settleBatchEntry(hostId, agentId)
      return
    }
    if (!isTargetHostOnline(hostId)) {
      setFleetBatch((batch) => batch.filter((entry) => entry.key !== key))
      retries.delete(key)
      return
    }
    if (runningSessions(agentId, hostId).length > 0) {
      queue.holdWaiting(hostId, agentId)
      return
    }
  }

  const agents = useAgentsStore.getState()
  const status = agentsOn(agents, hostId).byId[agentId]
  const offer = status ? updateOffer(status) : null
  const route = retries.get(key) ?? (offer ? offerRoute(offer) : null)
  retries.delete(key)

  // Gone by its turn, as when it installed another way meanwhile.
  if (route) {
    if (hostId === null) {
      await (route === 'cli' ? agents.updateCli(agentId) : agents.update(agentId))
    } else {
      await runRemoteAgentUpdate(hostId, agentId, route)
    }
  }
  settleBatchEntry(hostId, agentId)
}

/**
 * Records how an update of the batch ended. One still on offer at the same version was stopped,
 * so it leaves the batch and is on offer again.
 */
function settleBatchEntry(hostId: string | null, agentId: AgentId): void {
  const key = fleetHarnessKey(hostId, agentId)
  const state = useAgentsStore.getState()
  const status = agentsOn(state, hostId).byId[agentId]
  const taskError =
    hostId === null ? state.taskErrors[agentId] : state.hostsTaskErrors[hostId]?.[agentId]
  const failed =
    (status?.task?.kind === 'update' && status.task.state === 'failed') ||
    taskError?.kind === 'update'
  const offer = status ? updateOffer(status) : null
  setFleetBatch((batch) => {
    const entry = batch.find((e) => e.key === key)
    if (!entry) return batch
    if (!failed && offer?.to === entry.to) return batch.filter((e) => e !== entry)
    return batch.map((e) => (e === entry ? { ...e, ended: failed ? 'failed' : 'updated' } : e))
  })
}

function localIdsFromKeys(keys: readonly string[]): AgentId[] {
  const out: AgentId[] = []
  for (const key of keys) {
    const parsed = parseFleetHarnessKey(key)
    if (parsed && parsed.hostId === null) out.push(parsed.agentId)
  }
  return out
}

const queue = new MultiHostHarnessQueue({
  run,
  // O(1) lookup from the incrementally maintained per-host harness session index.
  busy: (hostId, agentId) => {
    const harness = harnessOf(agentId)
    return (
      hostHarnessCounts(useSessionsStore.getState().byId, hostId).find(
        (c) => c.harnessId === harness,
      )?.running ?? 0
    )
  },
  isOnline: isTargetHostOnline,
  watch: (onChange) =>
    useSessionsStore.subscribe((state, previous) => {
      if (state.byId !== previous.byId) onChange()
    }),
  changed: ({ waiting, queued, installing }) => {
    const localInstalling = localIdsFromKeys(installing)[0] ?? null
    useUpdatesStore.setState({
      harnessWaiting: localIdsFromKeys(waiting),
      harnessQueued: localIdsFromKeys(queued),
      harnessInstalling: localInstalling,
      fleetHarnessWaiting: waiting,
      fleetHarnessQueued: queued,
      fleetHarnessInstalling: installing,
    })
  },
})

/**
 * Updates harnesses across one or more hosts (serialized per host, concurrent across hosts),
 * waiting for each `(hostId, harnessId)`'s running sessions to finish before running.
 */
export function updateFleetHarnesses(targets: readonly FleetHarnessTarget[]): void {
  const agents = useAgentsStore.getState()
  const eligible: FleetHarnessTarget[] = []
  const seen = new Set<string>()
  for (const target of targets) {
    const key = fleetHarnessKey(target.hostId, target.agentId)
    if (seen.has(key)) continue
    seen.add(key)
    if (!isTargetHostOnline(target.hostId)) continue
    eligible.push(target)
  }
  if (eligible.length === 0) return

  setFleetBatch((batch) => {
    const next = batch.some((e) => e.ended === null) ? [...batch] : []
    for (const { hostId, agentId } of eligible) {
      const key = fleetHarnessKey(hostId, agentId)
      const status = agentsOn(agents, hostId).byId[agentId]
      const offer = status ? updateOffer(status) : null
      const at = next.findIndex((e) => e.key === key)
      const entry: FleetHarnessBatchEntry | null = offer
        ? {
            key,
            hostId,
            hostName: hostLabelOf(hostId),
            agentId,
            harnessId: harnessOf(agentId),
            name: offer.name,
            from: offer.from,
            to: offer.to,
            command: offer.command,
            ended: null,
          }
        : at >= 0
          ? { ...next[at]!, ended: null }
          : null
      if (!entry) continue
      if (at >= 0) next[at] = entry
      else next.push(entry)
    }
    return next
  })
  queue.request(eligible)
}

/**
 * Updates the selected `(hostId, agentId)` harnesses once the user confirmed any self-managed CLI
 * update commands; Kettu-managed installs run without prompting. Returns true when started.
 */
export async function requestFleetHarnessUpdates(
  targets: readonly FleetHarnessTarget[],
): Promise<boolean> {
  const onlineTargets = targets.filter((target) => isTargetHostOnline(target.hostId))
  if (onlineTargets.length === 0) return false
  if (!(await confirmCommands(programCommandsForTargets(onlineTargets)))) return false
  updateFleetHarnesses(onlineTargets)
  return true
}

/** Updates local harnesses, preserving the existing single-host API. */
export function updateHarnesses(agentIds: readonly AgentId[]): void {
  updateFleetHarnesses(agentIds.map((agentId) => ({ hostId: null, agentId })))
}

/** Prompts for local self-managed CLI commands if any, then updates local harnesses. */
export async function requestHarnessUpdates(agentIds: readonly AgentId[]): Promise<void> {
  await requestFleetHarnessUpdates(agentIds.map((agentId) => ({ hostId: null, agentId })))
}

/** Clears the fleet harness batch once settled. */
export function endFleetHarnessBatch(): void {
  setFleetBatch(() => [])
}

/** Clears the local harness batch once settled (leaving active remote batches untouched). */
export function endHarnessBatch(): void {
  setFleetBatch((batch) => batch.filter((entry) => entry.hostId !== null))
}

/** Stops all active/queued/waiting harness updates (for one host if given, else across all hosts). */
export function stopFleetHarnessBatch(hostId?: string | null): void {
  const { fleetHarnessWaiting, fleetHarnessInstalling } = useUpdatesStore.getState()
  const agents = useAgentsStore.getState()
  const remoteHosts = useHostsStore.getState().status?.hosts ?? []
  const hosts: CancellableHarnessHostInput[] = [
    {
      hostId: null,
      online: true,
      statuses: statusesOf(agents),
    },
    ...remoteHosts.map((host) => ({
      hostId: host.id,
      online: host.connection.state === 'online',
      statuses: statusesOf(agents.hosts[host.id]),
    })),
  ]
  const targets = collectCancellableHarnessTargets({
    installing: fleetHarnessInstalling,
    hosts,
    hostId,
  })
  for (const key of fleetHarnessWaiting) {
    const parsed = parseFleetHarnessKey(key)
    if (!parsed) continue
    if (hostId !== undefined && parsed.hostId !== hostId) continue
    queue.forget(parsed.hostId, parsed.agentId)
  }
  queue.clear(hostId)
  if (hostId !== undefined) {
    setFleetBatch((batch) => batch.filter((entry) => entry.hostId !== hostId))
  } else {
    endFleetHarnessBatch()
  }
  for (const target of targets) {
    void cancelHostAgentTask(target.hostId, target.agentId)
  }
}

/** Stops the local harness batch. */
export function stopHarnessBatch(): void {
  stopFleetHarnessBatch(null)
}

/** Drops queued/waiting harness updates for a remote host that disconnected. */
export function fleetHarnessHostClosed(hostId: string): void {
  queue.dropHost(hostId)
  for (const key of [...retries.keys()]) {
    const parsed = parseFleetHarnessKey(key)
    if (parsed?.hostId === hostId) retries.delete(key)
  }
  for (const key of [...forcedRuns]) {
    const parsed = parseFleetHarnessKey(key)
    if (parsed?.hostId === hostId) forcedRuns.delete(key)
  }
  for (const key of [...cancellingTasks.keys()]) {
    const parsed = parseFleetHarnessKey(key)
    if (parsed?.hostId === hostId) cancellingTasks.delete(key)
  }
  setFleetBatch((batch) => batch.filter((entry) => entry.hostId !== hostId || entry.ended !== null))
}

/** Retries a failed harness update on `hostId` using the route it ran. */
export function retryFleetHarnessUpdate(
  hostId: string | null,
  agentId: AgentId,
  route: FleetHarnessRoute,
): void {
  if (!isTargetHostOnline(hostId)) return
  retries.set(fleetHarnessKey(hostId, agentId), route)
  updateFleetHarnesses([{ hostId, agentId }])
}

/** Retries a failed local harness update. */
export function retryHarnessUpdate(agentId: AgentId, route: AgentUpdateRoute): void {
  retryFleetHarnessUpdate(null, agentId, route)
}

/** Stops the harness's running sessions on `hostId`, then updates it immediately. */
export async function updateFleetHarnessNow(
  hostId: string | null,
  agentId: AgentId,
): Promise<void> {
  if (!isTargetHostOnline(hostId)) return
  const key = fleetHarnessKey(hostId, agentId)
  await Promise.all(
    runningSessions(agentId, hostId).map((s) =>
      hostAt(hostId, 'sessions.cancel', { sessionId: s.id }).catch((error: unknown) =>
        console.warn(`Could not stop a session: ${errorMessage(error)}`),
      ),
    ),
  )
  forcedRuns.add(key)
  queue.request([{ hostId, agentId }], { now: true })
}

/** Stops the local harness's running sessions, then updates it immediately. */
export async function updateHarnessNow(agentId: AgentId): Promise<void> {
  await updateFleetHarnessNow(null, agentId)
}

/** Stops waiting for a harness update on `hostId`, returning it to the offer list. */
export function forgetFleetHarnessUpdate(hostId: string | null, agentId: AgentId): void {
  const key = fleetHarnessKey(hostId, agentId)
  forcedRuns.delete(key)
  queue.forget(hostId, agentId)
  setFleetBatch((batch) => batch.filter((e) => e.key !== key))
}

/** Stops waiting for a local harness update. */
export function forgetHarnessUpdate(agentId: AgentId): void {
  forgetFleetHarnessUpdate(null, agentId)
}

function cancelHostAgentTask(hostId: string | null, agentId: AgentId): Promise<void> {
  if (hostId !== null) {
    syncRemoteTaskError(hostId, agentId, null)
    if (!isTargetHostOnline(hostId)) return Promise.resolve()
  }
  const key = fleetHarnessKey(hostId, harnessOf(agentId))
  const existing = cancellingTasks.get(key)
  if (existing) return existing

  let run: Promise<void>
  try {
    run =
      hostId === null
        ? useAgentsStore.getState().cancelTask(agentId)
        : hostAt(hostId, 'agents.cancelTask', { agentId }).catch((error: unknown) =>
            console.warn(`Could not cancel the remote task: ${errorMessage(error)}`),
          )
  } catch (error: unknown) {
    console.warn(`Could not cancel the remote task: ${errorMessage(error)}`)
    return Promise.resolve()
  }

  const pending = run.finally(() => {
    if (cancellingTasks.get(key) === pending) cancellingTasks.delete(key)
  })
  cancellingTasks.set(key, pending)
  return pending
}

/** Stops an installing harness update on `hostId` and drops those queued behind it on that host. */
export function stopFleetHarnessUpdate(hostId: string | null, agentId: AgentId): void {
  queue.clear(hostId)
  void cancelHostAgentTask(hostId, agentId)
}

/** Stops the local harness update installing and drops queued local updates. */
export function stopHarnessUpdate(agentId: AgentId): void {
  stopFleetHarnessUpdate(null, agentId)
}

/** Closes a failed harness update on `hostId` and clears its failed task state. */
export function closeFleetHarnessFailure(hostId: string | null, agentId: AgentId): void {
  const key = fleetHarnessKey(hostId, agentId)
  setFleetBatch((batch) => batch.filter((entry) => entry.key !== key))
  void cancelHostAgentTask(hostId, agentId)
}

/** Closes a failed local update's card, ending the local batch it failed in. */
export function closeHarnessFailure(agentId: AgentId): void {
  endHarnessBatch()
  void cancelHostAgentTask(null, agentId)
}

/** Closes a failed harness update on `hostId` and skips its current version so attention clears. */
export function skipFailedFleetHarness(hostId: string | null, agentId: AgentId): void {
  closeFleetHarnessFailure(hostId, agentId)
  skipFleetHarnessUpdates([{ hostId, agentId }])
}

/** Hides the harnesses' updates on their respective hosts until a newer version is released. */
export function skipFleetHarnessUpdates(targets: readonly FleetHarnessTarget[]): void {
  const keys = new Set(targets.map((t) => fleetHarnessKey(t.hostId, t.agentId)))
  setFleetBatch((batch) => batch.filter((e) => !keys.has(e.key)))
  for (const { hostId, agentId } of targets) {
    queue.forget(hostId, agentId)
    if (!isTargetHostOnline(hostId)) continue
    void hostAt(hostId, 'agents.skipUpdate', { agentId }).catch((error: unknown) =>
      console.warn(`Could not skip the agent update: ${errorMessage(error)}`),
    )
  }
}

/** Hides local harnesses' updates until a newer version. */
export function skipHarnessUpdates(agentIds: readonly AgentId[]): void {
  skipFleetHarnessUpdates(agentIds.map((agentId) => ({ hostId: null, agentId })))
}

/** Offers a skipped update again on `hostId`. */
export function unskipFleetHarnessUpdate(hostId: string | null, agentId: AgentId): void {
  if (!isTargetHostOnline(hostId)) return
  void hostAt(hostId, 'agents.unskipUpdate', { agentId }).catch((error: unknown) =>
    console.warn(`Could not offer the agent update again: ${errorMessage(error)}`),
  )
}

/** Offers a skipped local update again. */
export function unskipHarnessUpdate(agentId: AgentId): void {
  unskipFleetHarnessUpdate(null, agentId)
}
