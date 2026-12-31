// Dedicated global Settings › Updates screen: top-level Needs attention (with inline auto-expand
// on focus), Kettu across this computer and all paired/SSH computers, Agent harnesses, and
// single-computer update controls. Always runs in global/local scope regardless of the Settings
// host picker.

import { useContext, useEffect, useState } from 'react'
import {
  ArrowRight01Icon,
  ComputerTerminal01Icon,
  InformationCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { deriveBrowserExtensionUpdateOffer } from '@shared/browser-extension-updates'
import {
  deriveFleetCardGroups,
  FLEET_UPDATE_ROW,
  fleetHarnessNowTargetOf,
  fleetHarnessRowId,
  fleetNodeRowId,
  resolveActiveWaitingHarnessTarget,
  type FleetHarnessItem,
  type FleetHarnessNowTarget,
} from '@shared/fleet-harness-updates'
import {
  containerManualUpdateCommand,
  isActionableManualSkipReason,
  isManualDaemonSkipReason,
  type FleetNodeSnapshot,
  type FleetSummary,
} from '@shared/fleet-updates'
import {
  resolveSelfFleetReleaseNotesTarget,
  shouldShowUpdatesHeroActions,
  shownSkippedVersion,
  skippableVersion,
} from '@shared/updates'
import { harnessOf } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { CommandLine } from '@renderer/components/command-line'
import { useRefresh } from '@renderer/components/refresh'
import { RefreshIcon as RefreshMark } from '@renderer/components/refresh-icon'
import { Bar } from '@renderer/components/ui/bar'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  deriveFleetViewModel,
  fleetErrorCause,
  fleetWaitingText,
  type FleetTaskItem,
} from '@renderer/features/updates/fleet-view-model'
import {
  forgetFleetHarnessUpdate,
  requestFleetHarnessUpdates,
  retryFleetHarnessUpdate,
  skipFailedFleetHarness,
  skipFleetHarnessUpdates,
  stopFleetHarnessUpdate,
  unskipFleetHarnessUpdate,
} from '@renderer/features/updates/harness-updates'
import {
  BetaChannelPill,
  BetaVerificationWell,
} from '@renderer/features/updates/beta-verification-well'
import { manualUpdateText } from '@renderer/features/updates/manual-update'
import { skipVersionOn, stopSkippingOn } from '@renderer/features/updates/skip-version'
import { UpdateMark, UpdateNowDialog } from '@renderer/features/updates/update-parts'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  cancelFleetBatch,
  cancelFleetNode,
  checkAllFleetUpdates,
  checkFleetNode,
  confirmFleetNode,
  confirmPendingHostCommands,
  dismissPendingConfirmHarnesses,
  reconnectFleetNode,
  restartFleetNodeNow,
  restartLocalToFinish,
  retryFleetNode,
  skipFleetNode,
  startFleetUpdateAll,
  startFleetUpdateAllHarnesses,
  startFleetUpdateAllWithHarnesses,
  syncRemoteHostUpdates,
  updateFleetNode,
  useFleetCombinedView,
  useFleetUpdatesStore,
} from '@renderer/stores/fleet-updates'
import {
  checkBrowserExtensionUpdates,
  openBrowserExtensionUpdateDialog,
  useBrowserExtensionUpdatesStore,
} from '@renderer/stores/browser-extension-updates'
import {
  checkForUpdates,
  openReleaseNotes,
  refreshBetaStatus,
  useIsLocalBetaBuild,
  useUpdatesStore,
} from '@renderer/stores/updates'
import { agentChecksOff, useAgentsStore } from '@renderer/stores/agents'
import { useMarketplaceStore } from '@renderer/stores/marketplace'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettings } from '@renderer/stores/view'
import { useNativePluginsStore } from '@renderer/features/marketplace/native-plugin-hooks'
import { NoUpdates, UpdateRow } from './about-section'
import { ControlError, Pill, SetButton } from './controls'
import { openHostSettingsItem } from './host-sections'
import { FlashContext } from './model'
import { openProxySettings } from './proxy-action'
import { DeviceTile, HostIcon } from './remote-parts'
import { GroupLabel, GroupNote, PageHeader } from './rows'

const MINUTE = 60_000

function nodeKeyOf(node: FleetNodeSnapshot): string {
  return node.id ?? '__self__'
}

function nodeVersionTransition(node: FleetNodeSnapshot): string {
  if (node.phase === 'updated' && node.updatedFrom && node.updatedFrom !== node.currentVersion) {
    return `${node.updatedFrom} → ${node.currentVersion}`
  }
  if (node.targetVersion && node.targetVersion !== node.currentVersion) {
    return `${node.currentVersion} → ${node.targetVersion}`
  }
  return node.currentVersion
}

function nodeTone(node: FleetNodeSnapshot): 'bad' | 'warn' | 'new' | null {
  if (node.phase === 'failed' || (node.phase === 'awaiting_confirmation' && Boolean(node.error))) {
    return 'bad'
  }
  if (
    node.phase === 'awaiting_confirmation' ||
    node.phase === 'awaiting_host' ||
    (node.phase === 'restarting' && node.restartTimedOut) ||
    isActionableManualSkipReason(node.skipReason) ||
    (node.phase === 'uptodate' && Boolean(node.status?.discardedInstallsOnQuit))
  ) {
    return 'warn'
  }
  if (node.phase === 'ready' || node.phase === 'ready_self_hold' || node.phase === 'available') {
    return 'new'
  }
  return null
}

