// Shared presentation model for cross-computer updates across Settings > Computers,
// Settings > About, the sidebar footer card, and the collapsed sidebar notice summary.

import type { TFunction } from 'i18next'
import {
  deriveBrowserExtensionUpdateOffer,
  type BrowserExtensionDownloadTarget,
} from '@shared/browser-extension-updates'
import {
  fleetHarnessHostKey,
  fleetTaskRowId,
  type FleetHarnessItem,
  type FleetHarnessRoute,
} from '@shared/fleet-harness-updates'
import {
  canAnswerUpdateConfirmation,
  compareFleetVersions,
  containerManualUpdateCommand,
  FLEET_CHANNEL_MISMATCH_ERROR,
  FLEET_CONFIRM_NOT_APPLIED_ERROR,
  FLEET_CONFIRM_TIMEOUT_ERROR,
  FLEET_RESTART_INCOMPLETE_ERROR,
  FLEET_UPDATE_NOT_STARTED_ERROR,
  isActionableManualSkipReason,
  type FleetNodeSnapshot,
} from '@shared/fleet-updates'
import type { AgentId, HarnessId } from '@shared/thread'
import { mediumAgo } from '@renderer/lib/format'
import type { FleetSidebarState } from '@renderer/stores/fleet-updates'

export type FleetCardState = 'available' | 'updating' | 'attention' | 'done'

export interface FleetProgramDetail {
  id: 'kettu' | 'browser-extension' | HarnessId
  agentId: AgentId | null
  name: string
  version: string | null
  /** Optional version transition label (e.g. `0.1.1 → 0.1.3`) for browser extension rows. */
  versionsText?: string | null
  /** Optional browser package target for opening the extension update dialog. */
  extensionTarget?: BrowserExtensionDownloadTarget
  hosts: string[]
}

export type FleetTaskAction =
  | { kind: 'retry-client'; hostId: string | null }
  | { kind: 'retry-harness'; hostId: string | null; agentId: AgentId; route: FleetHarnessRoute }
  | { kind: 'confirm-commands'; items: FleetHarnessItem[] }
  | { kind: 'restart-self' }
  | { kind: 'restart-remote'; hostId: string }
  | { kind: 'check-host'; hostId: string }
  | { kind: 'confirm-dialog'; node: FleetNodeSnapshot }
  | { kind: 'reconnect'; hostId: string }
  | {
      kind: 'manual-command-dialog'
      node: FleetNodeSnapshot
      variant: 'old_daemon' | 'foreground' | 'container'
    }
  | { kind: 'download-self' }
  | { kind: 'link-only-dialog'; node: FleetNodeSnapshot }
  | { kind: 'open-harness-settings'; hostId: string | null; agentId: AgentId }

export type FleetTaskSkipAction =
  | { kind: 'skip-client'; hostId: string | null }
  | { kind: 'skip-failed-harness'; hostId: string | null; agentId: AgentId }
  | { kind: 'skip-harness'; hostId: string | null; agentId: AgentId }
  | { kind: 'skip-confirm-commands'; items: FleetHarnessItem[] }

export interface FleetTaskItem {
  id: string
  tone: 'bad' | 'warn' | 'new'
  /** Display name of the computer this task belongs to ("This computer" / host name). */
  hostLabel: string
  /** Target host ID (`null` for this computer) for anchor routing. */
  hostId: string | null
  title: string
  sub: string
  /** Concise single-item title for the sidebar card naming the computer and issue. */
  cardTitle: string
  /** Concise single-item subtitle for the sidebar card. */
  cardSub: string
  /** Concise action label on a single-item sidebar card. */
  cardActionLabel: string
  /** True when the sidebar card button can run the action directly without opening Settings. */
  directOnCard: boolean
  /** Settings › Updates anchor row ID when jumping directly to this task. */
  focusRow: string
  actionLabel: string
  primary?: boolean
  pendingKey?: string
  manualCommand?: string | null
  action: FleetTaskAction
  skipAction?: FleetTaskSkipAction
}

export interface FleetViewModel {
  state: FleetCardState
  checking: boolean
  title: string
  sub: string
  /** Redesigned sidebar card title (concrete host/issue for 1 item; summary for ≥2 items). */
  sidebarTitle: string
  /** Redesigned sidebar card subtitle (concrete reason or computer names). */
  sidebarSub: string
  /** Single 7px status dot tone for the sidebar card title, or null when no dot is needed. */
  sidebarDotTone: 'bad' | 'warn' | 'new' | null
  /** Quiet progress indicator shown at the right edge while updating (e.g. "1/3" or "42%"). */
  updatingAside: string | null
  progressPercent: number
  programs: FleetProgramDetail[]
  tasks: FleetTaskItem[]
  canUpdateAll: boolean
  onlyRestartSelf: boolean
}

