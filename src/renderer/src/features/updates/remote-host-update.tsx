// Single-host Kettu update row and card shared by paired remote host detail pages and
// Settings › Remote access when the host picker is scoped to a paired remote computer.

import { useContext, useEffect, useState, type ReactNode } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { FLEET_UPDATE_ROW } from '@shared/fleet-harness-updates'
import {
  canAnswerUpdateConfirmation,
  containerManualUpdateCommand,
  isManualDaemonSkipReason,
  needsRemoteUpdateCheck,
  type FleetNodeSnapshot,
} from '@shared/fleet-updates'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { Icon } from '@renderer/components/affect/app-shell'
import { CommandLine } from '@renderer/components/command-line'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { SetButton } from '@renderer/features/settings/controls'
import { FlashContext } from '@renderer/features/settings/model'
import { RowShell } from '@renderer/features/settings/rows'
import { mediumAgo } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import {
  cancelFleetNode,
  checkFleetNode,
  reconnectFleetNode,
  restartFleetNodeNow,
  retryFleetNode,
  syncRemoteHostUpdates,
  updateFleetNode,
  useFleetSummary,
  useFleetUpdatesStore,
} from '@renderer/stores/fleet-updates'
import { useHostsStore } from '@renderer/stores/hosts'
import { FleetTaskDialog, type ActiveFleetDialog } from './fleet-update-card'
import { fleetErrorCause } from './fleet-view-model'

const MINUTE = 60_000

/**
 * Interactive Kettu version & update row for a paired remote host detail page (and the remote
 * Settings update card). Mirrors SSH KettuRow capabilities with check, update, progress, and
 * inline manual command guidance for legacy daemons.
 */
