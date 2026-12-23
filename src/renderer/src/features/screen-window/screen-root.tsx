import { useCallback, useEffect, useMemo } from 'react'
import { PictureInPictureExitIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ScreenHandover } from '@shared/screen-window'
import { RemoteDesktopViewer } from '@renderer/features/remote-desktop/remote-desktop-viewer'
import { hasCaptionButtons, isMac } from '@renderer/lib/platform'
import {
  remoteDesktopSessionKey,
  useRemoteDesktopSessionsStore,
} from '@renderer/stores/remote-desktop-sessions'
import { screenApi } from './api'

export function ScreenRoot({ target }: { target: ScreenHandover }) {
  const { t } = useTranslation('remoteDesktop')
  const { hostId, hostName } = target
  const key = remoteDesktopSessionKey(hostId)
  const live = useRemoteDesktopSessionsStore((s) => s.byKey[key]?.phase === 'live')

  // The main window keeps its own connection until this one is there.
  useEffect(() => {
    if (live) screenApi.screen.taken()
  }, [live])

  const giveBack = useCallback(() => {
    const session = useRemoteDesktopSessionsStore.getState().byKey[key]
    screenApi.screen.giveBack({
      hostId,
      hostName,
      mode: session?.mode ?? target.mode,
      quality: session?.quality ?? target.quality,
      routeKind: session?.routeKind ?? target.routeKind,
    })
  }, [hostId, hostName, key, target])
  useEffect(() => screenApi.screen.onAskedBack(giveBack), [giveBack])

  const attach = useMemo(
    () => ({ initialMode: target.mode, quality: target.quality, takeOver: true }),
    [target],
  )
  return (
    <div className="k-screen-window">
      <RemoteDesktopViewer
        hostId={hostId}
        name={hostName}
        routeKind={target.routeKind ?? 'direct'}
        attach={attach}
        cornered={isMac}
        barEnd={
          hasCaptionButtons && (
            <span aria-hidden data-caption-space="" className="w-(--caption-room) shrink-0" />
          )
        }
        move={{ icon: PictureInPictureExitIcon, label: t('viewer.ownWindow.back'), run: giveBack }}
      />
    </div>
  )
}