function hostLabelOf(isSelf: boolean, name: string, t: TFunction<'updates'>): string {
  return isSelf ? t('fleet.thisComputer') : name
}

function cleanCause(text: string | null | undefined): string {
  return (text ?? '').trim().replace(/[\u3002.]+$/, '')
}

/** Resolves a machine-readable or raw fleet node error into localized user-facing text. */
export function fleetErrorCause(error: string | null | undefined, t: TFunction<'updates'>): string {
  if (!error) return t('fleet.failedCauseGeneric')
  if (error === 'update_foreground') return t('fleet.failedCauseForeground')
  if (error === FLEET_RESTART_INCOMPLETE_ERROR) return t('fleet.failedCauseRestartIncomplete')
  if (error === FLEET_CONFIRM_TIMEOUT_ERROR) return t('fleet.failedCauseConfirmTimeout')
  if (error === FLEET_CONFIRM_NOT_APPLIED_ERROR) return t('fleet.failedCauseConfirmNotApplied')
  if (error === FLEET_UPDATE_NOT_STARTED_ERROR) return t('fleet.failedCauseUpdateNotStarted')
  if (error === FLEET_CHANNEL_MISMATCH_ERROR) return t('fleet.failedCauseChannelMismatch')
  return error
}

function formatFailedSub(
  cause: string,
  version: string | null | undefined,
  t: TFunction<'updates'>,
): string {
  const cleaned = cleanCause(cause) || t('fleet.failedCauseGeneric')
  if (version) return t('fleet.taskFailedSub', { cause: cleaned, version })
  return t('fleet.taskFailedSubNoVersion', { cause: cleaned })
}

function hostKeyOf(hostId: string | null): string {
  return hostId ?? '__self__'
}

function appendHost(hosts: string[], isSelf: boolean, name: string, t: TFunction<'updates'>): void {
  const label = hostLabelOf(isSelf, name, t)
  if (hosts.includes(label)) return
  if (isSelf) hosts.unshift(label)
  else hosts.push(label)
}

function collectPrograms(
  fleet: FleetSidebarState,
  includeUpdated: boolean,
  t: TFunction<'updates'>,
): { programs: FleetProgramDetail[]; hostCount: number } {
  const { summary, harnesses } = fleet
  const involvedHosts = new Set<string>()
  const programs: FleetProgramDetail[] = []

  const kettuNodes = [
    ...summary.primaryNodes.filter((n) => includeUpdated || n.phase !== 'updated'),
    ...summary.skippedNodes.filter(
      (n) => isActionableManualSkipReason(n.skipReason) && n.targetVersion,
    ),
  ]

  if (kettuNodes.length > 0) {
    const hosts: string[] = []
    let version: string | null = null
    for (const node of kettuNodes) {
      involvedHosts.add(hostKeyOf(node.id))
      appendHost(hosts, node.isSelf, node.name, t)
      const candidate = node.targetVersion
      if (candidate && (!version || compareFleetVersions(candidate, version) > 0)) {
        version = candidate
      }
    }
    programs.push({
      id: 'kettu',
      agentId: null,
      name: 'Kettu',
      version: version ?? summary.highestTargetVersion,
      hosts,
    })
  }

  const byHarness = new Map<HarnessId, FleetProgramDetail>()
  for (const item of harnesses.items) {
    if (item.skipped) continue
    if (!includeUpdated && item.phase === 'updated') continue
    involvedHosts.add(hostKeyOf(item.hostId))
    let entry = byHarness.get(item.harnessId)
    if (!entry) {
      entry = {
        id: item.harnessId,
        agentId: item.agentId,
        name: item.name,
        version: item.to,
        hosts: [],
      }
      byHarness.set(item.harnessId, entry)
      programs.push(entry)
    } else if (compareFleetVersions(item.to, entry.version) > 0) {
      entry.version = item.to
    }
    appendHost(entry.hosts, item.isSelf, item.hostName, t)
  }

  const extOffer = deriveBrowserExtensionUpdateOffer(fleet.browserExtension)
  if (extOffer && !extOffer.skipped) {
    involvedHosts.add(hostKeyOf(null))
    programs.push({
      id: 'browser-extension',
      agentId: null,
      name: t('browserExtension.name'),
      version: extOffer.version,
      versionsText: extOffer.versionsText,
      extensionTarget: extOffer.primaryTarget,
      hosts: [t('fleet.thisComputer')],
    })
  }

  return { programs, hostCount: Math.max(1, involvedHosts.size) }
}

