// Single-host Kettu version status row on paired remote host detail pages.
// All update checks and update triggers live exclusively in Settings › Updates.

import { useEffect, type ReactNode } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isActionableManualSkipReason,
  isManualDaemonSkipReason,
  needsRemoteUpdateCheck,
  type FleetNodeSnapshot,
} from '@shared/fleet-updates'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { Icon } from '@renderer/components/affect/app-shell'
import { openFleetUpdatesSettings } from '@renderer/features/settings/host-sections'
import { RowFrame, RowText } from '@renderer/features/settings/rows'
import { mediumAgo } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import {
  syncRemoteHostUpdates,
  useFleetSummary,
  useFleetUpdatesStore,
} from '@renderer/stores/fleet-updates'
import { fleetErrorCause, fleetWaitingText } from './fleet-view-model'

const MINUTE = 60_000

/**
 * Status-only Kettu version row for a paired remote host detail page.
 * When an update is available or needs attention, shows a quiet link to Settings › Updates.
 */
export function PairedHostKettuRow({ host }: { host: HostStatus }) {
  const { t } = useTranslation(['updates', 'settings'])
  const { t: tUpdates } = useTranslation('updates')
  const summary = useFleetSummary()
  const hostInfo = useFleetUpdatesStore((s) => s.hostInfos[host.id] ?? null)
  const remoteStatus = useFleetUpdatesStore((s) => s.remoteStatuses[host.id] ?? null)
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE

  const online = host.connection.state === 'online'
  const node: FleetNodeSnapshot | null = summary.nodes.find((entry) => entry.id === host.id) ?? null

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
  const isManualDaemon = isManualDaemonSkipReason(skipReason)
  const checkedAt = remoteStatus?.state.kind === 'idle' ? remoteStatus.state.checkedAt : null
  const hostName = hostDisplayName(host)

  let description: ReactNode
  if (!online) {
    description = currentVersion
      ? `${currentVersion} · ${t('fleet.remoteNotConnected')}`
      : t('fleet.remoteNotConnected')
  } else if (phase === 'checking') {
    description = currentVersion
      ? `${currentVersion} · ${t('fleet.nodeChecking')}`
      : t('fleet.nodeChecking')
  } else if (phase === 'downloading') {
    description = t('fleet.nodeDownloading', {
      version: targetVersion ?? '',
      percent: node?.progress ?? 0,
    })
  } else if (phase === 'restarting') {
    description = node?.restartTimedOut
      ? t('fleet.taskTimeoutSub', { host: hostName })
      : t('fleet.nodeRestarting')
  } else if (phase === 'waiting_idle') {
    description = fleetWaitingText(node, tUpdates)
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
          : t(node?.harnessInstalling ? 'dialog.harnessBusy' : 'fleet.taskBusySub')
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
  } else if (skipReason === 'version_skipped') {
    description = `${currentVersion} → ${targetVersion} · ${t('version.skipped')}`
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

  const hasAttention =
    phase === 'failed' ||
    phase === 'awaiting_confirmation' ||
    phase === 'awaiting_host' ||
    (phase === 'restarting' && node?.restartTimedOut) ||
    isManualDaemon ||
    (isActionableManualSkipReason(skipReason) && Boolean(targetVersion))
  const needsUpdatesLink =
    hasAttention ||
    skipReason === 'version_skipped' ||
    phase === 'available' ||
    phase === 'ready' ||
    phase === 'downloading' ||
    phase === 'waiting_idle'

  return (
    <RowFrame
      text={
        <RowText
          name={t('settings:hosts.page.kettu.name')}
          description={<span aria-live="polite">{description}</span>}
        />
      }
    >
      {!isWeb && needsUpdatesLink && (
        <button
          type="button"
          data-tone={hasAttention ? 'attention' : undefined}
          className="k-host-update-link"
          onClick={() => openFleetUpdatesSettings({ hostId: host.id })}
        >
          <span>{t('settings:hosts.goToUpdates')}</span>
          <Icon icon={ArrowRight01Icon} size={12} />
        </button>
      )}
    </RowFrame>
  )
}
