// The main window's page for a computer's screen: the viewer with the way back to the hub, or where
// the screen went when a window of its own has it.

import { useMemo, type ReactNode } from 'react'
import { ArrowLeft01Icon, ComputerIcon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RemoteDesktopRouteKind } from '@shared/remote-desktop'
import { isLocalHost } from '@shared/remote/address'
import { backTo } from '@renderer/app/history'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { useCaptioned, useCornered } from '@renderer/features/shell/corner'
import { SHEET_HEAD } from '@renderer/features/shell/sheet'
import { CaptionSpace, CornerControlsSpace } from '@renderer/features/shell/top-bar'
import { cn } from '@renderer/lib/utils'
import { useHostsStore } from '@renderer/stores/hosts'
import {
  remoteDesktopSessionKey,
  useRemoteDesktopSessionsStore,
} from '@renderer/stores/remote-desktop-sessions'
import {
  bringScreenBack,
  hasScreenWindows,
  moveScreenOut,
  showScreenWindow,
} from '@renderer/stores/screen-windows'
import { useScreenReturn, useScreenWindow } from '@renderer/stores/screen-window-list'
import { openRemoteDesktopHub } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { RemoteDesktopViewer } from './remote-desktop-viewer'
import './remote-desktop-viewer.css'

// Leaving does not disconnect: the viewer's unmount pauses the picture and keeps the connection.
const backToHub = (): void =>
  backTo({ kind: 'remote-desktop-hub' }, () => openRemoteDesktopHub({ forceList: true }))

function BarStart({ cornered }: { cornered: boolean }) {
  const { t } = useTranslation('remoteDesktop')
  return (
    <>
      {cornered && <CornerControlsSpace />}
      <div className="k-rd-header__start app-region-no-drag">
        <button
          type="button"
          className="k-rd-back-pill"
          aria-label={t('viewer.backToHubHint')}
          title={t('viewer.backToHubHint')}
          onClick={backToHub}
        >
          <Icon icon={ArrowLeft01Icon} size={14} />
          <span>{t('title')}</span>
        </button>
        <span className="k-rd-crumb-sep" aria-hidden>
          /
        </span>
      </div>
    </>
  )
}

/** What the page shows while a window of its own has the screen. */
function InItsWindow({
  hostId,
  name,
  barStart,
  barEnd,
  cornered,
}: {
  hostId: string
  name: string
  barStart: ReactNode
  barEnd: ReactNode
  cornered: boolean
}) {
  const { t } = useTranslation('remoteDesktop')
  return (
    <div data-kettu-region="remote-desktop" className="k-rd-page">
      <header
        data-kettu-region="topbar"
        data-corner-head=""
        className={cn('k-rd-header app-region-drag', SHEET_HEAD)}
        data-cornered={cornered || undefined}
      >
        {barStart}
        <div className="k-rd-header__left app-region-no-drag">
          <span className="k-rd-host-name">{name}</span>
        </div>
        {barEnd}
      </header>
      <div className="k-rd-stage">
        <div className="k-rd-empty" role="status">
          <span className="k-rd-empty__icon" aria-hidden>
            <Icon icon={ComputerIcon} size={18} />
          </span>
          <h2>{t('viewer.ownWindow.title')}</h2>
          <p>{t('viewer.ownWindow.summary', { host: name })}</p>
          <div className="k-rd-empty__actions">
            <Button size="sm" variant="secondary" onClick={() => bringScreenBack(hostId)}>
              {t('viewer.ownWindow.back')}
            </Button>
            <Button size="sm" variant="primary" onClick={() => showScreenWindow(hostId)}>
              {t('viewer.ownWindow.show')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

export function RemoteDesktopPage({
  hostId,
  hostName,
}: {
  hostId: string | null
  hostName?: string
}) {
  const { t } = useTranslation('remoteDesktop')
  const cornered = useCornered()
  const captioned = useCaptioned()
  const own = useScreenWindow(hostId)
  const returning = useScreenReturn(hostId)
  const movable = useRemoteDesktopSessionsStore((s) => {
    const session = s.byKey[remoteDesktopSessionKey(hostId)]
    return session?.phase === 'live' && session.ownLane
  })

  const desktopHost = useHostsStore((s) =>
    hostId ? (s.status?.hosts?.find((h) => h.id === hostId) ?? null) : null,
  )
  const webHost = useWebHostStore((s) => (hostId === null ? s.host : null))

  const displayName = hostName || desktopHost?.name || webHost?.name || t('title')
  const fallbackRouteKind: RemoteDesktopRouteKind = useMemo(() => {
    if (hostId !== null) {
      if (desktopHost?.ssh) return 'ssh'
      if (desktopHost?.connection.state === 'online') {
        if ('peer' in desktopHost.connection) return 'p2p'
        if ('address' in desktopHost.connection) {
          return isLocalHost(desktopHost.connection.address.host) ? 'lan-direct' : 'direct'
        }
        return desktopHost.connection.own ? 'own-relay' : 'relay'
      }
      return 'relay'
    }
    if (webHost?.connection.state === 'online') {
      if ('peer' in webHost.connection) return 'p2p'
      if ('address' in webHost.connection) {
        return isLocalHost(webHost.connection.address.host) ? 'lan-direct' : 'direct'
      }
      return webHost.connection.own ? 'own-relay' : 'relay'
    }
    return 'local'
  }, [hostId, desktopHost, webHost])

  const barStart = <BarStart cornered={cornered} />
  const barEnd = captioned && <CaptionSpace />

  if (hostId !== null && own?.taken && !returning) {
    return (
      <InItsWindow
        hostId={hostId}
        name={displayName}
        barStart={barStart}
        barEnd={barEnd}
        cornered={cornered}
      />
    )
  }
  return (
    <RemoteDesktopViewer
      hostId={hostId}
      name={displayName}
      routeKind={fallbackRouteKind}
      barStart={barStart}
      barEnd={barEnd}
      cornered={cornered}
      attach={returning ?? undefined}
      move={
        hostId !== null && hasScreenWindows
          ? {
              icon: LinkSquare02Icon,
              label: t('viewer.ownWindow.open'),
              disabled: !movable,
              run: () => moveScreenOut(hostId),
            }
          : undefined
      }
    />
  )
}

export default RemoteDesktopPage