function nodeSubtext(
  node: FleetNodeSnapshot,
  t: TFunction<'updates'>,
  summary: Pick<FleetSummary, 'shouldHoldSelfRestart' | 'selfRestartHoldHosts'>,
): string {
  switch (node.phase) {
    case 'available':
      return t('fleet.nodeAvailable')
    case 'checking':
      return t('fleet.nodeChecking')
    case 'downloading':
      return t('fleet.nodeDownloading', {
        version: node.targetVersion ?? '',
        percent: node.progress ?? 0,
      })
    case 'ready':
      return t('fleet.nodeReady', { version: node.targetVersion ?? '' })
    case 'ready_self_hold':
      if (!summary.shouldHoldSelfRestart) {
        return t('fleet.nodeReady', { version: node.targetVersion ?? '' })
      }
      return summary.selfRestartHoldHosts.length > 0
        ? t('fleet.nodeReadySelfHoldHosts', {
            version: node.targetVersion ?? '',
            hosts: summary.selfRestartHoldHosts.join(t('fleet.hostSeparator')),
          })
        : t('fleet.nodeReadySelfHold', { version: node.targetVersion ?? '' })
    case 'waiting_idle':
      return fleetWaitingText(node, t)
    case 'awaiting_confirmation':
      if (node.error) return fleetErrorCause(node.error, t)
      return node.unsavedFiles > 0
        ? t('fleet.taskUnsavedSub')
        : node.backgroundTerminals > 0
          ? node.systemdCgroupKill
            ? t('fleet.taskBackgroundCgroupSub')
            : t('fleet.taskBackgroundSub')
          : node.busyTerminals > 0 || node.terminalDetails.length > 0
            ? t('fleet.taskBusyTerminalsSub')
            : t(node.harnessInstalling ? 'dialog.harnessBusy' : 'fleet.taskBusySub')
    case 'awaiting_host': {
      const host = node.isSelf ? t('fleet.thisComputer') : node.name
      const hc = node.hostConfirmation
      if (hc?.kind === 'windows_system' || hc?.platform === 'win32') {
        return t('fleet.taskAuthWindows', { host })
      }
      if (hc?.kind === 'macos_authorization' || hc?.platform === 'darwin') {
        return t('fleet.taskAuthMac', { host })
      }
      return t('fleet.taskAuthGeneric', { host })
    }
    case 'restarting': {
      const host = node.isSelf ? t('fleet.thisComputer') : node.name
      return node.restartTimedOut ? t('fleet.taskTimeoutSub', { host }) : t('fleet.nodeRestarting')
    }
    case 'updated':
      return node.updatedFrom
        ? t('fleet.nodeUpdatedFrom', { from: node.updatedFrom, to: node.currentVersion })
        : t('fleet.nodeUpdated', { version: node.currentVersion })
    case 'failed':
      return fleetErrorCause(node.error, t)
    case 'unknown':
      return t('fleet.nodeUnknown')
    case 'skipped':
      if (node.skipReason === 'version_skipped') {
        return node.status?.skippedInstallsOnQuit
          ? t('version.skippedInstalls')
          : t('version.skippedNote')
      }
      if (node.skipReason === 'container') return t('fleet.nodeContainer')
      if (node.skipReason === 'foreground') return t('fleet.nodeForeground')
      if (node.skipReason === 'old_daemon') return t('fleet.nodeOldDaemon')
      if (node.skipReason === 'link_only') return t('fleet.nodeLinkOnly')
      if (node.skipReason === 'development') return t('fleet.nodeDev')
      if (node.skipReason === 'package_manager') return t('fleet.nodePackageManager')
      if (node.skipReason === 'offline') return t('fleet.nodeOffline')
      return t('fleet.nodeUpToDate')
    default:
      if (node.status?.discardedInstallsOnQuit) {
        return t('version.discardedInstalls', { version: node.status.discardedInstallsOnQuit })
      }
      return shownSkippedVersion(node.status)
        ? t('version.skippedVersion', { version: node.status?.skipped ?? '' })
        : t('fleet.nodeUpToDate')
  }
}

function harnessSubtext(item: FleetHarnessItem, t: TFunction<'updates'>): string {
  const host = item.isSelf ? t('fleet.thisComputer') : item.hostName
  switch (item.phase) {
    case 'installing':
      return `${host} · ${t('review.updating')}`
    case 'queued':
      return `${host} · ${t('review.queued')}`
    case 'waiting':
      return `${host} · ${t('review.waits', { count: Math.max(1, item.running) })}`
    case 'failed':
      return `${host} · ${item.failure?.error || t('fleet.failedCauseGeneric')}`
    case 'manual':
      return `${host} · ${manualUpdateText(t, item.name, item.manual)}`
    case 'updated':
      return `${host} · ${t('review.updatedNote')}`
    case 'skipped':
      return `${host} · ${t('version.skippedNote')}`
    default:
      return host
  }
}

/** Page header for Settings › Updates with permanent Check for updates and batch actions. */
export function UpdatesHero() {
  const { t } = useTranslation(['settings', 'updates'])
  const { t: tUpdates } = useTranslation('updates')
  const onHost = useHostContext()
  const updatable = useHostHas('updates')
  const localStatus = useUpdatesStore((s) => s.status)
  const fleet = useFleetCombinedView()
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE
  const hasRemoteHosts = !isWeb && fleet.summary.nodes.some((n) => !n.isSelf)
  const view = deriveFleetViewModel(fleet, { now, t: tUpdates })
  const localChecking = localStatus?.state.kind === 'checking'
  const extUpdateStatus = useBrowserExtensionUpdatesStore((s) => s.status)
  const extChecking = !isWeb && extUpdateStatus?.checking === true
  const marketChecking = useMarketplaceStore((s) => s.checkingUpdates)
  const [checkingLocal, setCheckingLocal] = useState(false)
  const checking =
    (hasRemoteHosts ? view.checking : localChecking || checkingLocal) ||
    extChecking ||
    marketChecking
  const { phase } = useRefresh({ busy: checking })
  const showActions = shouldShowUpdatesHeroActions({
    hasRemoteHosts,
    updatable,
    statusKind: localStatus?.state.kind ?? null,
  })

  const handleCheckAll = (): void => {
    if (checking) return
    if (hasRemoteHosts) {
      void checkAllFleetUpdates()
    } else {
      setCheckingLocal(true)
      const tasks: Promise<unknown>[] = [checkForUpdates().catch(() => {})]
      // Turned off, they are checked only from the Harnesses page.
      if (!agentChecksOff(useAgentsStore.getState().byId)) {
        tasks.push(
          useAgentsStore
            .getState()
            .checkUpdates()
            .catch(() => {}),
        )
      }
      if (!isWeb && useBrowserExtensionUpdatesStore.getState().status?.hasOfflineExtension) {
        tasks.push(checkBrowserExtensionUpdates().catch(() => {}))
      }
      void Promise.allSettled(tasks).finally(() => setCheckingLocal(false))
    }
    const hasSkills = useSettingsStore.getState().settings.marketplace.skills.length > 0
    void useMarketplaceStore.getState().checkAllUpdates({
      hasSkills,
      checkNative: !isWeb ? () => useNativePluginsStore.getState().checkUpdates() : undefined,
    })
  }

  return (
    <div className="k-updates-head">
      <PageHeader id="settings-updates" title={t('settings:sections.updates')}>
        {t('settings:pages.updates', onHost)}
      </PageHeader>
      {(showActions || (!isWeb && fleet.harnesses.items.length > 0)) && (
        <div className="k-updates-head__actions">
          <SetButton
            variant="secondary"
            size="md"
            icon={<RefreshMark phase={phase} className="size-3.5" />}
            aria-busy={checking}
            onClick={handleCheckAll}
          >
            {t('updates:fleet.checkUpdates')}
          </SetButton>
          {view.state === 'updating' && (
            <SetButton variant="secondary" size="md" onClick={() => void cancelFleetBatch()}>
              {t('updates:fleet.stop')}
            </SetButton>
          )}
          {view.canUpdateAll && view.state !== 'updating' && (
            <SetButton
              variant="primary"
              size="md"
              onClick={() => void startFleetUpdateAllWithHarnesses()}
            >
              {t('updates:fleet.updateAll')}
            </SetButton>
          )}
        </div>
      )}
    </div>
  )
}

