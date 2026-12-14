// Host entry points for opening Remote Desktop from the sidebar host menu and Settings › Remote Control.
// Automatically hides on unsupported hosts (e.g. headless Linux daemons) and shows a clear inline hint
// when the host has not yet enabled or authorized Remote Desktop locally.

import { ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RemoteDesktopHostStatus } from '@shared/remote-desktop'
import { Icon } from '@renderer/components/affect/app-shell'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { SetButton } from '@renderer/features/settings/controls'
import { RowFrame, RowText } from '@renderer/features/settings/rows'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { openRemoteDesktop } from '@renderer/stores/view'
import { useRemoteDesktopHostStatus } from './remote-desktop-client'

type UnavailableReasonKey =
  | 'entry.offlineHint'
  | 'entry.checking'
  | 'entry.installLocalHint'
  | 'entry.enableLocalHint'
  | 'entry.permissionLocalHint'

function unavailableReasonKey(
  status: RemoteDesktopHostStatus | null,
  online: boolean,
): UnavailableReasonKey | null {
  if (!online) return 'entry.offlineHint'
  if (!status) return 'entry.checking'
  if (!status.installed) return 'entry.installLocalHint'
  if (!status.enabled) return 'entry.enableLocalHint'
  if (!status.permissionsReady) return 'entry.permissionLocalHint'
  return null
}

/** Sidebar host dropdown item (`Open Remote Desktop`), hidden when `status.supported === false`. */
export function RemoteDesktopMenuItem({
  hostId,
  hostName,
  online,
}: {
  hostId: string | null
  hostName: string
  online: boolean
}) {
  const { t } = useTranslation('remoteDesktop')
  const { status, loading } = useRemoteDesktopHostStatus(hostId, online)

  // Hide completely when the host reports unsupported (e.g. headless Linux daemon).
  if (status && !status.supported) return null
  if (!online && !status) return null

  const reasonKey = loading && !status ? 'entry.checking' : unavailableReasonKey(status, online)
  const reasonText = reasonKey ? t(reasonKey) : undefined
  const ready = Boolean(
    online && status?.supported && status.installed && status.enabled && status.permissionsReady,
  )

  return (
    <div role="none" title={!ready ? reasonText : undefined}>
      <DropdownMenuItem
        disabled={!ready}
        onClick={() => {
          if (ready) openRemoteDesktop(hostId, hostName)
        }}
      >
        <MenuGlyph icon={ComputerIcon} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{t('entry.open')}</span>
          {reasonText && (
            <span title={reasonText} className="truncate text-[11px] text-muted-foreground">
              {reasonText}
            </span>
          )}
        </span>
      </DropdownMenuItem>
    </div>
  )
}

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
  const { t } = useTranslation('remoteDesktop')
  const { status, loading } = useRemoteDesktopHostStatus(hostId, online)

  if (status && !status.supported) return null

  const reasonKey = loading && !status ? 'entry.checking' : unavailableReasonKey(status, online)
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
        disabled={!ready}
        icon={<Icon icon={ComputerIcon} size={14} />}
        onClick={() => openRemoteDesktop(hostId, hostName)}
      >
        {t('entry.open')}
      </SetButton>
    </RowFrame>
  )
}
