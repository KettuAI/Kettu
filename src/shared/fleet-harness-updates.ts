// Pure multi-host harness update aggregation, deduplication, cross-host version drift detection,
// and per-host serialized / cross-host parallel idle-aware queue orchestration.

import type { AgentCliManual, AgentStatus, AgentTask } from './agent-host'
import { updateAgents, updateOffer, type AgentUpdateOffer } from './agent-update-offer'
import { browserExtensionDismissId } from './browser-extension-updates'
import type { Platform } from './platform'
import { harnessOf, isDefaultAgent, type AgentId, type HarnessId } from './thread'
import {
  fleetClientProgressWeight,
  isActionableManualSkipReason,
  isTrackedFleetClientNode,
  type FleetNodeSnapshot,
  type FleetOverallPhase,
  type FleetSummary,
} from './fleet-updates'

export const FLEET_HARNESS_SELF_KEY = '__self__'

export type FleetHarnessRoute = 'cli' | 'package'

export type FleetHarnessPhase =
  'available' | 'manual' | 'waiting' | 'queued' | 'installing' | 'updated' | 'failed' | 'skipped'

export interface FleetHarnessTarget {
  hostId: string | null
  agentId: AgentId
}

export type HarnessListUpdateAction =
  { kind: 'cli'; target: FleetHarnessTarget } | { kind: 'package'; harnessId: HarnessId }

/**
 * Resolves what clicking the end-of-row "Update" button in Settings › Harnesses should start.
 * User-installed CLIs (`status.cli.update`) always go through the command-confirmation and update
 * queue for `hostId`; Kettu-managed packages (`status.update`) keep direct package updates.
 */
export function resolveHarnessListUpdateAction(
  status: Pick<AgentStatus, 'id' | 'harnessId' | 'cli' | 'update'>,
  hostId: string | null,
): HarnessListUpdateAction | null {
  if (status.cli?.update) {
    return { kind: 'cli', target: { hostId, agentId: status.id } }
  }
  if (status.update) {
    return { kind: 'package', harnessId: status.harnessId }
  }
  return null
}

export interface FleetHarnessTaskError {
  kind: AgentTask['kind']
  message: string
}

export interface FleetHarnessHostInput {
  hostId: string | null
  hostName: string
  platform: Platform
  isSelf: boolean
  online: boolean
  statuses: readonly AgentStatus[]
  taskErrors?: Partial<Record<AgentId, FleetHarnessTaskError>>
  runningByHarness?: Partial<Record<HarnessId, number>>
  totalByHarness?: Partial<Record<HarnessId, number>>
}

export interface FleetHarnessBatchEntry {
  key: string
  hostId: string | null
  hostName: string
  agentId: AgentId
  harnessId: HarnessId
  name: string
  from: string | null
  to: string
  command: string | null
  ended: 'updated' | 'failed' | null
}

export interface FleetHarnessFailure {
  key: string
  hostId: string | null
  hostName: string
  agentId: AgentId
  harnessId: HarnessId
  name: string
  error: string
  retry: FleetHarnessRoute
  command: string | null
  output: string[]
}

export interface FleetHarnessItem {
  key: string
  hostId: string | null
  hostName: string
  platform: Platform
  isSelf: boolean
  agentId: AgentId
  harnessId: HarnessId
  name: string
  from: string | null
  to: string
  versions: string
  offer: AgentUpdateOffer | null
  route: FleetHarnessRoute | null
  command: string | null
  requiresConfirm: boolean
  phase: FleetHarnessPhase
  /** Why a `manual` one has no update command; absent for the others and from older hosts. */
  manual?: AgentCliManual
  running: number
  agents: number
  skipped: boolean
  canTrigger: boolean
  output: string[]
  failure: FleetHarnessFailure | null
  inBatch: boolean
}

export interface FleetHarnessHostGroup {
  hostId: string | null
  hostName: string
  platform: Platform
  isSelf: boolean
  items: FleetHarnessItem[]
  triggerableCount: number
  activeCount: number
  waitingCount: number
  failedCount: number
  manualCount: number
  updatedCount: number
}

export interface FleetHarnessSummary {
  items: FleetHarnessItem[]
  groups: FleetHarnessHostGroup[]
  triggerableItems: FleetHarnessItem[]
  hasRemoteItems: boolean
  hasRemoteActionable: boolean
  hasActiveBatch: boolean
  hasInstallingOrQueued: boolean
  installingHosts: string[]
  versionSkewHarnesses: HarnessId[]
  fingerprint: string | null
  counts: {
    total: number
    triggerable: number
    remoteTriggerable: number
    confirmRequired: number
    manual: number
    installing: number
    queued: number
    waiting: number
    updated: number
    failed: number
    skipped: number
  }
}

export interface FleetHarnessSummaryInput {
  hosts: readonly FleetHarnessHostInput[]
  waiting: readonly string[]
  queued: readonly string[]
  installing: readonly string[]
  batch: readonly FleetHarnessBatchEntry[]
}

export interface FleetProgramCommand {
  hostId: string | null
  hostName: string | null
  agentId: AgentId
  name: string
  command: string
}

export interface FleetCombinedView {
  shouldShowSidebar: boolean
  shouldShowSettingsCard: boolean
  overallPhase: FleetOverallPhase
  progressPercent: number
  dismissKey: string | null
  /** Stable per-task/per-offer IDs active in this view, used for subset-based anti-bounce dismissal. */
  activeDismissIds: string[]
  hasRemoteParticipation: boolean
  totalTriggerable: number
  totalFailed: number
  totalAttention: number
  totalActive: number
  totalWaiting: number
  totalUpdated: number
  totalScope: number
}

export type FleetCardPhase = 'available' | 'updating' | 'attention' | 'done'

export interface FleetCardGroups {
  /** Kettu client nodes to list in the Kettu group (actionable, active, manual-trailing, or unchecked). */
  kettuNodes: FleetNodeSnapshot[]
  /** Triggerable Kettu client nodes eligible for group-level "Update all Kettu". */
  kettuTriggerableNodes: FleetNodeSnapshot[]
  /** Non-skipped harness items across this computer and online remote hosts. */
  harnessItems: FleetHarnessItem[]
  /** Harness versions skipped on their own computers: listed apart, and never counted as updates. */
  skippedHarnessItems: FleetHarnessItem[]
  /** Triggerable harness items eligible for group-level "Update all Harnesses". */
  harnessTriggerableItems: FleetHarnessItem[]
  /** Whether the card header should show the top "Update all" button. */
  showTopUpdateAll: boolean
  /** Whether the card header should show the "Check for updates" button (always visible). */
  showCheckUpdates: boolean
}

export interface FleetSidebarSurfaceInput {
  shouldShowSidebar: boolean
  viewState: FleetCardPhase
  taskCount: number
  programCount: number
  totalUpdated: number
  dismissed: boolean
}

export const FLEET_UPDATE_ROW = 'fleet-update'

/** Stable anchor ID for a specific pending task row in Settings › Updates. */
export function fleetTaskRowId(taskId: string): string {
  return `fleet-task:${taskId}`
}

