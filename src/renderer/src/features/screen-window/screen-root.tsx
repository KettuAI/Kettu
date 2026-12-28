import { useCallback, useEffect, useMemo, useRef } from 'react'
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
  const phase = useRemoteDesktopSessionsStore((s) => s.byKey[key]?.phase ?? null)
  const viewerError = useRemoteDesktopSessionsStore((s) => s.byKey[key]?.viewerError ?? null)
  const takenRef = useRef(false)
  const failedRef = useRef(false)
  const sawAttemptRef = useRef(false)

  // The main window keeps its own connection until this one is live; if this window fails before
  // taking over, report back so main closes the hidden window instead of leaving a blank one.
  useEffect(() => {
    if (phase === 'connecting' || phase === 'p2p' || phase === 'reconnecting-p2p') {
      sawAttemptRef.current = true
      return
    }
    if (phase === 'live') {
      if (!takenRef.current) {
        takenRef.current = true
        screenApi.screen.taken()
      }
      return
    }
    if (!takenRef.current && !failedRef.current && sawAttemptRef.current) {
      if (phase === 'error' || phase === 'closed') {
        failedRef.current = true
        screenApi.screen.failed(
          viewerError ?? { code: 'unavailable', message: t('viewer.errorTitle') },
        )
      }
    }
  }, [phase, viewerError, t])

  const sendLastFrame = useCallback((dataUrl: string) => {
    screenApi.screen.saveLastFrame(dataUrl)
  }, [])

  const giveBack = useCallback(() => {
    const session = useRemoteDesktopSessionsStore.getState().byKey[key]
    if (session?.lastFrameDataUrl) screenApi.screen.saveLastFrame(session.lastFrameDataUrl)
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
        hideDisconnect
        onThumbnail={sendLastFrame}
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