/** Inline expandable details panel for confirmation, manual CLI command, or link-only tasks. */
function InlineTaskDrawer({
  task,
  pendingActions,
  onCollapse,
}: {
  task: FleetTaskItem
  pendingActions: Record<string, string>
  onCollapse: () => void
}) {
  const { t } = useTranslation(['updates', 'common'])
  const { t: tUpdates } = useTranslation('updates')
  const { action } = task

  if (action.kind === 'manual-command-dialog') {
    const { node, variant } = action
    const host = node.isSelf ? t('updates:fleet.thisComputer') : node.name
    const command =
      task.manualCommand ??
      node.manualCommand ??
      (variant === 'container' ? containerManualUpdateCommand(node.targetVersion) : 'kettu update')
    return (
      <div className="k-fleet-drawer">
        <p className="k-fleet-drawer__text">
          {variant === 'container'
            ? t('updates:fleet.dialogContainerBody', { host })
            : variant === 'foreground'
              ? t('updates:fleet.dialogForegroundBody', { host })
              : t('updates:fleet.dialogOldDaemonBody', { host })}
        </p>
        <CommandLine command={command} wrap />
      </div>
    )
  }

  if (action.kind === 'link-only-dialog') {
    const { node } = action
    const host = node.isSelf ? t('updates:fleet.thisComputer') : node.name
    const version = node.targetVersion ?? ''
    return (
      <div className="k-fleet-drawer">
        <p className="k-fleet-drawer__text">
          {t('updates:fleet.dialogLinkOnlyBody', { host, version })}
        </p>
      </div>
    )
  }

  if (action.kind !== 'confirm-dialog') return null

  const { node } = action
  const conf = node.confirmation
  const host = node.isSelf ? t('updates:fleet.thisComputer') : node.name
  const hasUnsaved = node.unsavedFiles > 0
  const hasBackground = node.backgroundTerminals > 0
  const hasTerminals = node.busyTerminals > 0 || node.terminalDetails.length > 0
  const pendingAction = node.id ? pendingActions[node.id] : undefined
  const busy = Boolean(pendingAction)
  const confirmError = node.error ? fleetErrorCause(node.error, tUpdates) : null
  const remainingTerminals = Math.max(0, node.busyTerminals - node.terminalDetails.length)

  const body = hasUnsaved
    ? t('updates:fleet.dialogUnsavedBody', { host, count: node.unsavedFiles })
    : hasBackground
      ? node.systemdCgroupKill
        ? t('updates:fleet.dialogBackgroundCgroupBody', { count: node.backgroundTerminals })
        : t('updates:fleet.dialogBackgroundBody', { host, count: node.backgroundTerminals })
      : hasTerminals
        ? t('updates:fleet.dialogBusyTerminalsBody')
        : t(node.harnessInstalling ? 'updates:dialog.harnessBusy' : 'updates:fleet.dialogBusyBody')

  const handleConfirm = async (choice: 'now' | 'whenIdle'): Promise<void> => {
    if (!node.id || !conf) return
    const settled = await confirmFleetNode(node.id, conf.requestId, choice)
    if (settled) onCollapse()
  }

  const handleSkip = async (): Promise<void> => {
    if (!node.id) return
    const skipped = await skipFleetNode(node.id)
    if (skipped) onCollapse()
  }

  return (
    <div className="k-fleet-drawer">
      <p className="k-fleet-drawer__text">{body}</p>
      {node.terminalDetails.length > 0 && (
        <ul className="flex max-h-44 flex-col gap-1.5 overflow-y-auto rounded-lg border border-border-subtle bg-surface px-3 py-2 text-caption">
          {node.terminalDetails.map((detail, index) => {
            const project = detail.projectPath
              ? detail.projectPath.split(/[\\/]/).filter(Boolean).at(-1)
              : null
            return (
              <li
                key={`${detail.pid ?? 'term'}-${index}-${detail.title}`}
                className="flex items-center gap-2 text-primary"
              >
                <Glyph icon={ComputerTerminal01Icon} size={12} className="shrink-0 text-tertiary" />
                <span className="min-w-0 flex-1 truncate font-mono text-[calc(11px*var(--ui-scale))]">
                  {detail.title}
                </span>
                {project && (
                  <span className="max-w-24 shrink-0 truncate text-[calc(11px*var(--ui-scale))] text-tertiary">
                    {project}
                  </span>
                )}
                {detail.pid && (
                  <span className="shrink-0 font-mono text-[calc(11px*var(--ui-scale))] text-tertiary tabular">
                    PID {detail.pid}
                  </span>
                )}
                <span
                  className={cn(
                    'shrink-0 text-[calc(11px*var(--ui-scale))]',
                    detail.background ? 'font-medium text-danger' : 'text-tertiary',
                  )}
                >
                  {detail.background
                    ? t('updates:fleet.backgroundTag')
                    : t('updates:fleet.terminalTag')}
                </span>
              </li>
            )
          })}
          {remainingTerminals > 0 && (
            <li className="pl-5 text-[calc(11px*var(--ui-scale))] text-tertiary">
              {t('updates:fleet.moreTerminals', { count: remainingTerminals })}
            </li>
          )}
        </ul>
      )}
      {confirmError && <ControlError error={confirmError} wrap />}
      <div className="k-fleet-drawer__actions">
        {node.id && (
          <SetButton
            variant="ghost"
            size="sm"
            loading={pendingAction === 'confirm:cancel'}
            disabled={busy && pendingAction !== 'confirm:cancel'}
            onClick={() => void handleSkip()}
          >
            {t('updates:fleet.skipHost')}
          </SetButton>
        )}
        {!hasUnsaved && conf?.choices.includes('whenIdle') && (
          <SetButton
            variant="secondary"
            size="sm"
            loading={pendingAction === 'confirm:whenIdle'}
            disabled={busy && pendingAction !== 'confirm:whenIdle'}
            onClick={() => void handleConfirm('whenIdle')}
          >
            {t('updates:fleet.restartWhenIdle')}
          </SetButton>
        )}
        {conf?.choices.includes('now') && (
          <SetButton
            variant={hasUnsaved || hasBackground ? 'destructive' : 'primary'}
            size="sm"
            loading={pendingAction === 'confirm:now'}
            disabled={busy && pendingAction !== 'confirm:now'}
            onClick={() => void handleConfirm('now')}
          >
            {hasUnsaved
              ? t('updates:fleet.restartWithoutSaving')
              : hasBackground
                ? t('updates:fleet.stopAndRestart')
                : t('updates:fleet.restartNow')}
          </SetButton>
        )}
      </div>
    </div>
  )
}