/** Stable anchor ID for a specific computer row in Settings › Updates. */
export function fleetNodeRowId(hostId: string | null): string {
  return `fleet-node:${fleetHarnessHostKey(hostId)}`
}

/**
 * Stable anchor ID for a specific host's harness row in Settings › Updates, the same one whichever
 * of the harness's agents names it.
 */
export function fleetHarnessRowId(hostId: string | null, agentId: AgentId): string {
  return `fleet-harness:${fleetHarnessHostKey(hostId)}:${harnessOf(agentId)}`
}

/** Stable dismissal key for a Kettu client update or attention state, immune to requestId/error churn. */
export function fleetClientDismissId(hostId: string | null, version: string | null): string {
  return `client:${fleetHarnessHostKey(hostId)}:${version ?? ''}`
}

/** Stable dismissal key for a harness update or attention state on a given host. */
export function fleetHarnessDismissId(
  hostId: string | null,
  agentId: AgentId,
  version: string,
): string {
  return `harness:${fleetHarnessHostKey(hostId)}:${harnessOf(agentId)}:${version}`
}

/**
 * Whether every active local sidebar update item is already covered by `dismissedTaskIds`,
 * suppressing the fallback single-host UpdateCardView after dismissing the fleet card.
 */
export function isLocalUpdateDismissed(
  localDismissIds: readonly string[],
  dismissedTaskIds: readonly string[],
): boolean {
  if (localDismissIds.length === 0 || dismissedTaskIds.length === 0) return false
  const dismissed = new Set(dismissedTaskIds)
  return localDismissIds.every((id) => dismissed.has(id))
}

/** Settings navigation target that opens the global Settings › Updates section. */
export const FLEET_UPDATE_SETTINGS_TARGET = {
  hostId: null as string | null,
  section: 'updates' as const,
  item: null as string | null,
  row: FLEET_UPDATE_ROW,
} as const

export interface FleetUpdatesNavigationTarget {
  hostId: null
  section: 'updates'
  item: null
  row: string
  /** True when navigation switches Settings back from a paired remote host scope to local. */
  resetHostScope: boolean
}

/**
 * Resolves the Settings navigation target when jumping from the sidebar update card, popover,
 * or another Settings page. Opens the global `Settings › Updates` section and focuses `focusRow`.
 */
export function resolveFleetUpdatesNavigation(
  currentHostId: string | null = null,
  focusRow: string = FLEET_UPDATE_ROW,
): FleetUpdatesNavigationTarget {
  return {
    hostId: null,
    section: 'updates',
    item: null,
    row: focusRow,
    resetHostScope: currentHostId !== null,
  }
}

export interface FleetPopoverSections<TTask = unknown, TProgram = unknown> {
  showTasks: boolean
  tasks: readonly TTask[]
  showPrograms: boolean
  programs: readonly TProgram[]
  showDividerBetween: boolean
  hasContent: boolean
  showViewAll: boolean
  showUpdateAll: boolean
  showRestartSelf: boolean
}

/**
 * Derives what sections and footer actions `FleetReviewPopover` renders so pending attention tasks
 * are always displayed (even when `programs` is empty) and top-level batch actions stay accessible.
 */
export function deriveFleetPopoverSections<TTask, TProgram>(input: {
  viewState: FleetCardPhase
  tasks: readonly TTask[]
  programs: readonly TProgram[]
  canUpdateAll: boolean
  onlyRestartSelf: boolean
}): FleetPopoverSections<TTask, TProgram> {
  const showTasks = input.tasks.length > 0
  const showPrograms = input.programs.length > 0
  return {
    showTasks,
    tasks: input.tasks,
    showPrograms,
    programs: input.programs,
    showDividerBetween: showTasks && showPrograms,
    hasContent: showTasks || showPrograms,
    showViewAll: input.viewState === 'attention' && !input.onlyRestartSelf,
    showUpdateAll: !input.onlyRestartSelf && input.canUpdateAll && input.viewState !== 'updating',
    showRestartSelf: input.onlyRestartSelf,
  }
}

/**
 * Splits fleet updates into distinct Kettu client and Agent Harness groups for Settings cards,
 * keeping per-computer updates, group-level batch triggers, permanent Check for updates, and
 * non-suppressed top "Update all" visibility whenever automatic updates remain eligible.
 */
export function deriveFleetCardGroups(
  clients: FleetSummary,
  harnesses: FleetHarnessSummary,
  options: { cardState: FleetCardPhase; canUpdateAll: boolean },
): FleetCardGroups {
  const kettuNodes = clients.nodes.filter((node) => {
    if (node.inPrimaryList) return true
    if (node.phase === 'unknown') return true
    if (
      (isActionableManualSkipReason(node.skipReason) ||
        node.skipReason === 'development' ||
        node.skipReason === 'package_manager') &&
      Boolean(node.targetVersion)
    ) {
      return true
    }
    return false
  })
  const kettuTriggerableNodes = kettuNodes.filter((node) => node.canTrigger)
  const harnessItems = harnesses.items.filter((item) => !item.skipped)
  const skippedHarnessItems = harnesses.items.filter((item) => item.skipped)
  const harnessTriggerableItems = harnesses.triggerableItems

  return {
    kettuNodes,
    kettuTriggerableNodes,
    harnessItems,
    skippedHarnessItems,
    harnessTriggerableItems,
    showTopUpdateAll: options.canUpdateAll && options.cardState !== 'updating',
    showCheckUpdates: true,
  }
}

/**
 * Whether FleetSidebarCard should mount its ProtectedSurface wrapper in the sidebar footer.
 * Returns false once dismissed or once all pending tasks clear out with no completed batch to
 * announce, so ProtectedSurface unmounts completely and releases its reserved footer height.
 */
export function shouldMountFleetSidebarSurface(input: FleetSidebarSurfaceInput): boolean {
  if (input.dismissed || !input.shouldShowSidebar) return false
  if (input.viewState === 'attention') return input.taskCount > 0
  if (input.viewState === 'done') return input.totalUpdated > 0
  if (input.viewState === 'available') return input.programCount > 0
  return true
}

/** Stable string key for a host (null maps to `__self__`). */
export function fleetHarnessHostKey(hostId: string | null): string {
  return hostId ?? FLEET_HARNESS_SELF_KEY
}

/** Stable composite key uniquely identifying one harness on one host. */
export function fleetHarnessKey(hostId: string | null, agentId: AgentId): string {
  return `${fleetHarnessHostKey(hostId)}\0${agentId}`
}

/** Parses a composite key produced by `fleetHarnessKey`. */
export function parseFleetHarnessKey(key: string): FleetHarnessTarget | null {
  const sep = key.indexOf('\0')
  if (sep <= 0 || sep === key.length - 1) return null
  const rawHost = key.slice(0, sep)
  const agentId = key.slice(sep + 1) as AgentId
  return {
    hostId: rawHost === FLEET_HARNESS_SELF_KEY ? null : rawHost,
    agentId,
  }
}

