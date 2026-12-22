// Cross-computer update card for Settings > Remote access and summary line for Settings > About.
// Splits Kettu client updates and Agent Harness updates into distinct groups with per-computer
// update controls, group-level batch triggers, permanent Check for updates, and inline command
// disclosure for legacy daemons that cannot self-update remotely.

import { useContext, useEffect, useState } from 'react'
import { ComputerTerminal01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  deriveFleetCardGroups,
  FLEET_UPDATE_ROW,
  fleetHarnessNowTargetOf,
  resolveActiveWaitingHarnessTarget,
  type FleetHarnessItem,
  type FleetHarnessNowTarget,
} from '@shared/fleet-harness-updates'
import {
  canAnswerUpdateConfirmation,
  containerManualUpdateCommand,
  isActionableManualSkipReason,
  isManualDaemonSkipReason,
  type FleetNodeSnapshot,
  type FleetSummary,
} from '@shared/fleet-updates'
import { Icon } from '@renderer/components/affect/app-shell'
import { CommandLine } from '@renderer/components/command-line'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { SetButton } from '@renderer/features/settings/controls'
import {
  openFleetUpdatesSettings,
  openHostSettingsItem,
} from '@renderer/features/settings/host-sections'
import { FlashContext } from '@renderer/features/settings/model'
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
  useFleetSummary,
  useFleetUpdatesStore,
} from '@renderer/stores/fleet-updates'
import { useIsLocalBetaBuild } from '@renderer/stores/updates'
import { BetaChannelPill } from './beta-verification-well'
import {
  deriveFleetViewModel,
  fleetErrorCause,
  fleetWaitingText,
  type FleetTaskItem,
} from './fleet-view-model'
import {
  forgetFleetHarnessUpdate,
  requestFleetHarnessUpdates,
  retryFleetHarnessUpdate,
  skipFailedFleetHarness,
  skipFleetHarnessUpdates,
  stopFleetHarnessUpdate,
} from './harness-updates'
import { manualUpdateText } from './manual-update'
import { UpdateMark, UpdateNowDialog } from './update-parts'

const MINUTE = 60_000

export type ActiveFleetDialog =
  | { kind: 'confirm'; node: FleetNodeSnapshot }
  | {
      kind: 'manual-command'
      node: FleetNodeSnapshot
      variant: 'old_daemon' | 'foreground' | 'container'
    }
  | { kind: 'link-only'; node: FleetNodeSnapshot }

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
    isActionableManualSkipReason(node.skipReason)
  ) {
    return 'warn'
  }
  if (node.phase === 'ready' || node.phase === 'ready_self_hold') return 'new'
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
            : t('fleet.taskBusySub')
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
      if (node.skipReason === 'container') return t('fleet.nodeContainer')
      if (node.skipReason === 'foreground') return t('fleet.nodeForeground')
      if (node.skipReason === 'old_daemon') return t('fleet.nodeOldDaemon')
      if (node.skipReason === 'link_only') return t('fleet.nodeLinkOnly')
      if (node.skipReason === 'development') return t('fleet.nodeDev')
      if (node.skipReason === 'package_manager') return t('fleet.nodePackageManager')
      if (node.skipReason === 'offline') return t('fleet.nodeOffline')
      return t('fleet.nodeUpToDate')
    default:
      return t('fleet.nodeUpToDate')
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
    default:
      return host
  }
}

/**
 * Cross-computer update card rendered inside Settings › Remote access when local computer scope is
 * active. Splits Kettu clients and Agent Harnesses into distinct groups with per-item updates.
 */
