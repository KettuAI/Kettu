// The entry point for opening Remote Desktop from the sidebar's host menu; Settings has its own row.
// Automatically hides on unsupported hosts (e.g. headless Linux daemons) and shows a clear inline hint
// when the host has not yet enabled or authorized Remote Desktop locally.

import { ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { canShow } from '@renderer/app/history'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import {
  isRemoteDesktopSessionAlive,
  remoteDesktopSessionKey,
} from '@renderer/stores/remote-desktop-session-model'
import { useRemoteDesktopSessionsStore } from '@renderer/stores/remote-desktop-session-store'
import { closeRemoteDesktop, openRemoteDesktop, useViewStore } from '@renderer/stores/view'
import { useRemoteDesktopHostStatus } from './remote-desktop-client'
import { unavailableReasonKey } from './unavailable-reason'

/**
 * Sidebar host dropdown item (`Open Remote Desktop` / `Close remote desktop`), hidden when
 * `status.supported === false` unless this host's remote desktop viewer is currently open.
 */
export function RemoteDesktopMenuItem({
  hostId,
  hostName,
  online,
}: {
  hostId: string | null
  hostName: string
  online: boolean
}) {
  const { t } = useTranslation(['remoteDesktop', 'sidebar'])
  const { status, loading, unknown } = useRemoteDesktopHostStatus(hostId, online)
  const isOpen = useViewStore((s) => s.main.kind === 'remote-desktop' && s.main.hostId === hostId)
  const session = useRemoteDesktopSessionsStore(
    (s) => s.byKey[remoteDesktopSessionKey(hostId)] ?? null,
  )
  const sessionAlive = session !== null && isRemoteDesktopSessionAlive(session.phase)
  const isPaused = session?.phase === 'paused'

  // Hide completely when the host reports unsupported (e.g. headless Linux daemon), unless this
  // host's remote desktop view is already open or has a live/paused keep-alive session.
  if (!isOpen && !sessionAlive) {
    if (status && !status.supported) return null
    if (!online && !status) return null
  }

  const reasonKey =
    isOpen || sessionAlive
      ? null
      : loading && !status
        ? 'entry.checking'
        : unavailableReasonKey(status, unknown, online)
  const reasonText = reasonKey ? t(reasonKey) : undefined
  const ready =
    sessionAlive ||
    Boolean(
      online && status?.supported && status.installed && status.enabled && status.permissionsReady,
    )
  const enabled = isOpen || ready
  const actionLabel = isOpen
    ? t('entry.close')
    : isPaused
      ? t('entry.resume')
      : sessionAlive
        ? t('entry.return')
        : t('entry.open')

  return (
    <div role="none" title={!enabled ? reasonText : undefined}>
      <DropdownMenuItem
        data-reason={reasonText ? '' : undefined}
        disabled={!enabled}
        className={reasonText ? 'h-auto items-start py-1.5' : undefined}
        onClick={() => {
          if (isOpen) {
            closeRemoteDesktop(hostId, canShow)
          } else if (ready) {
            openRemoteDesktop(hostId, hostName)
          }
        }}
      >
        <MenuGlyph icon={ComputerIcon} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{actionLabel}</span>
          {reasonText && (
            <span className="mt-0.5 text-caption leading-snug text-tertiary">{reasonText}</span>
          )}
        </span>
      </DropdownMenuItem>
    </div>
  )
}