export function PairedHostKettuRow({
  host,
  standalone = false,
}: {
  host: HostStatus
  standalone?: boolean
}) {
  const { t } = useTranslation(['updates', 'settings', 'common'])
  const { t: tUpdates } = useTranslation('updates')
  const summary = useFleetSummary()
  const selfDeviceId = useHostsStore((s) => s.status?.self.deviceId ?? null)
  const hostInfo = useFleetUpdatesStore((s) => s.hostInfos[host.id] ?? null)
  const remoteStatus = useFleetUpdatesStore((s) => s.remoteStatuses[host.id] ?? null)
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const pending = pendingActions[host.id] ?? null
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE
  const [commandOpen, setCommandOpen] = useState(false)
  const [dialog, setDialog] = useState<ActiveFleetDialog | null>(null)

  const online = host.connection.state === 'online'
  const node: FleetNodeSnapshot | null = summary.nodes.find((entry) => entry.id === host.id) ?? null

  // Refresh host update info when opening the detail page or remote settings while online.
  useEffect(() => {
    if (isWeb || !online) return
    if (
      !hostInfo ||
      (hostInfo.updates && (!remoteStatus || needsRemoteUpdateCheck(remoteStatus, Date.now())))
    ) {
      void syncRemoteHostUpdates(host.id)
    }
  }, [host.id, online, hostInfo, remoteStatus])

  const currentVersion = node?.currentVersion || host.version.trim()
  const targetVersion = node?.targetVersion ?? null
  const phase = node?.phase ?? (online ? 'unknown' : 'skipped')
  const skipReason = node?.skipReason ?? null
  const busy = pending !== null
  const isChecking = phase === 'checking' || pending === 'checking'
  const isDownloading = phase === 'downloading'
  const isWaitingIdle = phase === 'waiting_idle'
  const isRestarting = phase === 'restarting'
  const isManualDaemon = isManualDaemonSkipReason(skipReason)
  const isForeground = phase === 'failed' && node?.error === 'update_foreground'
  const inlineCommand =
    isManualDaemon || isForeground
      ? (node?.manualCommand ??
        (skipReason === 'container' ? containerManualUpdateCommand(targetVersion) : 'kettu update'))
      : null
  const canCheckRemote =
    online &&
    !isDownloading &&
    !isRestarting &&
    !isWaitingIdle &&
    !isManualDaemon &&
    skipReason !== 'development' &&
    skipReason !== 'package_manager'

  const checkedAt = remoteStatus?.state.kind === 'idle' ? remoteStatus.state.checkedAt : null

  const hostName = hostDisplayName(host)
  const title = standalone
    ? t('fleet.remoteCardTitle', { host: hostName })
    : t('settings:hosts.page.kettu.name')

  let description: ReactNode
  if (!online) {
    description = currentVersion
      ? `${currentVersion} · ${t('fleet.remoteNotConnected')}`
      : t('fleet.remoteNotConnected')
  } else if (isChecking) {
    description = currentVersion
      ? `${currentVersion} · ${t('fleet.nodeChecking')}`
      : t('fleet.nodeChecking')
  } else if (isDownloading) {
    const pct = node?.progress ?? 0
    description = (
      <span className="k-meter">
        <span
          role="progressbar"
          aria-label={t('fleet.nodeDownloading', { version: targetVersion ?? '', percent: pct })}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          className="k-meter__bar k-meter__bar--long"
        >
          <span style={{ width: `${Math.max(4, pct)}%` }} />
        </span>
        <span className="k-num">{pct}%</span>
      </span>
    )
  } else if (isRestarting) {
    description = node?.restartTimedOut
      ? t('fleet.taskTimeoutSub', { host: hostName })
      : t('fleet.nodeRestarting')
  } else if (isWaitingIdle) {
    description = t('fleet.nodeWaitingIdle')
  } else if (phase === 'ready') {
    description = t('fleet.nodeReady', { version: targetVersion ?? '' })
  } else if (phase === 'awaiting_confirmation') {
    description = node?.error
      ? fleetErrorCause(node.error, tUpdates)
      : node?.unsavedFiles
        ? t('fleet.taskUnsavedSub')
        : node?.backgroundTerminals
          ? node.systemdCgroupKill
            ? t('fleet.taskBackgroundCgroupSub')
            : t('fleet.taskBackgroundSub')
          : t('fleet.taskBusySub')
  } else if (phase === 'awaiting_host') {
    description = t('fleet.taskAuthGeneric', { host: hostName })
  } else if (phase === 'failed') {
    const cause = fleetErrorCause(node?.error, tUpdates)
    description = currentVersion ? `${currentVersion} · ${cause}` : cause
  } else if (phase === 'available' && targetVersion) {
    description = t('fleet.remoteOlderLine', {
      current: currentVersion,
      target: targetVersion,
    })
  } else if (phase === 'updated') {
    description = node?.updatedFrom
      ? t('fleet.nodeUpdatedFrom', { from: node.updatedFrom, to: currentVersion })
      : t('fleet.nodeUpdated', { version: currentVersion })
  } else if (skipReason === 'container') {
    description = targetVersion
      ? `${currentVersion} → ${targetVersion} · ${t('fleet.nodeContainer')}`
      : `${currentVersion} · ${t('fleet.nodeContainer')}`
  } else if (skipReason === 'foreground') {
    description = targetVersion
      ? `${currentVersion} → ${targetVersion} · ${t('fleet.nodeForeground')}`
      : `${currentVersion} · ${t('fleet.nodeForeground')}`
  } else if (skipReason === 'old_daemon') {
    description = targetVersion
      ? `${currentVersion} → ${targetVersion} · ${t('fleet.nodeOldDaemon')}`
      : `${currentVersion} · ${t('fleet.nodeOldDaemon')}`
  } else if (skipReason === 'link_only') {
    description = targetVersion
      ? `${currentVersion} → ${targetVersion} · ${t('fleet.nodeLinkOnly')}`
      : `${currentVersion} · ${t('fleet.nodeLinkOnly')}`
  } else if (skipReason === 'development') {
    description = `${currentVersion} · ${t('fleet.nodeDev')}`
  } else if (skipReason === 'package_manager') {
    description = `${currentVersion} · ${t('fleet.nodePackageManager')}`
  } else if (phase === 'unknown') {
    description = currentVersion
      ? `${currentVersion} · ${t('fleet.nodeUnknown')}`
      : t('fleet.nodeUnknown')
  } else {
    const statusText =
      checkedAt !== null
        ? t('fleet.nodeUpToDateChecked', { time: mediumAgo(checkedAt, now) })
        : t('fleet.nodeUpToDate')
    description = currentVersion ? `${currentVersion} · ${statusText}` : statusText
  }

  const tone =
    phase === 'failed' || (phase === 'awaiting_confirmation' && Boolean(node?.error))
      ? 'bad'
      : phase === 'awaiting_confirmation' ||
          phase === 'awaiting_host' ||
          (isRestarting && node?.restartTimedOut) ||
          isManualDaemon ||
          skipReason === 'link_only'
        ? 'warn'
        : phase === 'ready'
          ? 'new'
          : null

  return (
    <>
      <RowShell>
        <div className="k-fleet-node">
          <div className="k-fleet-node-line">
            <div className="ui-sg-label k-fleet-node-label">
              <b className="k-fleet-node-title">
                {tone && <span className="k-dot" data-tone={tone} aria-hidden="true" />}
                <span>{title}</span>
              </b>
              <small aria-live="polite">{description}</small>
            </div>
            <div className="ui-sg-control k-fleet-actions">
              {canCheckRemote && (
                <SetButton
                  variant="secondary"
                  size="sm"
                  loading={isChecking}
                  disabled={busy && !isChecking}
                  onClick={() => void checkFleetNode(host.id)}
                >
                  {t('fleet.checkUpdates')}
                </SetButton>
              )}
              {online && phase === 'available' && (
                <SetButton
                  variant="primary"
                  size="sm"
                  loading={pending === 'downloading'}
                  disabled={busy && pending !== 'downloading'}
                  onClick={() => void updateFleetNode(host.id)}
                >
                  {t('app.update')}
                </SetButton>
              )}
              {online && phase === 'ready' && (
                <SetButton
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void restartFleetNodeNow(host.id)}
                >
                  {t('app.restart')}
                </SetButton>
              )}
              {online && isDownloading && (
                <SetButton
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void cancelFleetNode(host.id)}
                >
                  {t('common:actions.cancel')}
                </SetButton>
              )}
              {online && isWaitingIdle && (
                <>
                  <BackgroundDots />
                  <SetButton
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void cancelFleetNode(host.id)}
                  >
                    {t('common:actions.cancel')}
                  </SetButton>
                  <SetButton
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void restartFleetNodeNow(host.id)}
                  >
                    {t('fleet.restartNow')}
                  </SetButton>
                </>
              )}
              {online &&
                isRestarting &&
                (node?.restartTimedOut ? (
                  <SetButton
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void reconnectFleetNode(host.id)}
                  >
                    {t('fleet.reconnect')}
                  </SetButton>
                ) : (
                  <TurnDots phase="working" className="size-3" />
                ))}
              {online &&
                phase === 'awaiting_confirmation' &&
                node &&
                (canAnswerUpdateConfirmation(node.confirmation, selfDeviceId) ? (
                  <SetButton
                    variant="primary"
                    size="sm"
                    loading={busy}
                    onClick={() => setDialog({ kind: 'confirm', node })}
                  >
                    {t('fleet.resolve')}
                  </SetButton>
                ) : (
                  <SetButton
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void syncRemoteHostUpdates(host.id)}
                  >
                    {t('fleet.checkStatus')}
                  </SetButton>
                ))}
              {online && phase === 'awaiting_host' && (
                <SetButton
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void syncRemoteHostUpdates(host.id)}
                >
                  {t('fleet.checkStatus')}
                </SetButton>
              )}
              {online &&
                phase === 'failed' &&
                (inlineCommand ? (
                  <SetButton
                    variant="secondary"
                    size="sm"
                    aria-expanded={commandOpen}
                    onClick={() => setCommandOpen((open) => !open)}
                  >
                    {commandOpen ? t('fleet.hideCommand') : t('fleet.viewCommand')}
                  </SetButton>
                ) : (
                  <SetButton
                    variant="primary"
                    size="sm"
                    loading={busy && !isChecking}
                    onClick={() => void retryFleetNode(host.id)}
                  >
                    {t('harness.retry')}
                  </SetButton>
                ))}
              {online && isManualDaemon && inlineCommand && (
                <SetButton
                  variant="secondary"
                  size="sm"
                  aria-expanded={commandOpen}
                  onClick={() => setCommandOpen((open) => !open)}
                >
                  {commandOpen ? t('fleet.hideCommand') : t('fleet.viewCommand')}
                </SetButton>
              )}
              {online && skipReason === 'link_only' && node && (
                <SetButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setDialog({ kind: 'link-only', node })}
                >
                  {t('fleet.viewSteps')}
                </SetButton>
              )}
              {online && phase === 'updated' && (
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
      </RowShell>

      <FleetTaskDialog
        dialog={dialog}
        pendingActions={pendingActions}
        onClose={() => setDialog(null)}
      />
    </>
  )
}

/**
 * Single-host Kettu update card shown in Settings › Remote access whenever the Settings host
 * picker is scoped to a paired remote computer (instead of hiding the updates group).
 */
export function RemoteHostUpdateCard({ hostId }: { hostId: string }) {
  const host = useHostsStore((s) => s.status?.hosts?.find((entry) => entry.id === hostId) ?? null)
  const flash = useContext(FlashContext)
  if (isWeb || !host) return null
  const flashed = flash === FLEET_UPDATE_ROW
  return (
    <div
      data-setting-row={FLEET_UPDATE_ROW}
      data-pulse-focus={flashed || undefined}
      className="ui-sg-card k-fleet-card"
    >
      <PairedHostKettuRow host={host} standalone />
    </div>
  )
}
