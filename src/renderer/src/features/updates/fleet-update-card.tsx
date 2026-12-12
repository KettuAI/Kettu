// Cross-computer update card for Settings > Computers and summary line for Settings > About.
// Built on Settings' existing group/card/row primitives, status dots, buttons, UpdateMark, and
// vertically centered dialogs so users see the outcome and next step without scanning a matrix.

import { useState } from 'react'
import { ArrowDown01Icon, ComputerTerminal01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { FleetNodeSnapshot } from '@shared/fleet-updates'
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
import { Glyph } from '@renderer/features/shell/glyph'
import { SetButton } from '@renderer/features/settings/controls'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { isWeb } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  cancelFleetBatch,
  checkAllFleetUpdates,
  confirmFleetNode,
  confirmPendingHostCommands,
  reconnectFleetNode,
  restartFleetNodeNow,
  restartLocalToFinish,
  retryFleetNode,
  skipFleetNode,
  startFleetUpdateAllWithHarnesses,
  syncRemoteHostUpdates,
  useFleetCombinedView,
  useFleetUpdatesStore,
} from '@renderer/stores/fleet-updates'
import { openSettings } from '@renderer/stores/view'
import { deriveFleetViewModel, type FleetTaskItem } from './fleet-view-model'
import { retryFleetHarnessUpdate } from './harness-updates'
import { UpdateMark } from './update-parts'

const MINUTE = 60_000

type ActiveDialog =
  | { kind: 'confirm'; node: FleetNodeSnapshot }
  | { kind: 'manual-command'; node: FleetNodeSnapshot; variant: 'old_daemon' | 'foreground' }
  | { kind: 'link-only'; node: FleetNodeSnapshot }

/**
 * Simplified cross-computer update card rendered inside the Updates group above the Computers
 * list in Settings.
 */