function activeNowDescriptor(
  fleet: FleetSidebarState,
  t: TFunction<'updates'>,
): { host: string; name: string } | null {
  const { summary, harnesses } = fleet
  const installing = harnesses.items.find((item) => item.phase === 'installing')
  if (installing) {
    return { host: hostLabelOf(installing.isSelf, installing.hostName, t), name: installing.name }
  }
  const activeClient = summary.primaryNodes.find(
    (node) => node.phase === 'downloading' || node.phase === 'restarting',
  )
  if (activeClient) {
    return { host: hostLabelOf(activeClient.isSelf, activeClient.name, t), name: 'Kettu' }
  }
  const waitingHarness = harnesses.items.find(
    (item) => item.phase === 'queued' || item.phase === 'waiting',
  )
  if (waitingHarness) {
    return {
      host: hostLabelOf(waitingHarness.isSelf, waitingHarness.hostName, t),
      name: waitingHarness.name,
    }
  }
  const waitingClient = summary.primaryNodes.find((node) => node.phase === 'waiting_idle')
  if (waitingClient) {
    return { host: hostLabelOf(waitingClient.isSelf, waitingClient.name, t), name: 'Kettu' }
  }
  return null
}

function nodeVersionsText(node: FleetNodeSnapshot): string {
  if (node.targetVersion && node.currentVersion && node.targetVersion !== node.currentVersion) {
    return `${node.currentVersion} → ${node.targetVersion}`
  }
  return node.targetVersion ?? node.currentVersion
}

function summarizeTaskHosts(tasks: readonly FleetTaskItem[], t: TFunction<'updates'>): string {
  const uniqueHosts: string[] = []
  for (const task of tasks) {
    if (!uniqueHosts.includes(task.hostLabel)) uniqueHosts.push(task.hostLabel)
  }
  const joiner = t('fleet.cardAttentionSummaryJoin')
  if (tasks.length <= 2 && uniqueHosts.length === tasks.length) {
    return uniqueHosts.join(joiner)
  }
  const shown = uniqueHosts.slice(0, 2).join(joiner)
  const rest = Math.max(1, tasks.length - Math.min(2, uniqueHosts.length))
  return t('fleet.cardAttentionSummaryMore', { hosts: shown, count: tasks.length, rest })
}