export function FleetUpdateCard() {
  const { t } = useTranslation(['updates', 'common'])
  const fleet = useFleetCombinedView()
  const isLocalBeta = useIsLocalBetaBuild()
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const flash = useContext(FlashContext)
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE
  const [dialog, setDialog] = useState<ActiveFleetDialog | null>(null)
  const [confirmNow, setConfirmNow] = useState<FleetHarnessNowTarget | null>(null)
  const [shownConfirmNow, setShownConfirmNow] = useState<FleetHarnessNowTarget | null>(null)
  const [expandedCommands, setExpandedCommands] = useState<Record<string, boolean>>({})

  const hasRemoteHosts = fleet.summary.nodes.some((n) => !n.isSelf)
  const activeConfirmNow =
    !isWeb && hasRemoteHosts
      ? resolveActiveWaitingHarnessTarget(fleet.harnesses.items, confirmNow)
      : null
  if (confirmNow && !activeConfirmNow) {
    setConfirmNow(null)
  } else if (activeConfirmNow && activeConfirmNow !== shownConfirmNow) {
    setShownConfirmNow(activeConfirmNow)
  }

  if (isWeb || !hasRemoteHosts) return null

  const view = deriveFleetViewModel(fleet, { now, t })
  const groups = deriveFleetCardGroups(fleet.summary, fleet.harnesses, {
    cardState: view.state,
    canUpdateAll: view.canUpdateAll,
  })
  const flashed = flash === FLEET_UPDATE_ROW

  // Blocking prompts that need explicit dialog/command confirmation or final local restart stay
  // surfaced directly below the header; per-host/per-harness failures and manual items render
  // directly in their respective Kettu / Harness groups without duplication.
  const promptTasks = view.tasks.filter(
    (task) =>
      task.action.kind === 'confirm-commands' ||
      task.action.kind === 'confirm-dialog' ||
      task.action.kind === 'check-host' ||
      task.action.kind === 'reconnect' ||
      task.action.kind === 'restart-self',
  )

  const toggleCommand = (key: string): void => {
    setExpandedCommands((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const runTask = (task: FleetTaskItem): void => {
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
      case 'confirm-dialog':
        setDialog({ kind: 'confirm', node: action.node })
        return
      case 'reconnect':
        void reconnectFleetNode(action.hostId)
        return
      case 'manual-command-dialog':
        setDialog({ kind: 'manual-command', node: action.node, variant: action.variant })
        return
      case 'download-self':
        void window.kettu.updates.download()
        return
      case 'link-only-dialog':
        setDialog({ kind: 'link-only', node: action.node })
        return
      case 'open-harness-settings':
        openHostSettingsItem(action.hostId, 'harnesses', action.agentId)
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

  const hasGroupItems = groups.kettuNodes.length > 0 || groups.harnessItems.length > 0

  return (
    <>
      <div
        data-setting-row={FLEET_UPDATE_ROW}
        data-pulse-focus={flashed || undefined}
        className="ui-sg-card k-fleet-card"
      >
        <div className="k-row">
          <div className="ui-sg-row k-fleet-summary">
            <div className="ui-sg-label">
              <b className="k-fleet-summary-title">{view.title}</b>
              <small>{view.sub}</small>
            </div>
            <div className="ui-sg-control k-fleet-actions">
              {groups.showCheckUpdates && (
                <SetButton
                  variant="secondary"
                  size="md"
                  loading={view.checking}
                  onClick={() => void checkAllFleetUpdates()}
                >
                  {t('fleet.checkUpdates')}
                </SetButton>
              )}
              {view.state === 'updating' && (
                <SetButton variant="secondary" size="md" onClick={() => void cancelFleetBatch()}>
                  {t('fleet.stop')}
                </SetButton>
              )}
              {groups.showTopUpdateAll && (
                <SetButton
                  variant="primary"
                  size="md"
                  onClick={() => void startFleetUpdateAllWithHarnesses()}
                >
                  {t('fleet.updateAll')}
                </SetButton>
              )}
            </div>
            {view.state === 'updating' && (
              <div
                className="k-fleet-progress"
                role="progressbar"
                aria-valuenow={view.progressPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={view.title}
              >
                <span style={{ width: `${Math.max(6, view.progressPercent)}%` }} />
              </div>
            )}
          </div>
        </div>

        {promptTasks.map((task) => {
          const busy = Boolean(task.pendingKey && pendingActions[task.pendingKey])
          return (
            <div className="k-row" key={task.id}>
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
                      {t('review.skip')}
                    </SetButton>
                  )}
                  <SetButton
                    variant={task.primary ? 'primary' : 'secondary'}
                    size="sm"
                    disabled={busy}
                    onClick={() => runTask(task)}
                  >
                    {task.actionLabel}
                  </SetButton>
                </div>
              </div>
            </div>
          )
        })}

        {groups.kettuNodes.length > 0 && (
          <>
            <div className="k-row">
              <div className="k-fleet-group-head">
                <span className="k-fleet-group-title">
                  <UpdateMark agentId={null} size={16} />
                  <span>{t('fleet.kettuGroupTitle')}</span>
                  <span className="k-num">· {groups.kettuNodes.length}</span>
                </span>
                {groups.kettuTriggerableNodes.length > 0 && (
                  <SetButton
                    variant="secondary"
                    size="sm"
                    onClick={() => void startFleetUpdateAll()}
                  >
                    {t('fleet.updateAllKettu')}
                  </SetButton>
                )}
              </div>
            </div>
            {groups.kettuNodes.map((node) => {
              const key = nodeKeyOf(node)
              const busy = Boolean(pendingActions[key])
              const hostLabel = node.isSelf ? t('fleet.thisComputer') : node.name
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
              const commandOpen = Boolean(inlineCommand && expandedCommands[key])

              return (
                <div className="k-row" key={`kettu:${key}`}>
                  <div className="k-fleet-node">
                    <div className="k-fleet-node-line">
                      <div className="ui-sg-label k-fleet-node-label">
                        <b className="k-fleet-node-title">
                          {tone && <span className="k-dot" data-tone={tone} aria-hidden="true" />}
                          <span className="truncate">{hostLabel}</span>
                          <span className="k-fleet-ver">{nodeVersionTransition(node)}</span>
                          {(node.isSelf ? isLocalBeta : node.status?.channel === 'beta') && (
                            <BetaChannelPill />
                          )}
                        </b>
                        {node.phase === 'downloading' ? (
                          <span className="k-meter">
                            <span
                              role="progressbar"
                              aria-label={t('fleet.nodeDownloading', {
                                version: node.targetVersion ?? '',
                                percent: node.progress ?? 0,
                              })}
                              aria-valuenow={node.progress ?? 0}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              className="k-meter__bar k-meter__bar--long"
                            >
                              <span style={{ width: `${Math.max(4, node.progress ?? 0)}%` }} />
                            </span>
                            <span className="k-num">{node.progress ?? 0}%</span>
                          </span>
                        ) : (
                          <small>{nodeSubtext(node, t, fleet.summary)}</small>
                        )}
                      </div>
                      <div className="ui-sg-control k-fleet-actions">
                        {node.phase === 'available' && (
                          <SetButton
                            variant="secondary"
                            size="sm"
                            loading={busy}
                            onClick={() => void updateFleetNode(node.id)}
                          >
                            {t('app.update')}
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
                            {t('app.restart')}
                          </SetButton>
                        )}
                        {node.phase === 'ready_self_hold' &&
                          !fleet.summary.shouldHoldSelfRestart && (
                            <SetButton
                              variant="primary"
                              size="sm"
                              disabled={busy}
                              onClick={restartLocalToFinish}
                            >
                              {t('app.restart')}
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
                        {node.phase === 'checking' && (
                          <TurnDots phase="working" className="size-3" />
                        )}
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
                                {t('fleet.restartNow')}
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
                              {t('fleet.reconnect')}
                            </SetButton>
                          ) : (
                            <TurnDots phase="working" className="size-3" />
                          ))}
                        {node.phase === 'awaiting_confirmation' &&
                          (canAnswerUpdateConfirmation(node.confirmation, fleet.selfDeviceId) ? (
                            <SetButton
                              variant="secondary"
                              size="sm"
                              loading={busy}
                              onClick={() => setDialog({ kind: 'confirm', node })}
                            >
                              {t('fleet.resolve')}
                            </SetButton>
                          ) : (
                            node.id && (
                              <SetButton
                                variant="secondary"
                                size="sm"
                                disabled={busy}
                                onClick={() => void syncRemoteHostUpdates(node.id!)}
                              >
                                {t('fleet.checkStatus')}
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
                            {t('fleet.checkStatus')}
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
                                {t('review.skip')}
                              </SetButton>
                              <SetButton
                                variant="secondary"
                                size="sm"
                                aria-expanded={commandOpen}
                                onClick={() => toggleCommand(key)}
                              >
                                {commandOpen ? t('fleet.hideCommand') : t('fleet.viewCommand')}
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
                                {t('review.skip')}
                              </SetButton>
                              <SetButton
                                variant="secondary"
                                size="sm"
                                loading={busy}
                                onClick={() => void retryFleetNode(node.id)}
                              >
                                {t('harness.retry')}
                              </SetButton>
                            </>
                          ))}
                        {node.phase === 'skipped' && inlineCommand && (
                          <SetButton
                            variant="secondary"
                            size="sm"
                            aria-expanded={commandOpen}
                            onClick={() => toggleCommand(key)}
                          >
                            {commandOpen ? t('fleet.hideCommand') : t('fleet.viewCommand')}
                          </SetButton>
                        )}
                        {node.phase === 'skipped' && node.skipReason === 'link_only' && (
                          <SetButton
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              node.isSelf
                                ? void window.kettu.updates.download()
                                : setDialog({ kind: 'link-only', node })
                            }
                          >
                            {node.isSelf ? t('app.download') : t('fleet.viewSteps')}
                          </SetButton>
                        )}
                        {node.phase === 'unknown' && node.id && (
                          <SetButton
                            variant="secondary"
                            size="sm"
                            loading={busy}
                            onClick={() => void checkFleetNode(node.id!)}
                          >
                            {t('fleet.checkOne')}
                          </SetButton>
                        )}
                        {node.phase === 'updated' && (
                          <span className="k-fleet-done-tag">
                            <Icon icon={Tick02Icon} size={13} />
                            {t('review.updated')}
                          </span>
                        )}
                      </div>
                    </div>
                    {commandOpen && inlineCommand && (
                      <div className="k-fleet-inline-cmd">
                        <CommandLine command={inlineCommand} wrap />
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </>
        )}

        {groups.harnessItems.length > 0 && (
          <>
            <div className="k-row">
              <div className="k-fleet-group-head">
                <span className="k-fleet-group-title">
                  <span>{t('fleet.harnessGroupTitle')}</span>
                  <span className="k-num">· {groups.harnessItems.length}</span>
                </span>
                {groups.harnessTriggerableItems.length > 0 && (
                  <SetButton
                    variant="secondary"
                    size="sm"
                    onClick={() => void startFleetUpdateAllHarnesses()}
                  >
                    {t('fleet.updateAllHarnesses')}
                  </SetButton>
                )}
              </div>
            </div>
            {groups.harnessItems.map((item) => (
              <div className="k-row" key={`harness:${item.key}`}>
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
                    <small>{harnessSubtext(item, t)}</small>
                  </div>
                  <div className="ui-sg-control k-fleet-actions">
                    {item.phase === 'available' && (
                      <SetButton
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          void requestFleetHarnessUpdates([
                            { hostId: item.hostId, agentId: item.agentId },
                          ])
                        }
                      >
                        {t('harness.update')}
                      </SetButton>
                    )}
                    {item.phase === 'failed' && (
                      <>
                        <SetButton
                          variant="ghost"
                          size="sm"
                          onClick={() => skipFailedFleetHarness(item.hostId, item.agentId)}
                        >
                          {t('review.skip')}
                        </SetButton>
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
                          {t('harness.retry')}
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
                          {t('fleet.stop')}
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
                          {t('harness.dontWait')}
                        </SetButton>
                        <SetButton
                          variant="secondary"
                          size="sm"
                          onClick={() => setConfirmNow(fleetHarnessNowTargetOf(item))}
                        >
                          {t('harness.now')}
                        </SetButton>
                      </>
                    )}
                    {item.phase === 'queued' && (
                      <span className="k-fleet-hosts">{t('review.queued')}</span>
                    )}
                    {item.phase === 'manual' && (
                      <SetButton
                        variant="secondary"
                        size="sm"
                        onClick={() => openHostSettingsItem(item.hostId, 'harnesses', item.agentId)}
                      >
                        {t('fleet.openSettings')}
                      </SetButton>
                    )}
                    {item.phase === 'updated' && (
                      <span className="k-fleet-done-tag">
                        <Icon icon={Tick02Icon} size={13} />
                        {t('review.updated')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </>
        )}

        {hasGroupItems && <div className="k-fleet-note">{t('fleet.detailsNote')}</div>}
      </div>

      <FleetTaskDialog
        dialog={dialog}
        pendingActions={pendingActions}
        onClose={() => setDialog(null)}
      />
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
    </>
  )
}

export function FleetTaskDialog({
  dialog,
  pendingActions,
  onClose,
}: {
  dialog: ActiveFleetDialog | null
  pendingActions: Record<string, string>
  onClose: () => void
}) {
  const { t } = useTranslation(['updates', 'common'])
  const { t: tUpdates } = useTranslation('updates')
  const summary = useFleetSummary()
  const [shown, setShown] = useState<ActiveFleetDialog | null>(null)
  if (dialog && dialog !== shown) setShown(dialog)

  const open = dialog !== null
  const trackedHostId = shown ? shown.node.id : null
  const liveTrackedNode =
    trackedHostId !== null
      ? (summary.nodes.find((entry) => entry.id === trackedHostId) ?? null)
      : null

  useEffect(() => {
    if (!open || !shown || !liveTrackedNode) return
    if (shown.kind === 'confirm' && liveTrackedNode.phase !== 'awaiting_confirmation') {
      onClose()
      return
    }
    if (
      shown.kind === 'manual-command' &&
      (liveTrackedNode.phase === 'uptodate' || liveTrackedNode.phase === 'updated')
    ) {
      onClose()
    }
  }, [open, shown, liveTrackedNode, onClose])

  if (!shown) return null

  if (shown.kind === 'manual-command') {
    const { node, variant } = shown
    const host = node.isSelf ? t('fleet.thisComputer') : node.name
    const command =
      node.manualCommand ??
      (variant === 'container' ? containerManualUpdateCommand(node.targetVersion) : 'kettu update')
    return (
      <Dialog protected surface="update" open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogContent size="confirm" showCloseButton>
          <DialogHeader>
            <DialogTitle>
              {variant === 'foreground'
                ? t('fleet.dialogForegroundTitle', { host })
                : t('fleet.taskOldDaemonTitle', { host })}
            </DialogTitle>
            <DialogDescription>
              {variant === 'container'
                ? t('fleet.dialogContainerBody', { host })
                : variant === 'foreground'
                  ? t('fleet.dialogForegroundBody', { host })
                  : t('fleet.dialogOldDaemonBody', { host })}
            </DialogDescription>
          </DialogHeader>
          <CommandLine command={command} wrap />
        </DialogContent>
      </Dialog>
    )
  }

  if (shown.kind === 'link-only') {
    const { node } = shown
    const host = node.isSelf ? t('fleet.thisComputer') : node.name
    const version = node.targetVersion ?? ''
    return (
      <Dialog protected surface="update" open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogContent size="confirm" showCloseButton>
          <DialogHeader>
            <DialogTitle>{t('fleet.taskLinkOnlyTitle', { host, version })}</DialogTitle>
            <DialogDescription>
              {t('fleet.dialogLinkOnlyBody', { host, version })}
            </DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    )
  }

  // Confirmation detail dialog (unsaved files, background processes, or busy sessions/terminals)
  const node = liveTrackedNode ?? shown.node
  const conf = node.confirmation
  const host = node.isSelf ? t('fleet.thisComputer') : node.name
  const hasUnsaved = node.unsavedFiles > 0
  const hasBackground = node.backgroundTerminals > 0
  const hasTerminals = node.busyTerminals > 0 || node.terminalDetails.length > 0
  const pendingAction = node.id ? pendingActions[node.id] : undefined
  const busy = Boolean(pendingAction)
  const confirmError = node.error ? fleetErrorCause(node.error, tUpdates) : null
  const remainingTerminals = Math.max(0, node.busyTerminals - node.terminalDetails.length)

  const title = hasUnsaved
    ? t('fleet.taskUnsavedTitle', { host, count: node.unsavedFiles })
    : t('fleet.dialogConfirmTitle', { host })

  const body = hasUnsaved
    ? t('fleet.dialogUnsavedBody', { host, count: node.unsavedFiles })
    : hasBackground
      ? node.systemdCgroupKill
        ? t('fleet.dialogBackgroundCgroupBody', { count: node.backgroundTerminals })
        : t('fleet.dialogBackgroundBody', { host, count: node.backgroundTerminals })
      : hasTerminals
        ? t('fleet.dialogBusyTerminalsBody')
        : t('fleet.dialogBusyBody')

  const handleConfirm = async (action: 'now' | 'whenIdle'): Promise<void> => {
    if (!node.id || !conf) return
    const settled = await confirmFleetNode(node.id, conf.requestId, action)
    if (settled) onClose()
  }

  const handleSkip = async (): Promise<void> => {
    if (!node.id) return
    const skipped = await skipFleetNode(node.id)
    if (skipped) onClose()
  }

  const offersWhenIdle = !hasUnsaved && Boolean(conf?.choices.includes('whenIdle'))
  const offersNow = Boolean(conf?.choices.includes('now'))

  return (
    <AlertDialog protected surface="update" open={open} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>

        {node.terminalDetails.length > 0 && (
          <ul className="flex max-h-56 flex-col divide-y divide-border-soft overflow-y-auto rounded-[8px] border border-border-soft bg-(--dialog-well) text-caption">
            {node.terminalDetails.map((detail, index) => {
              const project = detail.projectPath
                ? detail.projectPath.split(/[\\/]/).filter(Boolean).at(-1)
                : null
              return (
                <li
                  key={`${detail.pid ?? 'term'}-${index}-${detail.title}`}
                  className="flex min-h-8 items-center gap-2 px-3 py-1.5 text-primary"
                >
                  <Glyph icon={ComputerTerminal01Icon} size={13} className="shrink-0 text-icon" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{detail.title}</span>
                  {project && (
                    <span className="max-w-24 shrink-0 truncate text-small text-tertiary">
                      {project}
                    </span>
                  )}
                  {detail.pid && (
                    <span className="shrink-0 font-mono text-small text-tertiary tabular">
                      PID {detail.pid}
                    </span>
                  )}
                  <span
                    className={cn(
                      'shrink-0 text-small',
                      detail.background ? 'font-medium text-danger' : 'text-tertiary',
                    )}
                  >
                    {detail.background ? t('fleet.backgroundTag') : t('fleet.terminalTag')}
                  </span>
                </li>
              )
            })}
            {remainingTerminals > 0 && (
              <li className="px-3 py-1.5 text-small text-tertiary">
                {t('fleet.moreTerminals', { count: remainingTerminals })}
              </li>
            )}
          </ul>
        )}

        {confirmError && (
          <p role="alert" className="text-caption text-danger">
            {confirmError}
          </p>
        )}

        <AlertDialogFooter className="sm:flex-wrap">
          {node.id && (
            <Button
              variant="outline"
              size="md"
              className="sm:mr-auto"
              disabled={busy && pendingAction !== 'confirm:cancel'}
              onClick={() => void handleSkip()}
            >
              {pendingAction === 'confirm:cancel' && (
                <TurnDots phase="working" className="size-3" />
              )}
              {t('fleet.skipHost')}
            </Button>
          )}
          <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
          {offersNow && offersWhenIdle && (
            <Button
              variant="outline"
              size="md"
              disabled={busy}
              onClick={() => void handleConfirm('now')}
            >
              {pendingAction === 'confirm:now' && <TurnDots phase="working" className="size-3" />}
              {hasBackground ? t('fleet.stopAndRestart') : t('fleet.restartNow')}
            </Button>
          )}
          {offersWhenIdle && (
            <AlertDialogAction disabled={busy} onClick={() => void handleConfirm('whenIdle')}>
              {pendingAction === 'confirm:whenIdle' && (
                <TurnDots phase="working" className="size-3" />
              )}
              {t('fleet.restartWhenIdle')}
            </AlertDialogAction>
          )}
          {offersNow && !offersWhenIdle && (
            <AlertDialogAction disabled={busy} onClick={() => void handleConfirm('now')}>
              {pendingAction === 'confirm:now' && <TurnDots phase="working" className="size-3" />}
              {hasUnsaved
                ? t('fleet.restartWithoutSaving')
                : hasBackground
                  ? t('fleet.stopAndRestart')
                  : t('fleet.restartNow')}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Cross-computer update summary row shown inside Settings > About using the shared summary copy. */
export function AboutCrossHostBanner() {
  const { t } = useTranslation('updates')
  const fleet = useFleetCombinedView()
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE

  if (isWeb || !fleet.combined.hasRemoteParticipation) return null

  const view = deriveFleetViewModel(fleet, { now, t })
  if (view.state === 'done') return null

  return (
    <div className="k-line k-fleet-about-line">
      <span className="ui-sg-label">
        <b className="k-row-title">{view.title}</b>
        <small>{view.sub}</small>
      </span>
      <span className="ui-sg-control k-fleet-actions">
        <SetButton onClick={() => openFleetUpdatesSettings()}>{t('fleet.openComputers')}</SetButton>
        {view.canUpdateAll && view.state !== 'updating' && (
          <SetButton variant="primary" onClick={() => void startFleetUpdateAllWithHarnesses()}>
            {t('fleet.updateAll')}
          </SetButton>
        )}
      </span>
    </div>
  )
}