export function FleetUpdateCard() {
  const { t } = useTranslation(['updates', 'common'])
  const fleet = useFleetCombinedView()
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [dialog, setDialog] = useState<ActiveDialog | null>(null)

  const hasRemoteHosts = fleet.summary.nodes.some((n) => !n.isSelf)
  if (isWeb || !hasRemoteHosts) return null

  const view = deriveFleetViewModel(fleet, { now, t })
  const canShowDetails =
    (view.state === 'available' || view.state === 'attention') && view.programs.length > 0
  const showDetails = detailsOpen && canShowDetails

  const runTask = (task: FleetTaskItem) => {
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

  return (
    <>
      <div className="ui-sg-card k-fleet-card">
        <div className="k-row">
          <div className="ui-sg-row k-fleet-summary">
            <div className="ui-sg-label">
              <b className="k-fleet-summary-title">{view.title}</b>
              <small>{view.sub}</small>
            </div>
            <div className="ui-sg-control k-fleet-actions">
              {canShowDetails && (
                <SetButton
                  variant="ghost"
                  size="md"
                  aria-expanded={showDetails}
                  className="k-fleet-toggle"
                  iconRight={<Icon icon={ArrowDown01Icon} size={14} />}
                  onClick={() => setDetailsOpen((open) => !open)}
                >
                  {t('fleet.details')}
                </SetButton>
              )}
              {view.state === 'available' && (
                <SetButton
                  variant="primary"
                  size="md"
                  onClick={() => void startFleetUpdateAllWithHarnesses()}
                >
                  {t('fleet.updateAll')}
                </SetButton>
              )}
              {view.state === 'updating' && (
                <SetButton variant="secondary" size="md" onClick={() => void cancelFleetBatch()}>
                  {t('fleet.stop')}
                </SetButton>
              )}
              {view.state === 'done' && (
                <SetButton
                  variant="secondary"
                  size="md"
                  loading={view.checking}
                  onClick={() => void checkAllFleetUpdates()}
                >
                  {t('fleet.checkUpdates')}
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

        {view.state === 'attention' &&
          view.tasks.map((task) => {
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
                  <div className="ui-sg-control">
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

        {showDetails && (
          <>
            {view.programs.map((program) => (
              <div className="k-row" key={program.id}>
                <div className="k-fleet-item">
                  <UpdateMark agentId={program.agentId} size={20} />
                  <div className="k-fleet-item-main">
                    <b>{program.name}</b>
                    {program.version && <span className="k-fleet-ver">{program.version}</span>}
                  </div>
                  <span className="k-fleet-hosts">
                    {program.hosts.join(t('fleet.hostSeparator'))}
                  </span>
                </div>
              </div>
            ))}
            <div className="k-fleet-note">{t('fleet.detailsNote')}</div>
          </>
        )}
      </div>

      <FleetTaskDialog
        dialog={dialog}
        pendingActions={pendingActions}
        onClose={() => setDialog(null)}
      />
    </>
  )
}

function FleetTaskDialog({
  dialog,
  pendingActions,
  onClose,
}: {
  dialog: ActiveDialog | null
  pendingActions: Record<string, string>
  onClose: () => void
}) {
  const { t } = useTranslation(['updates', 'common'])
  const [shown, setShown] = useState<ActiveDialog | null>(null)
  if (dialog && dialog !== shown) setShown(dialog)

  const open = dialog !== null
  if (!shown) return null

  if (shown.kind === 'manual-command') {
    const { node, variant } = shown
    const host = node.isSelf ? t('fleet.thisComputer') : node.name
    const command = node.manualCommand ?? 'kettu update'
    return (
      <AlertDialog open={open} onOpenChange={(next) => !next && onClose()}>
        <AlertDialogContent className="gap-0 px-5.5 pt-5 pb-4.5 data-[size=default]:sm:max-w-[460px]">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {variant === 'foreground'
                ? t('fleet.dialogForegroundTitle', { host })
                : t('fleet.taskOldDaemonTitle', { host })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {variant === 'foreground'
                ? t('fleet.dialogForegroundBody', { host })
                : t('fleet.dialogOldDaemonBody', { host })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="mt-3.5">
            <CommandLine command={command} wrap />
          </div>
          <AlertDialogFooter className="mt-4.5">
            <AlertDialogAction onClick={onClose}>{t('close')}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  }

  if (shown.kind === 'link-only') {
    const { node } = shown
    const host = node.isSelf ? t('fleet.thisComputer') : node.name
    const version = node.targetVersion ?? ''
    return (
      <AlertDialog open={open} onOpenChange={(next) => !next && onClose()}>
        <AlertDialogContent className="gap-0 px-5.5 pt-5 pb-4.5 data-[size=default]:sm:max-w-[440px]">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('fleet.taskLinkOnlyTitle', { host, version })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('fleet.dialogLinkOnlyBody', { host, version })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="mt-4.5">
            <AlertDialogAction onClick={onClose}>{t('close')}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  }

  // Confirmation detail dialog (unsaved files, background processes, or busy sessions/terminals)
  const { node } = shown
  const conf = node.confirmation
  const host = node.isSelf ? t('fleet.thisComputer') : node.name
  const hasUnsaved = node.unsavedFiles > 0
  const hasBackground = node.backgroundTerminals > 0
  const hasTerminals = node.busyTerminals > 0 || node.terminalDetails.length > 0
  const busy = Boolean(node.id && pendingActions[node.id])
  const remainingTerminals = Math.max(0, node.busyTerminals - node.terminalDetails.length)

  const title = hasUnsaved
    ? t('fleet.taskUnsavedTitle', { host, count: node.unsavedFiles })
    : hasBackground
      ? t('fleet.taskBackgroundTitle', { host, count: node.backgroundTerminals })
      : t('fleet.taskBusyTitle', { host })

  const body = hasUnsaved
    ? t('fleet.dialogUnsavedBody', { host, count: node.unsavedFiles })
    : hasBackground
      ? node.systemdCgroupKill
        ? t('fleet.dialogBackgroundCgroupBody', { count: node.backgroundTerminals })
        : t('fleet.dialogBackgroundBody', { host, count: node.backgroundTerminals })
      : hasTerminals
        ? t('fleet.dialogBusyTerminalsBody')
        : t('fleet.dialogBusyBody')

  const handleConfirm = (action: 'now' | 'whenIdle') => {
    if (!node.id || !conf) return
    void confirmFleetNode(node.id, conf.requestId, action)
    onClose()
  }

  const handleSkip = () => {
    if (!node.id) return
    void skipFleetNode(node.id)
    onClose()
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent className="gap-0 px-5.5 pt-5 pb-4.5 data-[size=default]:sm:max-w-[460px]">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>

        {node.terminalDetails.length > 0 && (
          <ul className="mt-3.5 flex max-h-56 flex-col gap-1.5 overflow-y-auto rounded-lg border border-border-subtle bg-subtle px-3 py-2 text-caption">
            {node.terminalDetails.map((detail, index) => {
              const project = detail.projectPath
                ? detail.projectPath.split(/[\\/]/).filter(Boolean).at(-1)
                : null
              return (
                <li
                  key={`${detail.pid ?? 'term'}-${index}-${detail.title}`}
                  className="flex items-center gap-2 text-primary"
                >
                  <Glyph
                    icon={ComputerTerminal01Icon}
                    size={12}
                    className="shrink-0 text-tertiary"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                    {detail.title}
                  </span>
                  {project && (
                    <span className="max-w-24 shrink-0 truncate text-[11px] text-tertiary">
                      {project}
                    </span>
                  )}
                  {detail.pid && (
                    <span className="shrink-0 font-mono text-[11px] text-tertiary tabular">
                      PID {detail.pid}
                    </span>
                  )}
                  <span
                    className={cn(
                      'shrink-0 text-[11px]',
                      detail.background ? 'font-medium text-danger' : 'text-tertiary',
                    )}
                  >
                    {detail.background ? t('fleet.backgroundTag') : t('fleet.terminalTag')}
                  </span>
                </li>
              )
            })}
            {remainingTerminals > 0 && (
              <li className="pl-5 text-[11px] text-tertiary">
                {t('fleet.moreTerminals', { count: remainingTerminals })}
              </li>
            )}
          </ul>
        )}

        <AlertDialogFooter className="mt-4.5">
          <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
          {node.id && (
            <SetButton variant="secondary" size="md" disabled={busy} onClick={handleSkip}>
              {t('fleet.skipHost')}
            </SetButton>
          )}
          {!hasUnsaved && conf?.choices.includes('whenIdle') && (
            <AlertDialogAction disabled={busy} onClick={() => handleConfirm('whenIdle')}>
              {t('fleet.restartWhenIdle')}
            </AlertDialogAction>
          )}
          {conf?.choices.includes('now') && (
            <AlertDialogAction
              variant={hasUnsaved || hasBackground ? 'destructive' : 'default'}
              disabled={busy}
              onClick={() => handleConfirm('now')}
            >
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
        <SetButton onClick={() => openSettings('hosts')}>{t('fleet.openComputers')}</SetButton>
        {view.state === 'available' && (
          <SetButton variant="primary" onClick={() => void startFleetUpdateAllWithHarnesses()}>
            {t('fleet.updateAll')}
          </SetButton>
        )}
      </span>
    </div>
  )
}