function buildTasks(
  fleet: FleetSidebarState,
  hasActiveWork: boolean,
  t: TFunction<'updates'>,
): { tasks: FleetTaskItem[]; remainingAutoTriggerable: number } {
  const { summary, harnesses, pendingConfirmHarnesses, batchActive } = fleet
  const badTasks: FleetTaskItem[] = []
  const warnTasks: FleetTaskItem[] = []
  const newTasks: FleetTaskItem[] = []
  const sep = t('fleet.hostSeparator')

  // 1. Failed Kettu clients
  for (const node of summary.primaryNodes) {
    if (node.phase !== 'failed') continue
    const host = hostLabelOf(node.isSelf, node.name, t)
    const isForeground = node.error === 'update_foreground'
    const cause = fleetErrorCause(node.error, t)
    const id = `fail-client:${hostKeyOf(node.id)}`
    badTasks.push({
      id,
      tone: 'bad',
      hostLabel: host,
      hostId: node.id,
      title: t('fleet.taskFailedTitle', { name: 'Kettu', host }),
      sub: formatFailedSub(cause, node.currentVersion, t),
      cardTitle: isForeground
        ? t('fleet.cardSingleOldDaemonTitle', { host })
        : t('fleet.cardSingleFailedTitle', { host }),
      cardSub: cleanCause(cause) || t('fleet.failedCauseGeneric'),
      cardActionLabel: isForeground ? t('fleet.viewCommand') : t('harness.retry'),
      directOnCard: !isForeground,
      focusRow: fleetTaskRowId(id),
      actionLabel: isForeground ? t('fleet.viewCommand') : t('harness.retry'),
      pendingKey: hostKeyOf(node.id),
      manualCommand: isForeground ? (node.manualCommand ?? 'kettu update') : null,
      action: isForeground
        ? { kind: 'manual-command-dialog', node, variant: 'foreground' }
        : { kind: 'retry-client', hostId: node.id },
      skipAction: { kind: 'skip-client', hostId: node.id },
    })
  }

  // 2. Failed harnesses
  for (const item of harnesses.items) {
    if (item.phase !== 'failed' || !item.failure) continue
    const host = hostLabelOf(item.isSelf, item.hostName, t)
    const id = `fail-harness:${item.key}`
    badTasks.push({
      id,
      tone: 'bad',
      hostLabel: host,
      hostId: item.hostId,
      title: t('fleet.taskFailedTitle', { name: item.name, host }),
      sub: formatFailedSub(item.failure.error, item.from, t),
      cardTitle: t('fleet.cardSingleFailedHarnessTitle', { host, name: item.name }),
      cardSub: cleanCause(item.failure.error) || t('fleet.failedCauseGeneric'),
      cardActionLabel: t('harness.retry'),
      directOnCard: true,
      focusRow: fleetTaskRowId(id),
      actionLabel: t('harness.retry'),
      action: {
        kind: 'retry-harness',
        hostId: item.hostId,
        agentId: item.agentId,
        route: item.failure.retry,
      },
      skipAction: { kind: 'skip-failed-harness', hostId: item.hostId, agentId: item.agentId },
    })
  }

  // 3. Self-installed CLIs awaiting command confirmation, grouped per computer
  const pendingByHost = new Map<
    string,
    { hostId: string | null; host: string; items: FleetHarnessItem[] }
  >()
  const pendingKeySet = new Set<string>()
  for (const item of harnesses.items) {
    if (item.phase !== 'available' || !item.requiresConfirm) continue
    if (!pendingConfirmHarnesses[item.key]) continue
    pendingKeySet.add(item.key)
    const hKey = fleetHarnessHostKey(item.hostId)
    let bucket = pendingByHost.get(hKey)
    if (!bucket) {
      bucket = { hostId: item.hostId, host: hostLabelOf(item.isSelf, item.hostName, t), items: [] }
      pendingByHost.set(hKey, bucket)
    }
    bucket.items.push(item)
  }
  for (const [hKey, bucket] of pendingByHost) {
    const names = [...new Set(bucket.items.map((item) => item.name))].join(sep)
    const id = `confirm-commands:${hKey}`
    const actionLabel = bucket.items.length === 1 ? t('fleet.viewCommand') : t('fleet.viewCommands')
    warnTasks.push({
      id,
      tone: 'warn',
      hostLabel: bucket.host,
      hostId: bucket.hostId,
      title: t('fleet.taskCommandsTitle', { host: bucket.host, count: bucket.items.length }),
      sub: t('fleet.taskCommandsSub', { names }),
      cardTitle: t('fleet.cardSingleCommandsTitle', { host: bucket.host }),
      cardSub: names,
      cardActionLabel: actionLabel,
      directOnCard: true,
      focusRow: fleetTaskRowId(id),
      actionLabel,
      action: { kind: 'confirm-commands', items: bucket.items },
      skipAction: { kind: 'skip-confirm-commands', items: bucket.items },
    })
  }

  // 4. Host authorization, timing/safety confirmations, and restart timeouts
  for (const node of summary.primaryNodes) {
    if (!node.id) continue
    const host = hostLabelOf(node.isSelf, node.name, t)
    if (node.phase === 'awaiting_host') {
      const hc = node.hostConfirmation
      const sub =
        hc?.kind === 'windows_system' || hc?.platform === 'win32'
          ? t('fleet.taskAuthWindows', { host })
          : hc?.kind === 'macos_authorization' || hc?.platform === 'darwin'
            ? t('fleet.taskAuthMac', { host })
            : t('fleet.taskAuthGeneric', { host })
      const id = `auth:${node.id}`
      warnTasks.push({
        id,
        tone: 'warn',
        hostLabel: host,
        hostId: node.id,
        title: t('fleet.taskAuthTitle', { host }),
        sub,
        cardTitle: t('fleet.cardSingleAuthTitle', { host }),
        cardSub: sub,
        cardActionLabel: t('fleet.checkStatus'),
        directOnCard: true,
        focusRow: fleetTaskRowId(id),
        actionLabel: t('fleet.checkStatus'),
        pendingKey: node.id,
        action: { kind: 'check-host', hostId: node.id },
      })
      continue
    }

    if (node.phase === 'awaiting_confirmation') {
      const conf = node.confirmation
      const canAnswer = canAnswerUpdateConfirmation(conf, fleet.selfDeviceId)
      const confirmError = node.error ? cleanCause(fleetErrorCause(node.error, t)) : null
      const taskTone: 'bad' | 'warn' = confirmError ? 'bad' : 'warn'
      if (!canAnswer) {
        const id = `confirm-other:${node.id}`
        const sub =
          confirmError ??
          t('fleet.taskOtherInitiatorSub', {
            initiator: conf?.initiator.deviceName || host,
            host,
          })
        warnTasks.push({
          id,
          tone: taskTone,
          hostLabel: host,
          hostId: node.id,
          title: t('fleet.taskOtherInitiatorTitle', { host }),
          sub,
          cardTitle: t('fleet.taskOtherInitiatorTitle', { host }),
          cardSub: sub,
          cardActionLabel: t('fleet.checkStatus'),
          directOnCard: true,
          focusRow: fleetTaskRowId(id),
          actionLabel: t('fleet.checkStatus'),
          pendingKey: node.id,
          action: { kind: 'check-host', hostId: node.id },
        })
      } else if (node.unsavedFiles > 0) {
        const id = `confirm-unsaved:${node.id}`
        warnTasks.push({
          id,
          tone: taskTone,
          hostLabel: host,
          hostId: node.id,
          title: t('fleet.taskUnsavedTitle', { host, count: node.unsavedFiles }),
          sub: confirmError ?? t('fleet.taskUnsavedSub'),
          cardTitle: t('fleet.cardSingleUnsavedTitle', { host }),
          cardSub: confirmError ?? t('fleet.cardSingleUnsavedSub', { count: node.unsavedFiles }),
          cardActionLabel: t('fleet.cardSingleActionResolve'),
          directOnCard: false,
          focusRow: fleetTaskRowId(id),
          actionLabel: t('fleet.resolve'),
          pendingKey: node.id,
          action: { kind: 'confirm-dialog', node },
          skipAction: { kind: 'skip-client', hostId: node.id },
        })
      } else if (node.backgroundTerminals > 0) {
        const id = `confirm-bg:${node.id}`
        warnTasks.push({
          id,
          tone: taskTone,
          hostLabel: host,
          hostId: node.id,
          title: t('fleet.taskBackgroundTitle', { host, count: node.backgroundTerminals }),
          sub:
            confirmError ??
            (node.systemdCgroupKill
              ? t('fleet.taskBackgroundCgroupSub')
              : t('fleet.taskBackgroundSub')),
          cardTitle: t('fleet.cardSingleBackgroundTitle', { host }),
          cardSub:
            confirmError ?? t('fleet.cardSingleBackgroundSub', { count: node.backgroundTerminals }),
          cardActionLabel: t('fleet.cardSingleActionResolve'),
          directOnCard: false,
          focusRow: fleetTaskRowId(id),
          actionLabel: t('fleet.viewProcesses'),
          pendingKey: node.id,
          action: { kind: 'confirm-dialog', node },
          skipAction: { kind: 'skip-client', hostId: node.id },
        })
      } else {
        const hasTerminals = node.busyTerminals > 0 || node.terminalDetails.length > 0
        const id = `confirm-busy:${node.id}`
        warnTasks.push({
          id,
          tone: taskTone,
          hostLabel: host,
          hostId: node.id,
          title: t('fleet.taskBusyTitle', { host }),
          sub:
            confirmError ??
            (hasTerminals ? t('fleet.taskBusyTerminalsSub') : t('fleet.taskBusySub')),
          cardTitle: t('fleet.cardSingleBusyTitle', { host }),
          cardSub: confirmError ?? t('fleet.cardSingleBusySub'),
          cardActionLabel: t('fleet.cardSingleActionResolve'),
          directOnCard: false,
          focusRow: fleetTaskRowId(id),
          actionLabel: t('fleet.chooseTiming'),
          pendingKey: node.id,
          action: { kind: 'confirm-dialog', node },
          skipAction: { kind: 'skip-client', hostId: node.id },
        })
      }
      continue
    }

    if (node.phase === 'restarting' && node.restartTimedOut) {
      const id = `timeout:${node.id}`
      const sub = t('fleet.taskTimeoutSub', { host })
      warnTasks.push({
        id,
        tone: 'warn',
        hostLabel: host,
        hostId: node.id,
        title: t('fleet.taskTimeoutTitle', { host }),
        sub,
        cardTitle: t('fleet.cardSingleTimeoutTitle', { host }),
        cardSub: sub,
        cardActionLabel: t('fleet.reconnect'),
        directOnCard: true,
        focusRow: fleetTaskRowId(id),
        actionLabel: t('fleet.reconnect'),
        pendingKey: node.id,
        action: { kind: 'reconnect', hostId: node.id },
      })
    }
  }

  // Triggerable work still eligible for "Update all" (excluding already-queued command confirms)
  const triggerableClientNodes = summary.primaryNodes.filter((n) => n.canTrigger)
  const triggerableNonReady = triggerableClientNodes.filter((n) => n.phase !== 'ready')
  const triggerableHarnesses = harnesses.triggerableItems.filter(
    (item) => !pendingKeySet.has(item.key),
  )
  const remainingAutoTriggerable = triggerableNonReady.length + triggerableHarnesses.length

  // 5. Remote Kettu clients already downloaded & ready (only surface when nothing else is actively
  // running, since remote `ready` during a batch transitions automatically once harnesses finish).
  for (const node of summary.primaryNodes) {
    if (node.isSelf || !node.id || node.phase !== 'ready') continue
    if (
      !hasActiveWork &&
      (batchActive || badTasks.length > 0 || warnTasks.length > 0 || remainingAutoTriggerable === 0)
    ) {
      const host = hostLabelOf(false, node.name, t)
      const id = `restart-remote:${node.id}`
      newTasks.push({
        id,
        tone: 'new',
        hostLabel: host,
        hostId: node.id,
        title: t('fleet.taskRestartRemoteTitle', { host }),
        sub: t('fleet.taskRestartRemoteSub'),
        cardTitle: t('fleet.cardSingleRestartRemoteTitle', { host }),
        cardSub: t('fleet.cardSingleRestartRemoteSub', { versions: nodeVersionsText(node) }),
        cardActionLabel: t('app.restart'),
        directOnCard: true,
        focusRow: fleetTaskRowId(id),
        actionLabel: t('app.restart'),
        primary: true,
        pendingKey: node.id,
        action: { kind: 'restart-remote', hostId: node.id },
        skipAction: { kind: 'skip-client', hostId: node.id },
      })
    }
  }

  // 6. Local Kettu ready (always restarted last, primary action)
  const selfNode = summary.primaryNodes.find((n) => n.isSelf) ?? null
  const selfReadyToRestart =
    (selfNode?.phase === 'ready_self_hold' && !summary.shouldHoldSelfRestart) ||
    (selfNode?.phase === 'ready' &&
      !hasActiveWork &&
      remainingAutoTriggerable === 0 &&
      newTasks.length === 0)
  if (selfReadyToRestart) {
    const id = 'restart-self'
    newTasks.push({
      id,
      tone: 'new',
      hostLabel: t('fleet.thisComputer'),
      hostId: null,
      title: t('fleet.taskRestartSelfTitle'),
      sub: t('fleet.taskRestartSelfSub'),
      cardTitle: t('fleet.cardSingleRestartSelfTitle'),
      cardSub: selfNode
        ? t('fleet.cardSingleRestartSelfSub', { versions: nodeVersionsText(selfNode) })
        : t('fleet.taskRestartSelfSub'),
      cardActionLabel: t('app.restart'),
      directOnCard: true,
      focusRow: fleetTaskRowId(id),
      actionLabel: t('app.restart'),
      primary: true,
      action: { kind: 'restart-self' },
    })
  }

  // 7. Manual-only updates (old daemon, link-only build, self-managed harness without update command)
  // Always surface manual updates so they are never hidden behind automatic updates; top "Update all"
  // remains visible whenever `canUpdateAll` is true.
  for (const node of summary.skippedNodes) {
    if (node.skipReason === 'container' && node.targetVersion) {
      const host = hostLabelOf(node.isSelf, node.name, t)
      const id = `container-daemon:${hostKeyOf(node.id)}`
      warnTasks.push({
        id,
        tone: 'warn',
        hostLabel: host,
        hostId: node.id,
        title: t('fleet.taskOldDaemonTitle', { host }),
        sub: t('fleet.taskContainerDaemonSub'),
        cardTitle: t('fleet.cardSingleOldDaemonTitle', { host }),
        cardSub: t('fleet.cardSingleContainerSub', { version: node.targetVersion }),
        cardActionLabel: t('fleet.viewCommand'),
        directOnCard: false,
        focusRow: fleetTaskRowId(id),
        actionLabel: t('fleet.viewCommand'),
        manualCommand: node.manualCommand ?? containerManualUpdateCommand(node.targetVersion),
        action: { kind: 'manual-command-dialog', node, variant: 'container' },
        skipAction: { kind: 'skip-client', hostId: node.id },
      })
    } else if (node.skipReason === 'foreground' && node.targetVersion) {
      const host = hostLabelOf(node.isSelf, node.name, t)
      const id = `foreground-daemon:${hostKeyOf(node.id)}`
      warnTasks.push({
        id,
        tone: 'warn',
        hostLabel: host,
        hostId: node.id,
        title: t('fleet.dialogForegroundTitle', { host }),
        sub: t('fleet.taskForegroundDaemonSub'),
        cardTitle: t('fleet.cardSingleOldDaemonTitle', { host }),
        cardSub: t('fleet.cardSingleForegroundSub', { version: node.targetVersion }),
        cardActionLabel: t('fleet.viewCommand'),
        directOnCard: false,
        focusRow: fleetTaskRowId(id),
        actionLabel: t('fleet.viewCommand'),
        manualCommand: node.manualCommand ?? 'kettu update',
        action: { kind: 'manual-command-dialog', node, variant: 'foreground' },
        skipAction: { kind: 'skip-client', hostId: node.id },
      })
    } else if (node.skipReason === 'old_daemon' && node.targetVersion) {
      const host = hostLabelOf(node.isSelf, node.name, t)
      const id = `old-daemon:${hostKeyOf(node.id)}`
      warnTasks.push({
        id,
        tone: 'warn',
        hostLabel: host,
        hostId: node.id,
        title: t('fleet.taskOldDaemonTitle', { host }),
        sub: t('fleet.taskOldDaemonSub'),
        cardTitle: t('fleet.cardSingleOldDaemonTitle', { host }),
        cardSub: node.targetVersion
          ? t('fleet.cardSingleOldDaemonSub', { version: node.targetVersion })
          : t('fleet.cardSingleOldDaemonSubNoVer'),
        cardActionLabel: t('fleet.viewCommand'),
        directOnCard: false,
        focusRow: fleetTaskRowId(id),
        actionLabel: t('fleet.viewCommand'),
        manualCommand: node.manualCommand ?? 'kettu update',
        action: { kind: 'manual-command-dialog', node, variant: 'old_daemon' },
        skipAction: { kind: 'skip-client', hostId: node.id },
      })
    } else if (node.skipReason === 'link_only' && node.targetVersion) {
      const host = hostLabelOf(node.isSelf, node.name, t)
      const id = `link-only:${hostKeyOf(node.id)}`
      warnTasks.push({
        id,
        tone: 'warn',
        hostLabel: host,
        hostId: node.id,
        title: node.isSelf
          ? t('fleet.taskLinkOnlySelfTitle', { version: node.targetVersion })
          : t('fleet.taskLinkOnlyTitle', { host, version: node.targetVersion }),
        sub: node.isSelf ? t('fleet.taskLinkOnlySelfSub') : t('fleet.taskLinkOnlySub'),
        cardTitle: node.isSelf
          ? t('fleet.taskLinkOnlySelfTitle', { version: node.targetVersion })
          : t('fleet.cardSingleLinkOnlyTitle', { host }),
        cardSub: node.isSelf ? t('fleet.taskLinkOnlySelfSub') : t('fleet.taskLinkOnlySub'),
        cardActionLabel: node.isSelf ? t('app.download') : t('fleet.openComputers'),
        directOnCard: node.isSelf,
        focusRow: fleetTaskRowId(id),
        actionLabel: node.isSelf ? t('app.download') : t('fleet.viewSteps'),
        action: node.isSelf ? { kind: 'download-self' } : { kind: 'link-only-dialog', node },
        skipAction: { kind: 'skip-client', hostId: node.id },
      })
    }
  }

  for (const item of harnesses.items) {
    if (item.phase !== 'manual') continue
    const host = hostLabelOf(item.isSelf, item.hostName, t)
    const id = `manual-harness:${item.key}`
    warnTasks.push({
      id,
      tone: 'warn',
      hostLabel: host,
      hostId: item.hostId,
      title: t('fleet.taskManualHarnessTitle', { name: item.name, host }),
      sub: t('fleet.taskManualHarnessSub'),
      cardTitle: t('fleet.cardSingleManualHarnessTitle', { host, name: item.name }),
      cardSub: t('fleet.taskManualHarnessSub'),
      cardActionLabel: t('fleet.openSettings'),
      directOnCard: true,
      focusRow: fleetTaskRowId(id),
      actionLabel: t('fleet.openSettings'),
      action: { kind: 'open-harness-settings', hostId: item.hostId, agentId: item.agentId },
      skipAction: { kind: 'skip-harness', hostId: item.hostId, agentId: item.agentId },
    })
  }

  return {
    tasks: [...badTasks, ...warnTasks, ...newTasks],
    remainingAutoTriggerable:
      remainingAutoTriggerable +
      triggerableClientNodes.filter((n) => n.phase === 'ready').length -
      newTasks.filter((task) => task.action.kind === 'restart-remote').length -
      (selfNode?.phase === 'ready' && selfReadyToRestart ? 1 : 0),
  }
}