function isExpandableTask(task: FleetTaskItem): boolean {
  return (
    task.action.kind === 'confirm-dialog' ||
    task.action.kind === 'manual-command-dialog' ||
    task.action.kind === 'link-only-dialog'
  )
}

/** Quiet summary row for connected offline Kettu browser extensions; hidden for built-in-only users. */
function BrowserExtensionUpdatesGroup() {
  const { t } = useTranslation('updates')
  const status = useBrowserExtensionUpdatesStore((s) => s.status)
  if (isWeb || !status?.hasOfflineExtension) return null
  const offer = deriveBrowserExtensionUpdateOffer(status)

  if (offer) {
    const first = offer.instances[0]
    const sub =
      offer.instances.length === 1 && first
        ? t('browserExtension.newVersionSub', {
            browser: `${first.browserName} · ${first.profileName}`,
          })
        : t('browserExtension.newVersionSubMany', {
            browsers: offer.browsers.join(t('fleet.hostSeparator')),
            count: offer.instances.length,
          })
    return (
      <section className="k-group" aria-label={t('browserExtension.groupTitle')}>
        <GroupLabel
          group={{
            id: 'browser-extension-updates',
            label: t('browserExtension.groupTitle'),
          }}
        />
        <div className="ui-sg-card k-fleet-card">
          <div className="k-row">
            <div className="ui-sg-row">
              <div className="ui-sg-label">
                <b className="k-row-title">
                  <span className="k-dot" data-tone="new" aria-hidden="true" />
                  <span>{t('browserExtension.newVersionAvailable')}</span>
                  <span className="k-fleet-ver">{offer.versionsText}</span>
                </b>
                <small>{sub}</small>
              </div>
              <div className="ui-sg-control k-fleet-actions">
                <SetButton variant="ghost" size="sm" onClick={() => openSettings('browser')}>
                  {t('browserExtension.browserSettings')}
                </SetButton>
                <SetButton
                  variant="primary"
                  size="sm"
                  onClick={() => openBrowserExtensionUpdateDialog(offer.primaryTarget)}
                >
                  {t('browserExtension.updateToVersion', { version: offer.version })}
                </SetButton>
              </div>
            </div>
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className="k-group" aria-label={t('browserExtension.groupTitle')}>
      <GroupLabel
        group={{
          id: 'browser-extension-updates',
          label: t('browserExtension.groupTitle'),
        }}
      />
      <div className="ui-sg-card k-fleet-card">
        <div className="k-row">
          <div className="ui-sg-row">
            <div className="ui-sg-label">
              <b className="k-row-title">
                <span className="k-ok">
                  <Icon icon={Tick02Icon} size={14} />
                </span>
                <span>{t('browserExtension.upToDate')}</span>
                {status.latest && <span className="k-fleet-ver">v{status.latest.version}</span>}
              </b>
              <small>
                {status.checkedAt !== null
                  ? t('browserExtension.upToDateSub')
                  : t('browserExtension.upToDateUncheckedSub')}
              </small>
            </div>
            <div className="ui-sg-control">
              <SetButton
                variant="secondary"
                size="sm"
                iconRight={<Icon icon={ArrowRight01Icon} size={13} />}
                onClick={() => openSettings('browser')}
              >
                {t('browserExtension.browserSettings')}
              </SetButton>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

/** Main body of Settings › Updates: Needs attention, Kettu (all computers) and Agent harnesses. */
export function UpdatesOverview() {
  const { t } = useTranslation(['updates', 'settings', 'common'])
  const { t: tUpdates } = useTranslation('updates')
  const status = useUpdatesStore((s) => s.status)
  const isLocalBeta = useIsLocalBetaBuild()
  const updatable = useHostHas('updates')
  const fleet = useFleetCombinedView()
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const flash = useContext(FlashContext)
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE
  const [expandedTasks, setExpandedTasks] = useState<Record<string, boolean>>({})
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({})
  const [lastFlash, setLastFlash] = useState<string | null>(null)
  const [confirmNow, setConfirmNow] = useState<FleetHarnessNowTarget | null>(null)
  const [shownConfirmNow, setShownConfirmNow] = useState<FleetHarnessNowTarget | null>(null)

  useEffect(() => {
    if (!isWeb) void refreshBetaStatus(true)
  }, [])

  const hasRemoteHosts = !isWeb && fleet.summary.nodes.some((n) => !n.isSelf)
  const view = deriveFleetViewModel(fleet, { now, t: tUpdates })
  const groups = deriveFleetCardGroups(fleet.summary, fleet.harnesses, {
    cardState: view.state,
    canUpdateAll: view.canUpdateAll,
  })
  const activeConfirmNow = resolveActiveWaitingHarnessTarget(groups.harnessItems, confirmNow)
  if (confirmNow && !activeConfirmNow) {
    setConfirmNow(null)
  } else if (activeConfirmNow && activeConfirmNow !== shownConfirmNow) {
    setShownConfirmNow(activeConfirmNow)
  }

  // Auto-expand the focused task or manual-command computer row when jumped from the sidebar card
  // or Settings › Remote access.
  if (flash !== lastFlash) {
    setLastFlash(flash)
    if (flash) {
      const matchedTask = view.tasks.find((task) => task.focusRow === flash)
      if (matchedTask && isExpandableTask(matchedTask) && !expandedTasks[matchedTask.id]) {
        setExpandedTasks((prev) => ({ ...prev, [matchedTask.id]: true }))
      } else {
        const matchedNode = fleet.summary.nodes.find((node) => fleetNodeRowId(node.id) === flash)
        if (matchedNode) {
          const key = nodeKeyOf(matchedNode)
          const isCmd =
            isManualDaemonSkipReason(matchedNode.skipReason) ||
            (matchedNode.phase === 'failed' && matchedNode.error === 'update_foreground')
          if (isCmd && !expandedNodes[key]) {
            setExpandedNodes((prev) => ({ ...prev, [key]: true }))
          }
        }
      }
    }
  }

  const checksOff = useAgentsStore((s) => agentChecksOff(s.byId))
  const harnessRows = [...groups.harnessItems, ...groups.skippedHarnessItems]
  const skippedCount = groups.skippedHarnessItems.length
  // A jump to a harness that is no longer listed lands on the card.
  const harnessCardFlash =
    flash?.startsWith('fleet-harness:') &&
    !harnessRows.some((item) => fleetHarnessRowId(item.hostId, item.agentId) === flash)
      ? flash
      : undefined
  const harnessGroupSection = !isWeb ? (
    <section className="k-group" aria-label={t('updates:fleet.harnessGroupTitle')}>
      <GroupLabel
        group={{
          id: 'agent-harnesses',
          label: t('updates:fleet.harnessGroupTitle'),
          count: groups.harnessItems.length > 0 ? groups.harnessItems.length : undefined,
          actions:
            groups.harnessTriggerableItems.length > 0 ? (
              <SetButton
                variant="secondary"
                size="sm"
                onClick={() => void startFleetUpdateAllHarnesses()}
              >
                {t('updates:fleet.updateAllHarnesses')}
              </SetButton>
            ) : undefined,
        }}
      />
      <div
        data-setting-row={harnessCardFlash}
        data-pulse-focus={harnessCardFlash !== undefined || undefined}
        className="ui-sg-card k-fleet-card"
      >
        {groups.harnessItems.length === 0 && (
          <div className="k-row">
            <div className="ui-sg-row">
              <div className="ui-sg-label">
                <b className="k-row-title">
                  {!checksOff && skippedCount === 0 && (
                    <span className="k-ok">
                      <Icon icon={Tick02Icon} size={14} />
                    </span>
                  )}
                  {skippedCount > 0
                    ? t('updates:fleet.harnessesSkipped', { count: skippedCount })
                    : t(
                        checksOff
                          ? 'updates:fleet.harnessChecksOff'
                          : 'updates:fleet.allHarnessesUpToDate',
                      )}
                </b>
              </div>
              <div className="ui-sg-control">
                <SetButton variant="secondary" size="sm" onClick={() => openSettings('harnesses')}>
                  {t('updates:fleet.manageHarnesses')}
                </SetButton>
              </div>
            </div>
          </div>
        )}
        {harnessRows.map((item) => {
          const harnessRowId = fleetHarnessRowId(item.hostId, item.agentId)
          return (
            <div
              className="k-row"
              key={`harness:${item.key}`}
              data-setting-row={harnessRowId}
              data-pulse-focus={flash === harnessRowId || undefined}
            >
              <div className="k-fleet-item">
                <UpdateMark agentId={item.agentId} size={18} />
                <div className="ui-sg-label k-fleet-node-label">
                  <b className="k-fleet-node-title">
                    {item.phase === 'failed' && (
                      <span className="k-dot" data-tone="bad" aria-hidden="true" />
                    )}
                    {item.phase === 'manual' && (
                      <span className="k-dot" data-tone="warn" aria-hidden="true" />
                    )}
                    <span className="truncate">{item.name}</span>
                    {item.versions && <span className="k-fleet-ver">{item.versions}</span>}
                  </b>
                  <small>{harnessSubtext(item, tUpdates)}</small>
                </div>
                <div className="ui-sg-control k-fleet-actions">
                  {(item.phase === 'available' || item.phase === 'manual') && (
                    <SetButton
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        skipFleetHarnessUpdates([{ hostId: item.hostId, agentId: item.agentId }])
                      }
                    >
                      {t('updates:version.skip')}
                    </SetButton>
                  )}
                  {item.phase === 'skipped' && (
                    <SetButton
                      variant="ghost"
                      size="sm"
                      onClick={() => unskipFleetHarnessUpdate(item.hostId, item.agentId)}
                    >
                      {t('updates:version.stopSkipping')}
                    </SetButton>
                  )}
                  {(item.phase === 'available' || (item.phase === 'skipped' && item.offer)) && (
                    <SetButton
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        void requestFleetHarnessUpdates([
                          { hostId: item.hostId, agentId: item.agentId },
                        ])
                      }
                    >
                      {item.phase === 'skipped'
                        ? t('updates:version.updateAnyway')
                        : t('updates:harness.update')}
                    </SetButton>
                  )}
                  {item.phase === 'failed' && (
                    <>
                      <SetButton
                        variant="ghost"
                        size="sm"
                        onClick={() => skipFailedFleetHarness(item.hostId, item.agentId)}
                      >
                        {t('updates:review.skip')}
                      </SetButton>
                      {item.failure?.network && (
                        <SetButton
                          variant="ghost"
                          size="sm"
                          onClick={() => openProxySettings(item.hostId)}
                        >
                          {t('settings:agents.task.proxySettings')}
                        </SetButton>
                      )}
                      <SetButton
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          retryFleetHarnessUpdate(
                            item.hostId,
                            item.agentId,
                            item.failure?.retry ?? 'package',
                          )
                        }
                      >
                        {item.failure?.network
                          ? t('settings:agents.task.tryAgain')
                          : t('updates:harness.retry')}
                      </SetButton>
                    </>
                  )}
                  {item.phase === 'installing' && (
                    <>
                      <TurnDots phase="working" className="size-3" />
                      <SetButton
                        variant="ghost"
                        size="sm"
                        onClick={() => stopFleetHarnessUpdate(item.hostId, item.agentId)}
                      >
                        {t('updates:fleet.stop')}
                      </SetButton>
                    </>
                  )}
                  {item.phase === 'waiting' && (
                    <>
                      <SetButton
                        variant="ghost"
                        size="sm"
                        onClick={() => forgetFleetHarnessUpdate(item.hostId, item.agentId)}
                      >
                        {t('updates:harness.dontWait')}
                      </SetButton>
                      <SetButton
                        variant="secondary"
                        size="sm"
                        onClick={() => setConfirmNow(fleetHarnessNowTargetOf(item))}
                      >
                        {t('updates:harness.now')}
                      </SetButton>
                    </>
                  )}
                  {item.phase === 'queued' && (
                    <span className="k-fleet-hosts">{t('updates:review.queued')}</span>
                  )}
                  {(item.phase === 'manual' || (item.phase === 'skipped' && !item.offer)) && (
                    <SetButton
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        openHostSettingsItem(item.hostId, 'harnesses', harnessOf(item.agentId))
                      }
                    >
                      {t('updates:fleet.openSettings')}
                    </SetButton>
                  )}
                  {item.phase === 'updated' && (
                    <span className="k-fleet-done-tag">
                      <Icon icon={Tick02Icon} size={13} />
                      {t('updates:review.updated')}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  ) : null

  // Single-computer (or web) view: Kettu status, local agent harnesses, and extensions summary.
  if (!hasRemoteHosts) {
    const selfRowId = fleetNodeRowId(null)
    return (
      <div className="k-groups">
        <div
          data-setting-row={flash === selfRowId ? selfRowId : FLEET_UPDATE_ROW}
          data-pulse-focus={
            flash === FLEET_UPDATE_ROW || flash === selfRowId || flash === 'update' || undefined
          }
          className="ui-sg-card k-fleet-card"
        >
          <div className="k-row">
            <div className="k-block">
              {updatable === false ? (
                <NoUpdates />
              ) : (
                <UpdateRow status={status} hideCrossHost hideCheck showBeta />
              )}
            </div>
          </div>
        </div>
        {harnessGroupSection}
        <BrowserExtensionUpdatesGroup />
        {shownConfirmNow && (
          <UpdateNowDialog
            agentId={shownConfirmNow.agentId}
            name={shownConfirmNow.name}
            hostId={shownConfirmNow.hostId}
            hostName={shownConfirmNow.hostName}
            open={activeConfirmNow !== null}
            onOpenChange={(open) => {
              if (!open) setConfirmNow(null)
            }}
          />
        )}
      </div>
    )
  }

  const toggleTask = (id: string): void => {
    setExpandedTasks((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const toggleNode = (key: string): void => {
    setExpandedNodes((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const runTask = (task: FleetTaskItem): void => {
    if (isExpandableTask(task)) {
      toggleTask(task.id)
      return
    }
    const { action } = task
    switch (action.kind) {
      case 'retry-client':
        void retryFleetNode(action.hostId)
        return
      case 'retry-harness':
        retryFleetHarnessUpdate(action.hostId, action.agentId, action.route)
        return
      case 'confirm-commands':
        void confirmPendingHostCommands(action.items)
        return
      case 'restart-self':
        restartLocalToFinish()
        return
      case 'restart-remote':
        void restartFleetNodeNow(action.hostId)
        return
      case 'check-host':
        void syncRemoteHostUpdates(action.hostId)
        return
      case 'reconnect':
        void reconnectFleetNode(action.hostId)
        return
      case 'download-self':
        void window.kettu.updates.download()
        return
      case 'open-harness-settings':
        openHostSettingsItem(action.hostId, 'harnesses', harnessOf(action.agentId))
        return
    }
  }

  const skipTask = (task: FleetTaskItem): void => {
    const { skipAction } = task
    if (!skipAction) return
    switch (skipAction.kind) {
      case 'skip-client':
        void skipFleetNode(skipAction.hostId)
        return
      case 'skip-failed-harness':
        skipFailedFleetHarness(skipAction.hostId, skipAction.agentId)
        return
      case 'skip-harness':
        skipFleetHarnessUpdates([{ hostId: skipAction.hostId, agentId: skipAction.agentId }])
        return
      case 'skip-confirm-commands':
        dismissPendingConfirmHarnesses(skipAction.items)
        skipFleetHarnessUpdates(
          skipAction.items.map(({ hostId, agentId }) => ({ hostId, agentId })),
        )
        return
    }
  }

  const allKettuNodes = fleet.summary.nodes

  return (
    <div className="k-groups">
      {/* 1. Needs attention — pinned at the very top whenever actionable blockers exist */}
      {view.tasks.length > 0 && (
        <section className="k-group" aria-label={t('updates:fleet.attentionGroupTitle')}>
          <GroupLabel
            group={{
              id: 'attention',
              label: t('updates:fleet.attentionGroupTitle'),
              count: view.tasks.length,
            }}
          />
          <div
            data-setting-row={FLEET_UPDATE_ROW}
            data-pulse-focus={flash === FLEET_UPDATE_ROW || undefined}
            className="ui-sg-card k-fleet-card"
          >
            {view.tasks.map((task) => {
              const busy = Boolean(task.pendingKey && pendingActions[task.pendingKey])
              const expandable = isExpandableTask(task)
              const expanded = Boolean(expandable && expandedTasks[task.id])
              const buttonLabel = expanded
                ? task.action.kind === 'manual-command-dialog'
                  ? t('updates:fleet.hideCommand')
                  : t('updates:fleet.collapseDetails')
                : task.actionLabel

              return (
                <div
                  key={task.id}
                  data-setting-row={task.focusRow}
                  data-pulse-focus={flash === task.focusRow || undefined}
                  className="k-row"
                >
                  <div className="ui-sg-row k-fleet-task">
                    <div className="ui-sg-label">
                      <b>
                        <span className="k-dot" data-tone={task.tone} aria-hidden="true" />
                        <span>{task.title}</span>
                      </b>
                      <small>{task.sub}</small>
                    </div>
                    <div className="ui-sg-control k-fleet-actions">
                      {task.skipAction && (
                        <SetButton
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => skipTask(task)}
                        >
                          {t('updates:review.skip')}
                        </SetButton>
                      )}
                      <SetButton
                        variant={task.primary ? 'primary' : 'secondary'}
                        size="sm"
                        loading={busy && !expanded}
                        disabled={busy && expanded}
                        aria-expanded={expandable ? expanded : undefined}
                        onClick={() => runTask(task)}
                      >
                        {buttonLabel}
                      </SetButton>
                    </div>
                  </div>
                  {expanded && (
                    <InlineTaskDrawer
                      task={task}
                      pendingActions={pendingActions}
                      onCollapse={() => toggleTask(task.id)}
                    />
                  )}
                </div>
              )
            })}
          </div>
          {view.selfRestartHeld && (
            <GroupNote>
              {view.selfRestartHoldHosts.length > 0
                ? t('updates:fleet.subSelfHoldWaitingHosts', {
                    hosts: view.selfRestartHoldHosts.join(t('updates:fleet.hostSeparator')),
                  })
                : t('updates:fleet.subSelfHoldWaiting')}
            </GroupNote>
          )}
        </section>
      )}

      {/* 2. Kettu clients — this computer + every paired / SSH desktop or daemon */}
      <section className="k-group" aria-label={t('updates:fleet.kettuGroupTitle')}>
        <GroupLabel
          group={{
            id: 'kettu-clients',
            label: t('updates:fleet.kettuGroupTitle'),
            count: allKettuNodes.length,
            actions:
              groups.kettuTriggerableNodes.length > 0 ? (
                <SetButton variant="secondary" size="sm" onClick={() => void startFleetUpdateAll()}>
                  {t('updates:fleet.updateAllKettu')}
                </SetButton>
              ) : undefined,
          }}
        />
        <div
          data-setting-row={view.tasks.length === 0 ? FLEET_UPDATE_ROW : undefined}
          data-pulse-focus={
            (view.tasks.length === 0 && flash === FLEET_UPDATE_ROW) ||
            flash === 'update' ||
            undefined
          }
          className="ui-sg-card k-fleet-card"
        >
          {view.state === 'updating' && (
            <Bar
              className="k-fleet-progress"
              value={view.progressPercent}
              least={6}
              label={view.title}
            />
          )}
          {allKettuNodes.map((node) => {
            const key = nodeKeyOf(node)
            const rowId = fleetNodeRowId(node.id)
            const busy = Boolean(pendingActions[key])
            const hostLabel = node.isSelf ? node.name || t('updates:fleet.thisComputer') : node.name
            const tone = nodeTone(node)
            const isManualDaemon = isManualDaemonSkipReason(node.skipReason)
            const isForeground = node.phase === 'failed' && node.error === 'update_foreground'
            const inlineCommand =
              isManualDaemon || isForeground
                ? (node.manualCommand ??
                  (node.skipReason === 'container'
                    ? containerManualUpdateCommand(node.targetVersion)
                    : 'kettu update'))
                : null
            const commandOpen = Boolean(inlineCommand && expandedNodes[key])
            const confirmTask =
              node.phase === 'awaiting_confirmation'
                ? (view.tasks.find(
                    (task) => task.action.kind === 'confirm-dialog' && task.hostId === node.id,
                  ) ?? null)
                : null

            return (
              <div
                key={`kettu:${key}`}
                data-setting-row={rowId}
                data-pulse-focus={flash === rowId || undefined}
                className="k-row"
              >
                <div className="k-fleet-node">
                  <div className="k-fleet-node-line">
                    <div className="k-fleet-node-main">
                      <DeviceTile icon={<HostIcon platform={node.platform} />} />
                      <div className="ui-sg-label k-fleet-node-label">
                        <b className="k-fleet-node-title">
                          {tone && <span className="k-dot" data-tone={tone} aria-hidden="true" />}
                          <span className="truncate">{hostLabel}</span>
                          {node.isSelf && <Pill>{t('settings:hosts.self.badge')}</Pill>}
                          <span className="k-fleet-ver">{nodeVersionTransition(node)}</span>
                          {(node.isSelf ? isLocalBeta : node.status?.channel === 'beta') && (
                            <BetaChannelPill />
                          )}
                        </b>
                        {node.phase === 'downloading' ? (
                          <span className="k-meter">
                            <Bar
                              className="k-meter__bar k-meter__bar--long"
                              value={node.progress ?? 0}
                              least={4}
                              label={t('updates:fleet.nodeDownloading', {
                                version: node.targetVersion ?? '',
                                percent: node.progress ?? 0,
                              })}
                            />
                            <span className="k-num">{node.progress ?? 0}%</span>
                          </span>
                        ) : (
                          <small>{nodeSubtext(node, tUpdates, fleet.summary)}</small>
                        )}
                      </div>
                    </div>
                    <div className="ui-sg-control k-fleet-actions">
                      {node.isSelf && status?.current && (
                        <SetButton
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            openReleaseNotes({
                              ...resolveSelfFleetReleaseNotesTarget({
                                currentVersion: status.current,
                                targetVersion: node.targetVersion,
                                phase: node.phase,
                                localState: status.state,
                              }),
                              overDialog: true,
                            })
                          }
                        >
                          {t('updates:whatsNew')}
                        </SetButton>
                      )}
                      {(node.phase === 'available' || node.phase === 'ready') &&
                        skippableVersion(node.status) && (
                          <SetButton
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => void skipVersionOn([node.id])}
                          >
                            {t('updates:version.skip')}
                          </SetButton>
                        )}
                      {(node.phase === 'skipped' ||
                        node.phase === 'uptodate' ||
                        node.phase === 'unknown') &&
                        node.skipReason !== 'offline' &&
                        shownSkippedVersion(node.status) && (
                          <SetButton
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => void stopSkippingOn(node.id)}
                          >
                            {t('updates:version.stopSkipping')}
                          </SetButton>
                        )}
                      {node.skipReason === 'version_skipped' && (
                        <SetButton
                          variant="secondary"
                          size="sm"
                          loading={busy}
                          onClick={() =>
                            node.status?.state.kind === 'ready' && node.id
                              ? void restartFleetNodeNow(node.id)
                              : void updateFleetNode(node.id)
                          }
                        >
                          {node.status?.state.kind === 'ready'
                            ? t('updates:app.restart')
                            : node.channel === 'manual-link'
                              ? t('updates:app.download')
                              : t('updates:version.updateAnyway')}
                        </SetButton>
                      )}
                      {node.phase === 'available' && (
                        <SetButton
                          variant="primary"
                          size="sm"
                          loading={busy}
                          onClick={() => void updateFleetNode(node.id)}
                        >
                          {t('updates:app.update')}
                        </SetButton>
                      )}
                      {node.phase === 'ready' && (
                        <SetButton
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            node.isSelf
                              ? restartLocalToFinish()
                              : void restartFleetNodeNow(node.id!)
                          }
                        >
                          {t('updates:app.restart')}
                        </SetButton>
                      )}
                      {node.phase === 'ready_self_hold' && !fleet.summary.shouldHoldSelfRestart && (
                        <SetButton
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          onClick={restartLocalToFinish}
                        >
                          {t('updates:app.restart')}
                        </SetButton>
                      )}
                      {node.phase === 'downloading' && (
                        <SetButton
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void cancelFleetNode(node.id)}
                        >
                          {t('common:actions.cancel')}
                        </SetButton>
                      )}
                      {node.phase === 'checking' && <TurnDots phase="working" className="size-3" />}
                      {node.phase === 'waiting_idle' && (
                        <>
                          <SetButton
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => void cancelFleetNode(node.id)}
                          >
                            {t('common:actions.cancel')}
                          </SetButton>
                          {node.id && (
                            <SetButton
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => void restartFleetNodeNow(node.id!)}
                            >
                              {t('updates:fleet.restartNow')}
                            </SetButton>
                          )}
                        </>
                      )}
                      {node.phase === 'restarting' &&
                        (node.restartTimedOut && node.id ? (
                          <SetButton
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => void reconnectFleetNode(node.id!)}
                          >
                            {t('updates:fleet.reconnect')}
                          </SetButton>
                        ) : (
                          <TurnDots phase="working" className="size-3" />
                        ))}
                      {node.phase === 'awaiting_confirmation' &&
                        (confirmTask ? (
                          <SetButton
                            variant="secondary"
                            size="sm"
                            loading={busy}
                            onClick={() => toggleTask(confirmTask.id)}
                          >
                            {t('updates:fleet.resolve')}
                          </SetButton>
                        ) : (
                          node.id && (
                            <SetButton
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => void syncRemoteHostUpdates(node.id!)}
                            >
                              {t('updates:fleet.checkStatus')}
                            </SetButton>
                          )
                        ))}
                      {node.phase === 'awaiting_host' && node.id && (
                        <SetButton
                          variant="secondary"
                          size="sm"
                          disabled={busy}
                          onClick={() => void syncRemoteHostUpdates(node.id!)}
                        >
                          {t('updates:fleet.checkStatus')}
                        </SetButton>
                      )}
                      {node.phase === 'failed' &&
                        (inlineCommand ? (
                          <>
                            <SetButton
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onClick={() => void skipFleetNode(node.id)}
                            >
                              {t('updates:review.skip')}
                            </SetButton>
                            <SetButton
                              variant="secondary"
                              size="sm"
                              aria-expanded={commandOpen}
                              onClick={() => toggleNode(key)}
                            >
                              {commandOpen
                                ? t('updates:fleet.hideCommand')
                                : t('updates:fleet.viewCommand')}
                            </SetButton>
                          </>
                        ) : (
                          <>
                            <SetButton
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onClick={() => void skipFleetNode(node.id)}
                            >
                              {t('updates:review.skip')}
                            </SetButton>
                            <SetButton
                              variant="secondary"
                              size="sm"
                              loading={busy}
                              onClick={() => void retryFleetNode(node.id)}
                            >
                              {t('updates:harness.retry')}
                            </SetButton>
                          </>
                        ))}
                      {node.phase === 'skipped' && inlineCommand && (
                        <SetButton
                          variant="secondary"
                          size="sm"
                          aria-expanded={commandOpen}
                          onClick={() => toggleNode(key)}
                        >
                          {commandOpen
                            ? t('updates:fleet.hideCommand')
                            : t('updates:fleet.viewCommand')}
                        </SetButton>
                      )}
                      {node.phase === 'skipped' &&
                        node.skipReason === 'link_only' &&
                        node.isSelf && (
                          <SetButton
                            variant="secondary"
                            size="sm"
                            onClick={() => void window.kettu.updates.download()}
                          >
                            {t('updates:app.download')}
                          </SetButton>
                        )}
                      {node.phase === 'unknown' && node.id && (
                        <SetButton
                          variant="secondary"
                          size="sm"
                          loading={busy}
                          onClick={() => void checkFleetNode(node.id!)}
                        >
                          {t('updates:fleet.checkOne')}
                        </SetButton>
                      )}
                      {node.phase === 'uptodate' && !node.status?.discardedInstallsOnQuit && (
                        <span className="k-fleet-done-tag">
                          <Icon icon={Tick02Icon} size={13} />
                          {t('updates:fleet.nodeUpToDate')}
                        </span>
                      )}
                      {node.phase === 'updated' && (
                        <span className="k-fleet-done-tag">
                          <Icon icon={Tick02Icon} size={13} />
                          {t('updates:review.updated')}
                        </span>
                      )}
                      {node.phase === 'skipped' && node.skipReason === 'offline' && (
                        <Pill>{t('updates:fleet.nodeOffline')}</Pill>
                      )}
                    </div>
                  </div>
                  {commandOpen && inlineCommand && (
                    <div className="k-fleet-inline-cmd">
                      <CommandLine command={inlineCommand} wrap />
                    </div>
                  )}
                  {node.status?.discardedInstallsOnQuit && node.phase !== 'uptodate' && (
                    <div className="k-beta-inline-note" role="status">
                      <Icon icon={InformationCircleIcon} size={13} />
                      <span>
                        {t('updates:version.discardedInstalls', {
                          version: node.status.discardedInstallsOnQuit,
                        })}
                      </span>
                    </div>
                  )}
                  {node.isSelf && <BetaVerificationWell />}
                </div>
              </div>
            )
          })}
        </div>
        <GroupNote>{t('updates:fleet.detailsNote')}</GroupNote>
      </section>

      {/* 3. Agent harnesses across all online computers */}
      {harnessGroupSection}

      {/* 4. Offline browser extension */}
      <BrowserExtensionUpdatesGroup />
      {shownConfirmNow && (
        <UpdateNowDialog
          agentId={shownConfirmNow.agentId}
          name={shownConfirmNow.name}
          hostId={shownConfirmNow.hostId}
          hostName={shownConfirmNow.hostName}
          open={activeConfirmNow !== null}
          onOpenChange={(open) => {
            if (!open) setConfirmNow(null)
          }}
        />
      )}
    </div>
  )
}