/** Formats "2.4.1 → 2.5.0", naming the package first when the versions are its own. */
export function fleetHarnessVersionsText(
  from: string | null,
  to: string,
  pkg?: { name: string; versions: boolean } | null,
): string {
  if (!from) return to
  const start = pkg?.versions ? `${pkg.name} ${from}` : from
  return `${start} → ${to}`
}

/** Deduplicates self-managed CLI update commands per `(hostId, command)` while keeping host order. */
export function collectFleetProgramCommands(
  entries: readonly {
    hostId: string | null
    hostName: string | null
    agentId: AgentId
    name: string
    command: string | null
  }[],
): FleetProgramCommand[] {
  const seen = new Set<string>()
  const result: FleetProgramCommand[] = []
  for (const entry of entries) {
    if (!entry.command) continue
    const dedupeKey = `${fleetHarnessHostKey(entry.hostId)}\0${entry.command}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push({
      hostId: entry.hostId,
      hostName: entry.hostName,
      agentId: entry.agentId,
      name: entry.name,
      command: entry.command,
    })
  }
  return result
}

function installedVersionOf(status: AgentStatus): string | null {
  if (
    status.uninstalled ||
    status.state === 'not-installed' ||
    status.state === 'node-missing' ||
    status.state === 'node-outdated'
  ) {
    return null
  }
  const raw =
    status.cli?.installed?.version ??
    status.release?.version ??
    status.version ??
    status.package?.version ??
    null
  const trimmed = raw?.trim().replace(/^v/i, '') ?? ''
  return trimmed.length > 0 ? trimmed : null
}

function failureOfStatus(
  hostId: string | null,
  hostName: string,
  status: AgentStatus,
  taskError: FleetHarnessTaskError | undefined,
): FleetHarnessFailure | null {
  const key = fleetHarnessKey(hostId, status.id)
  const { task } = status
  if (task?.kind === 'update' && task.state === 'failed') {
    return {
      key,
      hostId,
      hostName,
      agentId: status.id,
      harnessId: status.harnessId,
      name: status.harnessName,
      error: task.error ?? task.command,
      retry: task.method ? 'cli' : 'package',
      command: task.command,
      output: task.progress,
    }
  }
  if (!task && taskError?.kind === 'update') {
    return {
      key,
      hostId,
      hostName,
      agentId: status.id,
      harnessId: status.harnessId,
      name: status.harnessName,
      error: taskError.message,
      retry: status.cli?.update ? 'cli' : 'package',
      command: null,
      output: [],
    }
  }
  return null
}

/**
 * Aggregates updatable, active, failed, waiting, manual-only, and completed harness updates
 * across this computer and all currently online paired remote hosts.
 *
 * Offline or unauthenticated remote hosts are strictly excluded from offers and active triggers
 * so Fleet Updates never attempts remote updates against unreachable computers.
 */
export function deriveFleetHarnessSummary(input: FleetHarnessSummaryInput): FleetHarnessSummary {
  const waitingSet = new Set(input.waiting)
  const queuedSet = new Set(input.queued)
  const installingSet = new Set(input.installing)
  const batchByKey = new Map<string, FleetHarnessBatchEntry>()
  for (const entry of input.batch) {
    batchByKey.set(entry.key, entry)
  }

  // Sort self first, then remote hosts alphabetically by display name (with stable id tie-break).
  const orderedHosts = [...input.hosts].sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
    const byName = a.hostName.localeCompare(b.hostName)
    if (byName !== 0) return byName
    return fleetHarnessHostKey(a.hostId).localeCompare(fleetHarnessHostKey(b.hostId))
  })

  // Deduplicate hosts by hostId while preserving order.
  const seenHosts = new Set<string>()
  const onlineHosts: FleetHarnessHostInput[] = []
  for (const host of orderedHosts) {
    const hKey = fleetHarnessHostKey(host.hostId)
    if (seenHosts.has(hKey)) continue
    seenHosts.add(hKey)
    if (!host.isSelf && !host.online) continue
    onlineHosts.push(host)
  }

  // Track installed versions per harness across online hosts to detect cross-host version skew.
  const versionsByHarness = new Map<HarnessId, Set<string>>()

  const items: FleetHarnessItem[] = []
  const groups: FleetHarnessHostGroup[] = []

  for (const host of onlineHosts) {
    const hostItems: FleetHarnessItem[] = []
    const versionByHarness = new Map<HarnessId, string>()
    const seenAgentIds = new Set<AgentId>()
    const visibleAgentsByHarness = new Map<HarnessId, number>()

    for (const status of host.statuses) {
      if (status.registered === false) continue
      if (seenAgentIds.has(status.id)) continue
      seenAgentIds.add(status.id)
      if (!status.hidden) {
        visibleAgentsByHarness.set(
          status.harnessId,
          (visibleAgentsByHarness.get(status.harnessId) ?? 0) + 1,
        )
      }
      const installedVersion = installedVersionOf(status)
      if (installedVersion && (status.isDefault || !versionByHarness.has(status.harnessId))) {
        versionByHarness.set(status.harnessId, installedVersion)
      }
    }
    for (const [harnessId, version] of versionByHarness) {
      const versions = versionsByHarness.get(harnessId) ?? new Set()
      versionsByHarness.set(harnessId, versions.add(version))
    }

    const listed = updateAgents(host.statuses, ({ id }) => {
      const key = fleetHarnessKey(host.hostId, id)
      return installingSet.has(key) || waitingSet.has(key) || queuedSet.has(key)
    })
    const listedHarnesses = new Set(listed.map((status) => status.harnessId))
    for (const status of listed) {
      const key = fleetHarnessKey(host.hostId, status.id)
      const batchEntry = batchByKey.get(key) ?? null
      const offer = updateOffer(status)
      const manualNewer = !offer ? (status.cli?.newerVersion ?? null) : null
      const task = status.task
      const runningTask = task?.kind === 'update' && task.state === 'running'
      const failure = failureOfStatus(
        host.hostId,
        host.hostName,
        status,
        host.taskErrors?.[status.id],
      )
      const isInstalling = runningTask || installingSet.has(key)
      const isWaiting = !isInstalling && waitingSet.has(key)
      const isQueued = !isInstalling && !isWaiting && queuedSet.has(key)
      const isFailed =
        !isInstalling &&
        !isWaiting &&
        !isQueued &&
        (failure !== null || batchEntry?.ended === 'failed')
      const isUpdated =
        !isInstalling &&
        !isWaiting &&
        !isQueued &&
        !isFailed &&
        batchEntry?.ended === 'updated' &&
        (!offer || offer.to !== batchEntry.to)

      if (
        !isInstalling &&
        !isWaiting &&
        !isQueued &&
        !isFailed &&
        !isUpdated &&
        !offer &&
        !manualNewer
      ) {
        continue
      }

      let phase: FleetHarnessPhase
      if (isInstalling) phase = 'installing'
      else if (isWaiting) phase = 'waiting'
      else if (isQueued) phase = 'queued'
      else if (isFailed) phase = 'failed'
      else if (isUpdated) phase = 'updated'
      else if (status.updateSkipped) phase = 'skipped'
      else if (offer) phase = 'available'
      else phase = 'manual'

      const from = offer
        ? offer.from
        : manualNewer
          ? (status.cli?.installed?.version ?? status.version ?? null)
          : (batchEntry?.from ?? installedVersionOf(status))
      const to = offer ? offer.to : (manualNewer ?? batchEntry?.to ?? '')
      const versions = offer
        ? fleetHarnessVersionsText(offer.from, offer.to, offer.package)
        : fleetHarnessVersionsText(from, to)
      const command = offer?.command ?? batchEntry?.command ?? null
      const route: FleetHarnessRoute | null = offer
        ? offer.command === null
          ? 'package'
          : 'cli'
        : (failure?.retry ?? (batchEntry ? (batchEntry.command ? 'cli' : 'package') : null))
      const running = host.runningByHarness?.[status.harnessId] ?? 0
      const agents = visibleAgentsByHarness.get(status.harnessId) ?? 0
      const resolvedFailure: FleetHarnessFailure | null =
        phase === 'failed'
          ? (failure ?? {
              key,
              hostId: host.hostId,
              hostName: host.hostName,
              agentId: status.id,
              harnessId: status.harnessId,
              name: status.harnessName,
              error: 'Update failed',
              retry: route ?? 'package',
              command,
              output: [],
            })
          : null

      hostItems.push({
        key,
        hostId: host.hostId,
        hostName: host.hostName,
        platform: host.platform,
        isSelf: host.isSelf,
        agentId: status.id,
        harnessId: status.harnessId,
        name: status.harnessName,
        from,
        to,
        versions,
        offer,
        route,
        command,
        requiresConfirm: command !== null,
        phase,
        ...(phase === 'manual' && status.cli?.manual ? { manual: status.cli.manual } : {}),
        running,
        agents,
        skipped: phase === 'skipped',
        canTrigger: phase === 'available',
        output: runningTask ? task.progress : (resolvedFailure?.output ?? []),
        failure: resolvedFailure,
        inBatch: batchEntry !== null,
      })
    }

    // Include batch entries whose agent reports nothing now (e.g. during reload), unless its harness
    // has a row already or the agent is there and its updates are not listed.
    for (const entry of input.batch) {
      if (fleetHarnessHostKey(entry.hostId) !== fleetHarnessHostKey(host.hostId)) continue
      if (hostItems.some((item) => item.harnessId === entry.harnessId)) continue
      if (seenAgentIds.has(entry.agentId) && !listedHarnesses.has(entry.harnessId)) continue
      const isInstalling = installingSet.has(entry.key)
      const isWaiting = !isInstalling && waitingSet.has(entry.key)
      const isQueued = !isInstalling && !isWaiting && queuedSet.has(entry.key)
      const phase: FleetHarnessPhase = isInstalling
        ? 'installing'
        : isWaiting
          ? 'waiting'
          : isQueued
            ? 'queued'
            : entry.ended === 'failed'
              ? 'failed'
              : entry.ended === 'updated'
                ? 'updated'
                : 'queued'
      const route: FleetHarnessRoute = entry.command ? 'cli' : 'package'
      hostItems.push({
        key: entry.key,
        hostId: entry.hostId,
        hostName: host.hostName,
        platform: host.platform,
        isSelf: host.isSelf,
        agentId: entry.agentId,
        harnessId: entry.harnessId,
        name: entry.name,
        from: entry.from,
        to: entry.to,
        versions: fleetHarnessVersionsText(entry.from, entry.to),
        offer: null,
        route,
        command: entry.command,
        requiresConfirm: entry.command !== null,
        phase,
        running: host.runningByHarness?.[entry.harnessId] ?? 0,
        agents: visibleAgentsByHarness.get(entry.harnessId) ?? 0,
        skipped: false,
        canTrigger: false,
        output: [],
        failure:
          phase === 'failed'
            ? {
                key: entry.key,
                hostId: entry.hostId,
                hostName: host.hostName,
                agentId: entry.agentId,
                harnessId: entry.harnessId,
                name: entry.name,
                error: 'Update failed',
                retry: route,
                command: entry.command,
                output: [],
              }
            : null,
        inBatch: true,
      })
    }

    if (hostItems.length === 0) continue

    // Sort harnesses within a host by usage frequency descending (stable for ties).
    const used = host.totalByHarness ?? {}
    hostItems.sort((a, b) => (used[b.harnessId] ?? 0) - (used[a.harnessId] ?? 0))

    items.push(...hostItems)
    groups.push({
      hostId: host.hostId,
      hostName: host.hostName,
      platform: host.platform,
      isSelf: host.isSelf,
      items: hostItems,
      triggerableCount: hostItems.filter((item) => item.canTrigger).length,
      activeCount: hostItems.filter(
        (item) => item.phase === 'installing' || item.phase === 'queued',
      ).length,
      waitingCount: hostItems.filter((item) => item.phase === 'waiting').length,
      failedCount: hostItems.filter((item) => item.phase === 'failed').length,
      manualCount: hostItems.filter((item) => item.phase === 'manual').length,
      updatedCount: hostItems.filter((item) => item.phase === 'updated').length,
    })
  }

  const triggerableItems = items.filter((item) => item.canTrigger)
  const installingHostsSet = new Set<string>()
  for (const item of items) {
    if (item.phase === 'installing' || item.phase === 'queued') {
      installingHostsSet.add(fleetHarnessHostKey(item.hostId))
    }
  }

  const versionSkewHarnesses: HarnessId[] = []
  for (const [harnessId, versions] of versionsByHarness) {
    if (versions.size > 1) versionSkewHarnesses.push(harnessId)
  }
  versionSkewHarnesses.sort()

  const offerTokens = items
    .filter((item) => item.phase === 'available' || item.phase === 'manual')
    .map((item) => `${item.key}=${item.to}`)
    .sort()
  const fingerprint = offerTokens.length > 0 ? offerTokens.join('|') : null

  const counts = {
    total: items.length,
    triggerable: triggerableItems.length,
    remoteTriggerable: triggerableItems.filter((item) => !item.isSelf).length,
    confirmRequired: triggerableItems.filter((item) => item.requiresConfirm).length,
    manual: items.filter((item) => item.phase === 'manual').length,
    installing: items.filter((item) => item.phase === 'installing').length,
    queued: items.filter((item) => item.phase === 'queued').length,
    waiting: items.filter((item) => item.phase === 'waiting').length,
    updated: items.filter((item) => item.phase === 'updated').length,
    failed: items.filter((item) => item.phase === 'failed').length,
    skipped: items.filter((item) => item.phase === 'skipped').length,
  }

  const hasRemoteItems = items.some((item) => !item.isSelf)
  const hasRemoteActionable = items.some((item) => !item.isSelf && item.phase !== 'skipped')
  const hasInstallingOrQueued = counts.installing > 0 || counts.queued > 0
  const hasActiveBatch =
    hasInstallingOrQueued || counts.waiting > 0 || items.some((item) => item.inBatch)

  return {
    items,
    groups,
    triggerableItems,
    hasRemoteItems,
    hasRemoteActionable,
    hasActiveBatch,
    hasInstallingOrQueued,
    installingHosts: [...installingHostsSet],
    versionSkewHarnesses,
    fingerprint,
    counts,
  }
}

/** Combines Kettu client fleet summary and cross-host harness summary into unified UI policy state. */
export function deriveFleetCombinedView(
  clients: FleetSummary,
  harnesses: FleetHarnessSummary,
  options: {
    dismissedKey: string | null
    dismissedTaskIds?: readonly string[]
    batchActive: boolean
    pendingConfirmKeys?: readonly string[]
    /** Optional active local offline browser extension update folded into fleet dismissal keys. */
    browserExtension?: { version: string; dismissed: boolean } | null
  },
): FleetCombinedView {
  const manualRemoteClients = clients.skippedNodes.filter(
    (node) => isActionableManualSkipReason(node.skipReason) && Boolean(node.targetVersion),
  )
  const hasRemoteClients =
    clients.primaryNodes.some((node) => !node.isSelf) ||
    manualRemoteClients.some((node) => !node.isSelf)
  const hasRemoteParticipation =
    hasRemoteClients || options.batchActive || harnesses.hasRemoteActionable

  const harnessByKey = new Map<string, FleetHarnessItem>()
  for (const item of harnesses.items) {
    harnessByKey.set(item.key, item)
  }
  const activePendingConfirmKeys = new Set<string>()
  for (const key of options.pendingConfirmKeys ?? []) {
    const item = harnessByKey.get(key)
    if (item && item.phase === 'available' && item.requiresConfirm) {
      activePendingConfirmKeys.add(item.key)
    }
  }

  const totalTriggerable = clients.counts.triggerable + harnesses.counts.triggerable
  const totalFailed = clients.counts.failed + harnesses.counts.failed
  const totalAttention = clients.counts.needsAttention + totalFailed + activePendingConfirmKeys.size
  const totalActive = clients.counts.active + harnesses.counts.installing + harnesses.counts.queued
  const totalWaiting = clients.counts.waitingIdle + harnesses.counts.waiting
  const totalUpdated = clients.counts.updated + harnesses.counts.updated

  const trackedClients = clients.primaryNodes.filter(isTrackedFleetClientNode)
  const trackedHarnesses = harnesses.items.filter(
    (item) =>
      item.inBatch ||
      item.phase === 'installing' ||
      item.phase === 'queued' ||
      item.phase === 'waiting' ||
      item.phase === 'failed' ||
      item.phase === 'updated',
  )
  const totalScope = trackedClients.length + trackedHarnesses.length

  let progressPercent = 0
  if (totalScope > 0) {
    const clientWeight = trackedClients.reduce(
      (acc, node) => acc + fleetClientProgressWeight(node),
      0,
    )
    const harnessWeight = trackedHarnesses.reduce((acc, item) => {
      switch (item.phase) {
        case 'updated':
          return acc + 100
        case 'installing':
          return acc + 50
        case 'waiting':
          return acc + 25
        case 'queued':
          return acc + 10
        default:
          return acc
      }
    }, 0)
    progressPercent = Math.round((clientWeight + harnessWeight) / totalScope)
  }

  const allHarnessesDone =
    trackedHarnesses.length > 0 &&
    trackedHarnesses.every((item) => item.phase === 'updated') &&
    totalTriggerable === 0
  const allClientsDone =
    clients.primaryNodes.length > 0 && clients.counts.updated === clients.primaryNodes.length

  let overallPhase: FleetOverallPhase = 'idle'
  if (clients.overallPhase === 'checking') {
    overallPhase = 'checking'
  } else if (totalAttention > 0 || clients.overallPhase === 'attention') {
    overallPhase = 'attention'
  } else if (clients.overallPhase === 'self_ready' && !harnesses.hasInstallingOrQueued) {
    overallPhase = 'self_ready'
  } else if (totalActive > 0 || totalWaiting > 0 || clients.overallPhase === 'running') {
    overallPhase = 'running'
  } else if (
    (allClientsDone || clients.primaryNodes.length === 0) &&
    (allHarnessesDone || trackedHarnesses.length === 0) &&
    totalUpdated > 0
  ) {
    overallPhase = 'done'
  } else if (
    totalTriggerable > 0 ||
    harnesses.counts.manual > 0 ||
    manualRemoteClients.length > 0
  ) {
    overallPhase = 'available'
  }

  // Collect strictly stable task/offer IDs (host + program + target version) without volatile
  // confirmation requestIds, transient error wording, or background polling phases.
  const activeDismissSet = new Set<string>()
  for (const node of clients.primaryNodes) {
    if (
      node.phase === 'available' ||
      node.phase === 'failed' ||
      node.phase === 'awaiting_confirmation' ||
      node.phase === 'awaiting_host' ||
      node.phase === 'ready_self_hold' ||
      node.phase === 'ready' ||
      (node.phase === 'restarting' && node.restartTimedOut)
    ) {
      activeDismissSet.add(
        fleetClientDismissId(
          node.id,
          node.targetVersion ?? clients.highestTargetVersion ?? node.currentVersion,
        ),
      )
    }
  }
  for (const node of clients.skippedNodes) {
    if (isActionableManualSkipReason(node.skipReason) && node.targetVersion) {
      activeDismissSet.add(fleetClientDismissId(node.id, node.targetVersion))
    }
  }
  for (const item of harnesses.items) {
    if (item.phase === 'available' || item.phase === 'failed' || item.phase === 'manual') {
      activeDismissSet.add(fleetHarnessDismissId(item.hostId, item.agentId, item.to))
    }
  }
  for (const key of activePendingConfirmKeys) {
    const item = harnessByKey.get(key)
    if (item) {
      activeDismissSet.add(fleetHarnessDismissId(item.hostId, item.agentId, item.to))
    }
  }
  if (options.browserExtension && !options.browserExtension.dismissed) {
    activeDismissSet.add(browserExtensionDismissId(options.browserExtension.version))
  }
  const activeDismissIds = [...activeDismissSet].sort()
  const dismissKey =
    activeDismissIds.length > 0
      ? activeDismissIds.join('|')
      : overallPhase === 'done' && totalUpdated > 0
        ? `done:${totalUpdated}`
        : null

  const hasManualAttentionTasks = harnesses.counts.manual > 0 || manualRemoteClients.length > 0
  const isDismissible =
    overallPhase === 'available' ||
    overallPhase === 'attention' ||
    overallPhase === 'self_ready' ||
    overallPhase === 'done' ||
    (overallPhase === 'running' && hasManualAttentionTasks)
  const dismissedIdSet = new Set(options.dismissedTaskIds ?? [])
  const dismissedByIds =
    activeDismissIds.length > 0 &&
    dismissedIdSet.size > 0 &&
    activeDismissIds.every((id) => dismissedIdSet.has(id))
  const dismissedByKey =
    options.dismissedKey !== null && dismissKey !== null && options.dismissedKey === dismissKey
  const isDismissed = isDismissible && (dismissedByIds || dismissedByKey)

  const shouldShowSidebar =
    hasRemoteParticipation && overallPhase !== 'idle' && overallPhase !== 'checking' && !isDismissed

  const shouldShowSettingsCard =
    clients.overallPhase !== 'idle' ||
    clients.primaryNodes.length > 0 ||
    clients.counts.manual > 0 ||
    harnesses.items.length > 0

  return {
    shouldShowSidebar,
    shouldShowSettingsCard,
    overallPhase,
    progressPercent,
    dismissKey,
    activeDismissIds,
    hasRemoteParticipation,
    totalTriggerable,
    totalFailed,
    totalAttention,
    totalActive,
    totalWaiting,
    totalUpdated,
    totalScope,
  }
}

export interface MultiHostHarnessQueueState {
  /** Composite keys waiting for their harness's running sessions on their host to end. */
  waiting: string[]
  /** Composite keys queued behind an active update on the same host. */
  queued: string[]
  /** Composite keys currently installing (at most one per host). */
  installing: string[]
}

export interface MultiHostHarnessRunControl {
  /** Monotonic token uniquely identifying this queue run attempt. */
  readonly runId: number
  /** Returns true while this run is still the active, uncancelled run on its host. */
  isActive(): boolean
}

export interface MultiHostHarnessQueueDeps {
  /** Runs one update on its target host; resolves once done, failed, or cancelled. */
  run(target: FleetHarnessTarget, control: MultiHostHarnessRunControl): Promise<void>
  /** Running session count for `(hostId, harnessOf(agentId))`. */
  busy(hostId: string | null, agentId: AgentId): number
  /** Whether the target host is currently online (defaults to true). */
  isOnline?(hostId: string | null): boolean
  /** Subscribes to session state changes; returns unsubscribe function. */
  watch(onChange: () => void): () => void
  /** Notifies listeners whenever waiting/queued/installing snapshots change. */
  changed(state: MultiHostHarnessQueueState): void
}

interface HostBucket {
  hostId: string | null
  waiting: AgentId[]
  queued: AgentId[]
  installing: AgentId | null
  activeRunId: number | null
  forced: Set<AgentId>
}

/**
 * Multi-host harness update queue.
 *
 * Updates on the same host serialize strictly one after another so package managers never contend
 * on disk or locks, while updates on different hosts run concurrently. Idle-wait protection is
 * strictly scoped to `(hostId, harnessOf(agentId))` so a running session on one host never blocks
 * updates on another host or another harness.
 */
export class MultiHostHarnessQueue {
  private readonly buckets = new Map<string, HostBucket>()
  private readonly hostGenerations = new Map<string, number>()
  private readonly targetGenerations = new Map<string, number>()
  private globalGeneration = 0
  private nextGeneration = 0
  private nextRunId = 0
  private unwatch: (() => void) | null = null

  constructor(private readonly deps: MultiHostHarnessQueueDeps) {}

  private bucketOf(hostId: string | null): HostBucket {
    const key = fleetHarnessHostKey(hostId)
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = {
        hostId,
        waiting: [],
        queued: [],
        installing: null,
        activeRunId: null,
        forced: new Set(),
      }
      this.buckets.set(key, bucket)
    }
    return bucket
  }

  private online(hostId: string | null): boolean {
    return this.deps.isOnline ? this.deps.isOnline(hostId) : true
  }

  private bumpAllGeneration(): void {
    this.globalGeneration = ++this.nextGeneration
    this.hostGenerations.clear()
    this.targetGenerations.clear()
  }

  private bumpHostGeneration(hostKey: string): void {
    this.hostGenerations.set(hostKey, ++this.nextGeneration)
    const prefix = `${hostKey}\0`
    for (const key of [...this.targetGenerations.keys()]) {
      if (key.startsWith(prefix)) this.targetGenerations.delete(key)
    }
  }

  private bumpTargetGeneration(hostId: string | null, agentId: AgentId): void {
    const targetKey = fleetHarnessKey(hostId, harnessOf(agentId))
    this.targetGenerations.set(targetKey, ++this.nextGeneration)
  }

  /** Monotonic cancellation version for `(hostId, harnessOf(agentId))`. */
  cancellationVersion(hostId: string | null, agentId: AgentId): number {
    const hostKey = fleetHarnessHostKey(hostId)
    const targetKey = fleetHarnessKey(hostId, harnessOf(agentId))
    return Math.max(
      this.globalGeneration,
      this.hostGenerations.get(hostKey) ?? 0,
      this.targetGenerations.get(targetKey) ?? 0,
    )
  }

  /** Whether `(hostId, harnessOf(agentId))` is currently tracked as the active run on `hostId`. */
  isInstalling(hostId: string | null, agentId: AgentId): boolean {
    const bucket = this.buckets.get(fleetHarnessHostKey(hostId))
    return (
      bucket !== undefined &&
      bucket.installing !== null &&
      harnessOf(bucket.installing) === harnessOf(agentId)
    )
  }

  /** Requests updates for one or more `(hostId, agentId)` targets. */
  request(targets: readonly FleetHarnessTarget[], { now = false }: { now?: boolean } = {}): void {
    const hostsToDrain = new Set<string>()
    const seen = new Set<string>()
    for (const target of targets) {
      const composite = fleetHarnessKey(target.hostId, target.agentId)
      if (seen.has(composite)) continue
      seen.add(composite)
      if (!this.online(target.hostId)) continue

      const bucket = this.bucketOf(target.hostId)
      if (
        bucket.installing !== null &&
        harnessOf(bucket.installing) === harnessOf(target.agentId)
      ) {
        continue
      }
      bucket.waiting = bucket.waiting.filter((id) => id !== target.agentId)
      if (now) bucket.forced.add(target.agentId)
      if (!now && this.deps.busy(target.hostId, target.agentId) > 0) {
        bucket.waiting.push(target.agentId)
      } else if (!bucket.queued.includes(target.agentId)) {
        bucket.queued.push(target.agentId)
        hostsToDrain.add(fleetHarnessHostKey(target.hostId))
      }
    }
    this.emit()
    for (const hostKey of hostsToDrain) {
      void this.drain(hostKey)
    }
  }

  /** Moves any waiting target whose host+harness sessions ended into its host's queue. */
  check(): void {
    const hostsToDrain: string[] = []
    let changed = false
    for (const [hostKey, bucket] of [...this.buckets]) {
      if (bucket.waiting.length === 0) continue
      if (!this.online(bucket.hostId)) {
        this.bumpHostGeneration(hostKey)
        bucket.installing = null
        bucket.activeRunId = null
        bucket.waiting = []
        bucket.queued = []
        bucket.forced.clear()
        this.prune(hostKey)
        changed = true
        continue
      }
      const free = bucket.waiting.filter((id) => this.deps.busy(bucket.hostId, id) === 0)
      if (free.length === 0) continue
      bucket.waiting = bucket.waiting.filter((id) => !free.includes(id))
      for (const id of free) {
        if (!bucket.queued.includes(id)) bucket.queued.push(id)
      }
      hostsToDrain.push(hostKey)
      changed = true
    }
    if (!changed) return
    this.emit()
    for (const hostKey of hostsToDrain) {
      void this.drain(hostKey)
    }
  }

  /** Puts a target back into waiting (e.g. when a pre-flight remote session probe finds busy work). */
  holdWaiting(hostId: string | null, agentId: AgentId, runId?: number): void {
    if (!this.online(hostId)) return
    if (runId !== undefined) {
      const active = this.buckets.get(fleetHarnessHostKey(hostId))
      if (!active || active.activeRunId !== runId || active.installing !== agentId) return
    }
    const bucket = this.bucketOf(hostId)
    bucket.queued = bucket.queued.filter((id) => id !== agentId)
    bucket.forced.delete(agentId)
    if (!bucket.waiting.includes(agentId)) bucket.waiting.push(agentId)
    this.emit()
  }

  /**
   * Stops a target `(hostId, agentId)` update: invalidates its active run if installing, clears
   * its installing/waiting state, and drops items queued behind it on `hostId`.
   * Returns all composite keys removed from the queue.
   */
  stop(hostId: string | null, agentId: AgentId): string[] {
    const hostKey = fleetHarnessHostKey(hostId)
    const targetHarness = harnessOf(agentId)
    this.bumpTargetGeneration(hostId, agentId)
    const bucket = this.buckets.get(hostKey)
    if (!bucket) return []

    const removed = new Set<string>()
    const cancelledInstalling =
      bucket.installing !== null && harnessOf(bucket.installing) === targetHarness
    if (cancelledInstalling && bucket.installing !== null) {
      removed.add(fleetHarnessKey(hostId, bucket.installing))
      bucket.installing = null
      bucket.activeRunId = null
    }

    const nextWaiting: AgentId[] = []
    for (const id of bucket.waiting) {
      if (harnessOf(id) === targetHarness) {
        removed.add(fleetHarnessKey(hostId, id))
      } else {
        nextWaiting.push(id)
      }
    }
    bucket.waiting = nextWaiting

    if (cancelledInstalling || bucket.installing === null) {
      for (const id of bucket.queued) {
        removed.add(fleetHarnessKey(hostId, id))
        this.bumpTargetGeneration(hostId, id)
      }
      bucket.queued = []
      bucket.forced.clear()
    } else {
      const nextQueued: AgentId[] = []
      for (const id of bucket.queued) {
        if (harnessOf(id) === targetHarness) {
          removed.add(fleetHarnessKey(hostId, id))
          bucket.forced.delete(id)
        } else {
          nextQueued.push(id)
        }
      }
      bucket.queued = nextQueued
    }

    this.prune(hostKey)
    this.emit()
    return [...removed]
  }

  /**
   * Cancels all installing, waiting, and queued updates for one host when `hostId` is given,
   * or across all hosts when omitted. Returns all composite keys removed from the queue.
   */
  cancel(hostId?: string | null): string[] {
    const removed = new Set<string>()
    const cancelBucket = (hostKey: string, bucket: HostBucket): void => {
      if (bucket.installing !== null) {
        removed.add(fleetHarnessKey(bucket.hostId, bucket.installing))
        bucket.installing = null
        bucket.activeRunId = null
      }
      for (const id of bucket.waiting) removed.add(fleetHarnessKey(bucket.hostId, id))
      for (const id of bucket.queued) removed.add(fleetHarnessKey(bucket.hostId, id))
      bucket.waiting = []
      bucket.queued = []
      bucket.forced.clear()
      this.prune(hostKey)
    }

    if (hostId !== undefined) {
      const hostKey = fleetHarnessHostKey(hostId)
      this.bumpHostGeneration(hostKey)
      const bucket = this.buckets.get(hostKey)
      if (!bucket) return []
      cancelBucket(hostKey, bucket)
      this.emit()
      return [...removed]
    }

    this.bumpAllGeneration()
    for (const [hostKey, bucket] of [...this.buckets]) {
      cancelBucket(hostKey, bucket)
    }
    this.emit()
    return [...removed]
  }

  /** Removes a single target from waiting, queued, and active installing state. */
  forget(hostId: string | null, agentId: AgentId): void {
    const hostKey = fleetHarnessHostKey(hostId)
    const targetHarness = harnessOf(agentId)
    this.bumpTargetGeneration(hostId, agentId)
    const bucket = this.buckets.get(hostKey)
    if (!bucket) return
    const cancelledInstalling =
      bucket.installing !== null && harnessOf(bucket.installing) === targetHarness
    if (cancelledInstalling) {
      bucket.installing = null
      bucket.activeRunId = null
    }
    bucket.waiting = bucket.waiting.filter((id) => harnessOf(id) !== targetHarness)
    bucket.queued = bucket.queued.filter((id) => harnessOf(id) !== targetHarness)
    for (const id of [...bucket.forced]) {
      if (harnessOf(id) === targetHarness) bucket.forced.delete(id)
    }
    const shouldDrain = cancelledInstalling && bucket.queued.length > 0
    this.prune(hostKey)
    this.emit()
    if (shouldDrain) void this.drain(hostKey)
  }

  /** Drops installing, queued, and waiting updates for a remote host that went offline. */
  dropHost(hostId: string): void {
    const hostKey = fleetHarnessHostKey(hostId)
    this.bumpHostGeneration(hostKey)
    const bucket = this.buckets.get(hostKey)
    if (!bucket) return
    bucket.installing = null
    bucket.activeRunId = null
    bucket.waiting = []
    bucket.queued = []
    bucket.forced.clear()
    this.prune(hostKey)
    this.emit()
  }

  /** Clears queued items (for one host when `hostId` is given, or across all hosts). */
  clear(hostId?: string | null): void {
    if (hostId !== undefined) {
      const hostKey = fleetHarnessHostKey(hostId)
      const bucket = this.buckets.get(hostKey)
      if (!bucket) return
      for (const id of bucket.queued) this.bumpTargetGeneration(hostId, id)
      bucket.queued = []
      bucket.forced.clear()
      this.prune(hostKey)
      this.emit()
      return
    }
    for (const [hostKey, bucket] of [...this.buckets]) {
      for (const id of bucket.queued) this.bumpTargetGeneration(bucket.hostId, id)
      bucket.queued = []
      bucket.forced.clear()
      this.prune(hostKey)
    }
    this.emit()
  }

  /** Current snapshot across all hosts. */
  state(): MultiHostHarnessQueueState {
    const waiting: string[] = []
    const queued: string[] = []
    const installing: string[] = []
    for (const bucket of this.buckets.values()) {
      for (const id of bucket.waiting) waiting.push(fleetHarnessKey(bucket.hostId, id))
      for (const id of bucket.queued) queued.push(fleetHarnessKey(bucket.hostId, id))
      if (bucket.installing) installing.push(fleetHarnessKey(bucket.hostId, bucket.installing))
    }
    return { waiting, queued, installing }
  }

  private prune(hostKey: string): void {
    const bucket = this.buckets.get(hostKey)
    if (
      bucket &&
      bucket.waiting.length === 0 &&
      bucket.queued.length === 0 &&
      bucket.installing === null
    ) {
      this.buckets.delete(hostKey)
    }
  }

  private emit(): void {
    const snapshot = this.state()
    if (snapshot.waiting.length > 0) {
      this.unwatch ??= this.deps.watch(() => this.check())
    } else if (this.unwatch) {
      this.unwatch()
      this.unwatch = null
    }
    this.deps.changed(snapshot)
  }

  private async drain(hostKey: string): Promise<void> {
    const bucket = this.buckets.get(hostKey)
    if (!bucket || bucket.installing) return
    for (let next = bucket.queued.shift(); next; next = bucket.queued.shift()) {
      if (!this.online(bucket.hostId)) {
        this.bumpHostGeneration(hostKey)
        bucket.queued = []
        bucket.waiting = []
        bucket.forced.clear()
        this.prune(hostKey)
        this.emit()
        return
      }
      // A session that started while this update was queued holds it again.
      if (!bucket.forced.has(next) && this.deps.busy(bucket.hostId, next) > 0) {
        if (!bucket.waiting.includes(next)) bucket.waiting.push(next)
        this.emit()
        continue
      }
      bucket.forced.delete(next)
      const runId = ++this.nextRunId
      bucket.installing = next
      bucket.activeRunId = runId
      this.emit()
      const isCurrent = (): boolean =>
        this.buckets.get(hostKey) === bucket &&
        bucket.activeRunId === runId &&
        bucket.installing === next
      try {
        await this.deps.run(
          { hostId: bucket.hostId, agentId: next },
          { runId, isActive: isCurrent },
        )
      } catch (error) {
        if (isCurrent()) {
          console.warn(`Could not update ${next} on ${hostKey}`, error)
        }
      }
      // A stopped or superseded run must not clear newer state or drain queued items on this host.
      if (!isCurrent()) return
      bucket.installing = null
      bucket.activeRunId = null
      this.prune(hostKey)
      this.emit()
    }
    if (this.buckets.get(hostKey) === bucket && bucket.installing === null) {
      this.prune(hostKey)
      this.emit()
    }
  }
}

/** Convenience helper checking whether `agentId`'s harness matches any target in a list. */
export function isTargetHarness(
  target: FleetHarnessTarget,
  hostId: string | null,
  agentId: AgentId,
): boolean {
  return target.hostId === hostId && harnessOf(target.agentId) === harnessOf(agentId)
}

export interface CancellableHarnessHostInput {
  hostId: string | null
  online: boolean
  statuses: readonly AgentStatus[]
}

export interface CollectCancellableHarnessTargetsInput {
  installing: readonly string[]
  hosts: readonly CancellableHarnessHostInput[]
  hostId?: string | null
}

/**
 * Collects all harness update targets that should receive `agents.cancelTask` when stopping
 * updates (for one host when `hostId` is given, or across local and all online remote hosts).
 * Combines tracked `installing` keys with any running `update` task reported on local or online
 * remote hosts, deduplicated per `(hostId, harnessId)` while preferring default agents.
 */
export function collectCancellableHarnessTargets(
  input: CollectCancellableHarnessTargetsInput,
): FleetHarnessTarget[] {
  const hostFilter = input.hostId
  const onlineByHost = new Map<string, boolean>()
  const uniqueHosts: CancellableHarnessHostInput[] = []
  for (const host of input.hosts) {
    const hKey = fleetHarnessHostKey(host.hostId)
    if (onlineByHost.has(hKey)) continue
    onlineByHost.set(hKey, host.hostId === null ? true : host.online)
    uniqueHosts.push(host)
  }

  const indexByHarnessKey = new Map<string, number>()
  const preferredByHarnessKey = new Map<string, boolean>()
  const targets: FleetHarnessTarget[] = []

  const add = (
    hostId: string | null,
    agentId: AgentId,
    harnessId: HarnessId,
    isDefault: boolean,
  ): void => {
    if (hostFilter !== undefined && hostId !== hostFilter) return
    if (hostId !== null && onlineByHost.get(fleetHarnessHostKey(hostId)) === false) return
    const dedupeKey = fleetHarnessKey(hostId, harnessId)
    const existingIndex = indexByHarnessKey.get(dedupeKey)
    if (existingIndex === undefined) {
      indexByHarnessKey.set(dedupeKey, targets.length)
      preferredByHarnessKey.set(dedupeKey, isDefault)
      targets.push({ hostId, agentId })
      return
    }
    if (isDefault && !preferredByHarnessKey.get(dedupeKey)) {
      preferredByHarnessKey.set(dedupeKey, true)
      targets[existingIndex] = { hostId, agentId }
    }
  }

  for (const key of input.installing) {
    const parsed = parseFleetHarnessKey(key)
    if (!parsed) continue
    add(parsed.hostId, parsed.agentId, harnessOf(parsed.agentId), isDefaultAgent(parsed.agentId))
  }

  for (const host of uniqueHosts) {
    if (hostFilter !== undefined && host.hostId !== hostFilter) continue
    if (host.hostId !== null && !host.online) continue
    for (const status of host.statuses) {
      if (status.task?.kind === 'update' && status.task.state === 'running') {
        add(
          host.hostId,
          status.id,
          status.harnessId ?? harnessOf(status.id),
          status.isDefault || isDefaultAgent(status.id),
        )
      }
    }
  }

  return targets
}

export interface FleetHarnessNowTarget {
  key: string
  hostId: string | null
  hostName: string | null
  agentId: AgentId
  name: string
}

/** Extracts the confirmation dialog target for a waiting harness update row. */
export function fleetHarnessNowTargetOf(
  item: Pick<FleetHarnessItem, 'key' | 'hostId' | 'hostName' | 'isSelf' | 'agentId' | 'name'>,
): FleetHarnessNowTarget {
  return {
    key: item.key,
    hostId: item.hostId,
    hostName: item.isSelf || item.hostId === null ? null : item.hostName,
    agentId: item.agentId,
    name: item.name,
  }
}

/**
 * Keeps an open "Now" confirmation bound to a still-waiting harness row, returning `null` once
 * the item leaves `waiting` (e.g., sessions finished naturally, user chose "Don't wait", or the
 * remote host disconnected). Preserves the `pending` reference when unchanged.
 */
export function resolveActiveWaitingHarnessTarget(
  items: readonly Pick<
    FleetHarnessItem,
    'key' | 'hostId' | 'hostName' | 'isSelf' | 'agentId' | 'name' | 'phase'
  >[],
  pending: FleetHarnessNowTarget | null,
): FleetHarnessNowTarget | null {
  if (!pending) return null
  const live = items.find((item) => item.key === pending.key && item.phase === 'waiting')
  if (!live) return null
  const nextHostName = live.isSelf || live.hostId === null ? null : live.hostName
  if (
    pending.hostId === live.hostId &&
    pending.hostName === nextHostName &&
    pending.agentId === live.agentId &&
    pending.name === live.name
  ) {
    return pending
  }
  return fleetHarnessNowTargetOf(live)
}