/** Derives the unified summary, program details, and task rows shared by all fleet update surfaces. */
export function deriveFleetViewModel(
  fleet: FleetSidebarState,
  options: { now: number; t: TFunction<'updates'> },
): FleetViewModel {
  const { now, t } = options
  const { summary, combined, lastCheckedAt } = fleet
  const checking = summary.overallPhase === 'checking'
  const selfNode = summary.primaryNodes.find((n) => n.isSelf) ?? null
  const hasActiveWork =
    combined.totalActive > 0 ||
    combined.totalWaiting > 0 ||
    summary.overallPhase === 'running' ||
    Boolean(selfNode?.phase === 'ready_self_hold' && summary.shouldHoldSelfRestart)

  const { tasks, remainingAutoTriggerable } = buildTasks(fleet, hasActiveWork, t)
  const canUpdateAll = remainingAutoTriggerable > 0

  if (tasks.length > 0) {
    const { programs } = collectPrograms(fleet, true, t)
    const single = tasks.length === 1 ? tasks[0]! : null
    const dotTone: 'bad' | 'warn' | 'new' = tasks.some((item) => item.tone === 'bad')
      ? 'bad'
      : tasks.some((item) => item.tone === 'warn')
        ? 'warn'
        : 'new'
    return {
      state: 'attention',
      checking,
      title: t('fleet.cardAttentionMany', { count: tasks.length }),
      sub: hasActiveWork
        ? t('fleet.subAttentionRunning')
        : canUpdateAll
          ? t('fleet.subAttentionAvailable')
          : summarizeTaskHosts(tasks, t),
      sidebarTitle: single
        ? single.cardTitle
        : t('fleet.cardAttentionMany', { count: tasks.length }),
      sidebarSub: single ? single.cardSub : summarizeTaskHosts(tasks, t),
      sidebarDotTone: dotTone,
      updatingAside: null,
      progressPercent: combined.progressPercent,
      programs,
      tasks,
      canUpdateAll,
      onlyRestartSelf: tasks.length === 1 && tasks[0]?.action.kind === 'restart-self',
    }
  }

  if (hasActiveWork) {
    const active = activeNowDescriptor(fleet, t)
    const { programs } = collectPrograms(fleet, true, t)
    const totalScope = combined.totalScope
    const updatingAside =
      totalScope > 1
        ? t('batch.of', {
            done: Math.min(totalScope, combined.totalUpdated + 1),
            total: totalScope,
          })
        : `${Math.max(1, combined.progressPercent)}%`
    return {
      state: 'updating',
      checking,
      title: t('fleet.titleUpdating'),
      sub: active
        ? t('fleet.subUpdating', { host: active.host, name: active.name })
        : t('fleet.subUpdatingGeneric'),
      sidebarTitle: active
        ? t('fleet.cardUpdatingHost', { host: active.host })
        : t('fleet.titleUpdating'),
      sidebarSub: active ? active.name : t('fleet.subUpdatingGeneric'),
      sidebarDotTone: null,
      updatingAside,
      progressPercent: combined.progressPercent,
      programs,
      tasks: [],
      canUpdateAll: false,
      onlyRestartSelf: false,
    }
  }

  const { programs, hostCount } = collectPrograms(fleet, false, t)
  if (programs.length > 0 && canUpdateAll) {
    const hasKettu = programs.some((p) => p.id === 'kettu')
    const harnessCount = programs.filter(
      (p) => p.id !== 'kettu' && p.id !== 'browser-extension',
    ).length
    const computers = t('fleet.computers', { count: hostCount })
    const sub =
      hasKettu && harnessCount > 0
        ? t('fleet.subAvailableBoth', { count: harnessCount, computers })
        : hasKettu
          ? t('fleet.subAvailableKettu', { count: hostCount })
          : t('fleet.subAvailableHarnesses', { count: harnessCount, computers })
    const title = t('fleet.cardAvailableTitle', { count: programs.length })
    return {
      state: 'available',
      checking,
      title,
      sub,
      sidebarTitle: title,
      sidebarSub: sub,
      sidebarDotTone: null,
      updatingAside: null,
      progressPercent: 0,
      programs,
      tasks: [],
      canUpdateAll: true,
      onlyRestartSelf: false,
    }
  }

  const onlineCount = Math.max(
    1,
    summary.nodes.filter((n) => n.isSelf || n.channel !== 'offline').length,
  )
  const sub =
    lastCheckedAt !== null
      ? t('fleet.subDone', { count: onlineCount, time: mediumAgo(lastCheckedAt, now) })
      : t('fleet.subDoneNoTime', { count: onlineCount })

  return {
    state: 'done',
    checking,
    title: t('fleet.titleDone'),
    sub,
    sidebarTitle: t('fleet.titleDone'),
    sidebarSub: sub,
    sidebarDotTone: null,
    updatingAside: null,
    progressPercent: 0,
    programs: [],
    tasks: [],
    canUpdateAll: false,
    onlyRestartSelf: false,
  }
}
