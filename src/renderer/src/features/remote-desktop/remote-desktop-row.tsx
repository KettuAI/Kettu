import { ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { SetButton } from '@renderer/features/settings/controls'
import { RowFrame, RowText } from '@renderer/features/settings/rows'
import { openRemoteDesktop } from '@renderer/stores/view'
import { useRemoteDesktopHostStatus } from './remote-desktop-client'
import { unavailableReasonKey } from './unavailable-reason'

/** Settings › Remote Control host action row (`Open Remote Desktop`), hidden when unsupported. */
export function RemoteDesktopHostRow({
  hostId,
  hostName,
  online,
}: {
  hostId: string | null
  hostName: string
  online: boolean
}) {
  const { t } = useTranslation(['remoteDesktop', 'sidebar', 'common'])
  const { status, loading, unknown, refresh } = useRemoteDesktopHostStatus(hostId, online)

  if (status && !status.supported) return null

  const reasonKey =
    loading && !status ? 'entry.checking' : unavailableReasonKey(status, unknown, online)
  const ready = Boolean(
    online && status?.supported && status.installed && status.enabled && status.permissionsReady,
  )

  const description = reasonKey
    ? t(reasonKey)
    : status && status.viewerCount > 0
      ? t('entry.activeDesc', { count: status.viewerCount })
      : t('entry.readyDesc', { host: hostName })

  return (
    <RowFrame text={<RowText name={t('entry.rowTitle')} description={description} />}>
      <SetButton
        variant="secondary"
        disabled={!ready && !unknown}
        icon={<Icon icon={ComputerIcon} size={14} />}
        onClick={() => (unknown ? refresh() : openRemoteDesktop(hostId, hostName))}
      >
        {unknown ? t('common:actions.retry') : t('entry.open')}
      </SetButton>
    </RowFrame>
  )
}
