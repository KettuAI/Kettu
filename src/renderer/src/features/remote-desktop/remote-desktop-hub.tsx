// Unified Remote Desktop management hub:
// - Active & background keep-alive suspended sessions (with last-frame thumbnail, countdown, instant resume & disconnect)
// - Paired graphical desktop fleet (filtering out confirmed headless Linux daemons)
// - This computer host status shortcut card (pointing to Marketplace single-home + quick incoming disconnect)
// - Recent control activity for this window session

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowReloadHorizontalIcon,
  ComputerIcon,
  Cursor02Icon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  REMOTE_DESKTOP_IDLE_SUSPEND_MS,
  type RemoteDesktopHostStatus,
} from '@shared/remote-desktop'
import { isHostOnCommunityRelay } from '@shared/remote/relay-ui-model'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { nativePluginItemKey } from '@renderer/features/marketplace/native-plugin-hooks'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  connectionText,
  mainRelayOrigin,
  platformName,
  routeName,
} from '@renderer/features/settings/host-text'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { PageHead } from '@renderer/features/shell/top-bar'
import { errorMessage } from '@renderer/lib/host'
import { pageGlide } from '@renderer/lib/row-glide'
import { isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { isAway, useHostsStore, useOtherHosts, type OtherHost } from '@renderer/stores/hosts'
import {
  disconnectRemoteDesktopSession,
  isRemoteDesktopSessionAlive,
  remoteDesktopSessionKey,
  useRemoteDesktopSessionsStore,
  type RemoteDesktopSessionSnapshot,
} from '@renderer/stores/remote-desktop-sessions'
import { useScreenWindow } from '@renderer/stores/screen-window-list'
import { showScreenWindow } from '@renderer/stores/screen-windows'
import { useSettingsStore } from '@renderer/stores/settings'
import { openMarketplace, openRemoteDesktop } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  refreshRemoteDesktopHostStatus,
  requestRemoteDesktop,
  retainRemoteDesktopStatusSubscription,
  useCachedRemoteDesktopStatuses,
  useRemoteDesktopHostStatus,
  useUnknownRemoteDesktopHosts,
} from './remote-desktop-client'
import { useScreenPlugin } from './screen-plugin'
import './remote-desktop-hub.css'

const glideRows = pageGlide('.k-rd-hub__row--clickable')

function formatRemaining(expiresAt: number | null, now: number): string {
  if (!expiresAt) return '00:00'
  const maxSec = Math.round(REMOTE_DESKTOP_IDLE_SUSPEND_MS / 1000)
  const sec = Math.min(maxSec, Math.max(0, Math.ceil((expiresAt - now) / 1000)))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function formatDuration(startedAt: number, endedAt: number | null, now: number): string {
  const sec = Math.max(1, Math.round(((endedAt ?? now) - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

export function RemoteDesktopHub() {
  const { t } = useTranslation(['remoteDesktop', 'sidebar'])
  const { t: ts } = useTranslation('settings')
  const otherHosts = useOtherHosts()
  const webHost = useWebHostStore((s) => (isWeb ? s.host : null))
  const cachedStatuses = useCachedRemoteDesktopStatuses()
  const unknownHosts = useUnknownRemoteDesktopHosts()
  const sessionsByKey = useRemoteDesktopSessionsStore((s) => s.byKey)
  const recentActivity = useRemoteDesktopSessionsStore((s) => s.recentActivity)
  const { plugin: screen } = useScreenPlugin()
  const localInstalled = screen?.installState === 'installed'
  const rdEnabled = useSettingsStore((s) => s.settings.remoteDesktop.enabled)
  const allowRemoteAgentAutomation = useSettingsStore(
    (s) => s.settings.computerUse.allowRemoteAgentAutomation,
  )
  const updateLocalSettings = useSettingsStore((s) => s.update)

  const canShowLocalHost = !isWeb && (isMac || isWindows)
  const { status: localStatus, unknown: localUnknown } = useRemoteDesktopHostStatus(
    null,
    isWeb ? webHost?.connection.state === 'online' : canShowLocalHost && localInstalled,
  )

  const [refreshing, setRefreshing] = useState(false)
  const [disconnectingLocal, setDisconnectingLocal] = useState(false)
  const spinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Subscribe to live status events for online paired hosts while the hub is open.
  const onlineHostIds = useMemo(
    () =>
      otherHosts
        .filter((host) => !isAway(host.connection))
        .map((host) => host.id)
        .sort(),
    [otherHosts],
  )
  const onlineHostKey = onlineHostIds.join(',')

  useEffect(() => {
    if (isWeb || !onlineHostKey) return
    const unsubs: (() => void)[] = []
    for (const hostId of onlineHostKey.split(',')) {
      if (!hostId) continue
      unsubs.push(retainRemoteDesktopStatusSubscription(hostId))
    }
    return () => {
      for (const unsub of unsubs) unsub()
    }
  }, [onlineHostKey])

  useEffect(
    () => () => {
      if (spinTimerRef.current) clearTimeout(spinTimerRef.current)
    },
    [],
  )

  const activeSessions = useMemo(
    () =>
      Object.values(sessionsByKey)
        .filter((session) => isRemoteDesktopSessionAlive(session.phase))
        .sort((a, b) => (b.connectedAt ?? 0) - (a.connectedAt ?? 0)),
    [sessionsByKey],
  )

  const hasPausedSession = activeSessions.some((session) => session.phase === 'paused')
  const baseNow = useNow()
  const [pausedTickNow, setPausedTickNow] = useState(() => Date.now())
  useEffect(() => {
    if (!hasPausedSession) return
    const timer = setInterval(() => setPausedTickNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [hasPausedSession])
  const now = hasPausedSession ? Math.max(pausedTickNow, baseNow) : baseNow

  // Partition paired hosts into graphical desktop hosts vs confirmed headless daemons.
  const { desktopHosts, headlessCount } = useMemo(() => {
    const list: OtherHost[] = []
    let headless = 0
    for (const host of otherHosts) {
      const status = cachedStatuses[host.id]
      if (status && !status.supported) {
        headless += 1
        continue
      }
      list.push(host)
    }
    // Sort online & ready hosts before offline ones.
    list.sort((a, b) => {
      const aAway = isAway(a.connection) ? 1 : 0
      const bAway = isAway(b.connection) ? 1 : 0
      if (aAway !== bAway) return aAway - bAway
      return a.name.localeCompare(b.name)
    })
    return { desktopHosts: list, headlessCount: headless }
  }, [otherHosts, cachedStatuses])

  const handleRefresh = (): void => {
    setRefreshing(true)
    if (spinTimerRef.current) clearTimeout(spinTimerRef.current)
    const tasks: Promise<unknown>[] = []
    if (isWeb) {
      if (webHost?.connection.state === 'online') tasks.push(refreshRemoteDesktopHostStatus(null))
    } else {
      if (canShowLocalHost && localInstalled) tasks.push(refreshRemoteDesktopHostStatus(null))
      for (const hostId of onlineHostIds) {
        tasks.push(refreshRemoteDesktopHostStatus(hostId))
      }
    }
    const minSpin = new Promise((resolve) => {
      spinTimerRef.current = setTimeout(resolve, 520)
    })
    void Promise.allSettled([...tasks, minSpin]).finally(() => setRefreshing(false))
  }

  const handleDisconnectLocalViewers = async (): Promise<void> => {
    setDisconnectingLocal(true)
    try {
      await requestRemoteDesktop(null, 'remoteDesktop.disconnectAll', {})
      void refreshRemoteDesktopHostStatus(null)
    } catch (err) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    } finally {
      setDisconnectingLocal(false)
    }
  }

  const openLocalPluginHome = (): void => {
    openMarketplace({
      item: screen ? nativePluginItemKey(screen.id) : undefined,
      tab: localInstalled ? 'installed' : 'plugins',
      hostId: null,
    })
  }

  const localStatusBadge = !localInstalled
    ? { label: t('hub.local.notInstalled'), tone: 'neutral' as const }
    : localStatus && !localStatus.permissionsReady
      ? { label: t('hub.local.permissionsRequired'), tone: 'warning' as const }
      : !rdEnabled
        ? { label: t('hub.local.off'), tone: 'neutral' as const }
        : localUnknown
          ? { label: t('sidebar:work.unknown'), tone: 'neutral' as const }
          : (localStatus?.viewerCount ?? 0) > 0
            ? {
                label: t('hub.local.connectedCount', { count: localStatus!.viewerCount }),
                tone: 'success' as const,
              }
            : { label: t('hub.local.ready'), tone: 'success' as const }

  return (
    <div data-kettu-region="remote-desktop" className="k-rd-hub">
      <PageHead page="remoteDesktop" title={t('title')} />
      <div className="k-rd-hub__scroll">
        <div className="k-rd-hub__col">
          <header className="k-rd-hub__header">
            <div>
              <h1 className="k-rd-hub__title hidden phone:block">{t('title')}</h1>
              <p className="k-rd-hub__sub">{t('hub.subtitle')}</p>
            </div>
            <div className="k-rd-hub__header-actions">
              <Button
                size="sm"
                variant="secondary"
                icon={
                  <span className={cn('inline-flex', refreshing && 'k-rd-hub__spin')} aria-hidden>
                    <Icon icon={ArrowReloadHorizontalIcon} size={14} />
                  </span>
                }
                onClick={handleRefresh}
              >
                {t('hub.refresh')}
              </Button>
            </div>
          </header>

          {/* Section 1: Active & Suspended Keep-Alive Sessions */}
          {activeSessions.length > 0 && (
            <section className="k-rd-hub__sec" aria-label={t('hub.active.title')}>
              <div className="k-rd-hub__sec-head">
                <h2 className="k-rd-hub__sec-title">
                  <span>{t('hub.active.title')}</span>
                  <span className="k-rd-hub__sec-count">{activeSessions.length}</span>
                </h2>
                <span className="k-rd-hub__sec-hint">{t('hub.active.keepAliveHint')}</span>
              </div>

              <div className="k-rd-hub__session-grid">
                {activeSessions.map((session) => (
                  <ActiveSessionCard key={session.key} session={session} now={now} />
                ))}
              </div>
            </section>
          )}

          {/* Section 2: Paired Desktop Fleet (or connected host on Web) */}
          <section className="k-rd-hub__sec" aria-label={t('hub.hosts.title')}>
            <div className="k-rd-hub__sec-head">
              <h2 className="k-rd-hub__sec-title">
                <span>{t('hub.hosts.title')}</span>
                <span className="k-rd-hub__sec-count">
                  {isWeb ? (webHost ? 1 : 0) : desktopHosts.length}
                </span>
              </h2>
              {!isWeb && headlessCount > 0 && (
                <span className="k-rd-hub__sec-hint">
                  {t('hub.hosts.headlessOmitted', { count: headlessCount })}
                </span>
              )}
            </div>

            <div ref={glideRows} className="k-rd-hub__card">
              {isWeb ? (
                webHost ? (
                  <WebHostRow
                    name={webHost.name}
                    online={webHost.connection.state === 'online'}
                    status={localStatus}
                    unknown={localUnknown}
                    session={sessionsByKey[remoteDesktopSessionKey(null)] ?? null}
                  />
                ) : (
                  <div className="k-rd-hub__empty">
                    <span className="k-rd-hub__empty-icon" aria-hidden>
                      <Icon icon={ComputerIcon} size={18} />
                    </span>
                    <h3>{t('hub.hosts.emptyTitle')}</h3>
                    <p>{t('hub.hosts.emptyDesc')}</p>
                  </div>
                )
              ) : desktopHosts.length === 0 ? (
                <div className="k-rd-hub__empty">
                  <span className="k-rd-hub__empty-icon" aria-hidden>
                    <Icon icon={ComputerIcon} size={18} />
                  </span>
                  <h3>{t('hub.hosts.emptyTitle')}</h3>
                  <p>{t('hub.hosts.emptyDesc')}</p>
                </div>
              ) : (
                desktopHosts.map((host) => (
                  <DesktopHostRow
                    key={host.id}
                    host={host}
                    status={cachedStatuses[host.id] ?? null}
                    unknown={unknownHosts.has(host.id)}
                    session={sessionsByKey[remoteDesktopSessionKey(host.id)] ?? null}
                    now={now}
                    ts={ts}
                  />
                ))
              )}
            </div>
          </section>

          {/* Section 3: This Computer Host Status (Desktop macOS & Windows) */}
          {canShowLocalHost && (
            <section className="k-rd-hub__sec" aria-label={t('hub.local.title')}>
              <div className="k-rd-hub__sec-head">
                <h2 className="k-rd-hub__sec-title">{t('hub.local.title')}</h2>
              </div>

              <div ref={glideRows} className="k-rd-hub__card">
                <div
                  role="button"
                  tabIndex={0}
                  className="k-rd-hub__row k-rd-hub__row--clickable"
                  onClick={openLocalPluginHome}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      openLocalPluginHome()
                    }
                  }}
                >
                  <span className="k-rd-hub__tile" aria-hidden>
                    <Icon icon={ComputerIcon} size={15} />
                  </span>
                  <div className="k-rd-hub__row-main">
                    <div className="k-rd-hub__row-title">
                      <span className="k-rd-hub__row-name">{t('hub.local.pluginRow')}</span>
                      <span
                        className={cn(
                          'k-rd-hub__pill',
                          localStatusBadge.tone === 'success' && 'k-rd-hub__pill--success',
                          localStatusBadge.tone === 'warning' && 'k-rd-hub__pill--warning',
                        )}
                      >
                        {localStatusBadge.label}
                      </span>
                    </div>
                    <div className="k-rd-hub__row-desc">{t('hub.local.pluginDesc')}</div>
                  </div>
                  <div className="k-rd-hub__row-end">
                    <span className="k-rd-hub__row-link">
                      {localInstalled ? t('hub.local.manage') : t('hub.local.install')}
                    </span>
                  </div>
                </div>

                <div className="k-rd-hub__row">
                  <span className="k-rd-hub__tile" aria-hidden>
                    <Icon icon={Cursor02Icon} size={15} />
                  </span>
                  <div className="k-rd-hub__row-main">
                    <div className="k-rd-hub__row-title">
                      <span className="k-rd-hub__row-name">{t('hub.local.allowRemoteAgent')}</span>
                    </div>
                    <div className="k-rd-hub__row-desc">{t('hub.local.allowRemoteAgentDesc')}</div>
                  </div>
                  <div className="k-rd-hub__row-end">
                    <Switch
                      aria-label={t('hub.local.allowRemoteAgent')}
                      checked={allowRemoteAgentAutomation}
                      onCheckedChange={(on) => {
                        void updateLocalSettings({
                          computerUse: { allowRemoteAgentAutomation: on },
                        }).catch((error: unknown) => {
                          toast(errorMessage(error))
                        })
                      }}
                    />
                  </div>
                </div>

                {localStatus && localStatus.viewerCount > 0 && (
                  <div className="k-rd-hub__row">
                    <span className="k-rd-hub__dot k-rd-hub__dot--live" aria-hidden />
                    <div className="k-rd-hub__row-main">
                      <div className="k-rd-hub__row-title">
                        <span className="k-rd-hub__row-name">
                          {localStatus.activeController
                            ? t('hub.local.controlledBy', {
                                device: localStatus.activeController.deviceName,
                              })
                            : t('hub.local.connectedCount', { count: localStatus.viewerCount })}
                        </span>
                      </div>
                      <div className="k-rd-hub__row-desc">{t('hub.local.activeNotice')}</div>
                    </div>
                    <div className="k-rd-hub__row-end">
                      <button
                        type="button"
                        className="k-rd-hub__danger-btn"
                        disabled={disconnectingLocal}
                        onClick={() => void handleDisconnectLocalViewers()}
                      >
                        <Icon icon={StopCircleIcon} size={13} />
                        <span>{t('hub.local.disconnectAll')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Section 4: Recent Control Activity (shown only when non-empty) */}
          {recentActivity.length > 0 && (
            <section className="k-rd-hub__sec" aria-label={t('hub.activity.title')}>
              <div className="k-rd-hub__sec-head">
                <h2 className="k-rd-hub__sec-title">{t('hub.activity.title')}</h2>
              </div>
              <div className="k-rd-hub__card">
                {recentActivity.map((item) => (
                  <div key={item.id} className="k-rd-hub__row">
                    <span
                      className={cn(
                        'k-rd-hub__dot',
                        item.status === 'live' && 'k-rd-hub__dot--live',
                        item.status === 'paused' && 'k-rd-hub__dot--paused',
                      )}
                      aria-hidden
                    />
                    <div className="k-rd-hub__row-main">
                      <div className="k-rd-hub__row-desc">
                        <strong className="font-medium text-primary">{item.hostName}</strong>
                        {item.routeKind && ` · ${t(`viewer.route.${item.routeKind}`)}`}
                        {item.status === 'paused'
                          ? ` · ${t('hub.state.paused')}`
                          : item.status === 'live'
                            ? ` · ${t('hub.state.live')}`
                            : item.closeReason === 'idle_timeout'
                              ? ` · ${t('hub.activity.idleEnded')}`
                              : ` · ${t('hub.activity.ended')}`}
                      </div>
                    </div>
                    <span className="k-rd-hub__activity-time">
                      {formatDuration(item.startedAt, item.endedAt, now)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

function ActiveSessionCard({
  session,
  now,
}: {
  session: RemoteDesktopSessionSnapshot
  now: number
}) {
  const { t } = useTranslation('remoteDesktop')
  const isPaused = session.phase === 'paused'
  const isAgent = Boolean(session.agentOperator)
  const routeLabel = session.routeKind ? t(`viewer.route.${session.routeKind}`) : null
  const displayCount = session.displays.length

  const detailParts: string[] = []
  if (session.rttMs !== null) detailParts.push(`${session.rttMs} ms`)
  if (displayCount > 0) {
    detailParts.push(t('viewer.displayIndex', { index: session.activeDisplayIndex + 1 }))
  }
  detailParts.push(
    isPaused
      ? t('hub.active.pausedDesc')
      : session.mode === 'view'
        ? t('viewer.readOnly')
        : t('viewer.controlling'),
  )

  return (
    <article className="k-rd-hub__session-card">
      <div className="k-rd-hub__thumb">
        {session.lastFrameDataUrl ? (
          <img
            src={session.lastFrameDataUrl}
            alt={t('viewer.canvasLabel', { host: session.hostName })}
            className="k-rd-hub__thumb-img"
          />
        ) : (
          <div className="k-rd-hub__thumb-placeholder">
            <Icon icon={ComputerIcon} size={22} />
            <span>{session.hostName}</span>
          </div>
        )}
        <span className="k-rd-hub__thumb-badge">
          {isAgent ? (
            <TurnDots phase="working" />
          ) : (
            <span
              className={cn(
                'k-rd-hub__dot',
                isPaused ? 'k-rd-hub__dot--paused' : 'k-rd-hub__dot--live',
              )}
              aria-hidden
            />
          )}
          <span>
            {isPaused
              ? t('hub.active.pausedCountdown', {
                  time: formatRemaining(session.pauseExpiresAt, now),
                })
              : session.phase === 'live'
                ? t('hub.state.live')
                : t('hub.state.connecting')}
          </span>
        </span>
      </div>

      <div className="k-rd-hub__card-body">
        <div className="k-rd-hub__card-meta">
          <div className="k-rd-hub__card-title">
            <span>{session.hostName}</span>
            {routeLabel && (
              <span className="k-rd-hub__pill k-rd-hub__pill--success">{routeLabel}</span>
            )}
          </div>
          <div className="k-rd-hub__card-desc">{detailParts.join(' · ')}</div>
        </div>

        <div className="k-rd-hub__card-actions">
          <Button
            size="sm"
            variant="primary"
            onClick={() => openRemoteDesktop(session.hostId, session.hostName)}
          >
            {isPaused ? t('hub.actions.resume') : t('hub.actions.open')}
          </Button>
          <button
            type="button"
            className="k-rd-hub__danger-btn k-rd-hub__card-actions-end"
            onClick={() => disconnectRemoteDesktopSession(session.hostId, 'user')}
          >
            <Icon icon={StopCircleIcon} size={13} />
            <span>{t('viewer.disconnect')}</span>
          </button>
        </div>
      </div>
    </article>
  )
}

function DesktopHostRow({
  host,
  status,
  unknown,
  session,
  now,
  ts,
}: {
  host: OtherHost
  status: RemoteDesktopHostStatus | null
  unknown: boolean
  session: RemoteDesktopSessionSnapshot | null
  now: number
  ts: ReturnType<typeof useTranslation<'settings'>>['t']
}) {
  const { t } = useTranslation(['remoteDesktop', 'sidebar', 'common'])
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const away = isAway(host.connection)
  const communityRelayOnly =
    !away && isHostOnCommunityRelay(host, relayNodes, mainRelayOrigin(relayNodes))
  const sessionAlive = session !== null && isRemoteDesktopSessionAlive(session.phase)
  const isPaused = session?.phase === 'paused'
  const ownWindow = useScreenWindow(host.id)?.taken === true

  const ready = Boolean(
    !away && status?.supported && status.installed && status.enabled && status.permissionsReady,
  )

  let unavailableHint: string | null = null
  if (away) unavailableHint = connectionText(ts, host, now)
  else if (unknown) unavailableHint = t('sidebar:work.unknown')
  else if (!status) unavailableHint = t('entry.checking')
  else if (!status.installed) unavailableHint = t('entry.installLocalHint')
  else if (!status.enabled) unavailableHint = t('entry.enableLocalHint')
  else if (!status.permissionsReady) unavailableHint = t('entry.permissionLocalHint')

  const metaParts: string[] = [platformName(host.platform)]
  if (!away) metaParts.push(routeName(ts, host, relayNodes))
  if (status && status.displays.length > 0) {
    metaParts.push(t('hub.hosts.displays', { count: status.displays.length }))
  }
  const descText = unavailableHint
    ? away
      ? `${platformName(host.platform)} · ${unavailableHint}`
      : `${metaParts.join(' · ')} · ${unavailableHint}`
    : communityRelayOnly
      ? `${metaParts.join(' · ')} · ${t('hub.hosts.p2pHint')}`
      : metaParts.join(' · ')

  const badge = ownWindow
    ? { label: t('hub.state.ownWindow'), tone: 'success' as const }
    : isPaused
      ? { label: t('hub.state.paused'), tone: 'success' as const }
      : sessionAlive
        ? { label: t('hub.state.live'), tone: 'success' as const }
        : status?.agentOperator
          ? {
              label: status.agentOperator.sourceHostName
                ? t('hub.state.remoteAgentActive', {
                    host: status.agentOperator.sourceHostName,
                    agent: status.agentOperator.agentName,
                  })
                : t('hub.state.agentActive', { agent: status.agentOperator.agentName }),
              tone: 'attention' as const,
            }
          : !away && ready && communityRelayOnly
            ? { label: t('hub.state.p2pNeeded'), tone: 'warning' as const }
            : !away && ready
              ? { label: t('hub.state.ready'), tone: 'neutral' as const }
              : null

  const actionLabel = ownWindow
    ? t('viewer.ownWindow.show')
    : isPaused
      ? t('hub.actions.resume')
      : sessionAlive
        ? t('hub.actions.return')
        : communityRelayOnly
          ? t('hub.actions.connectP2p')
          : t('hub.actions.connect')

  const canOpen = ready || sessionAlive || ownWindow
  const canRetry = unknown && !away && !sessionAlive && !ownWindow
  const open = (): void => {
    if (ownWindow) showScreenWindow(host.id)
    else openRemoteDesktop(host.id, host.name)
  }

  return (
    <div
      className={cn(
        'k-rd-hub__row',
        canOpen && 'k-rd-hub__row--clickable',
        away && 'k-rd-hub__row--dimmed',
      )}
      onClick={() => {
        if (canOpen) open()
      }}
    >
      <span className="k-rd-hub__tile" aria-hidden>
        <HostIcon platform={host.platform} className="size-4" />
      </span>
      <div className="k-rd-hub__row-main">
        <div className="k-rd-hub__row-title">
          <span className="k-rd-hub__row-name">{host.name}</span>
          {badge && (
            <span
              className={cn(
                'k-rd-hub__pill',
                badge.tone === 'success' && 'k-rd-hub__pill--success',
                badge.tone === 'warning' && 'k-rd-hub__pill--warning',
                badge.tone === 'attention' && 'k-rd-hub__pill--attention',
              )}
            >
              {badge.label}
            </span>
          )}
        </div>
        <div className="k-rd-hub__row-desc" title={descText}>
          {descText}
        </div>
      </div>
      <div className="k-rd-hub__row-end" onClick={(e) => e.stopPropagation()}>
        <Button
          size="sm"
          variant={isPaused || sessionAlive || ownWindow ? 'primary' : 'secondary'}
          disabled={!canOpen && !canRetry}
          title={!canOpen && unavailableHint ? unavailableHint : undefined}
          onClick={() => {
            if (canRetry) void refreshRemoteDesktopHostStatus(host.id)
            else open()
          }}
        >
          {away ? t('hub.state.offline') : canRetry ? t('common:actions.retry') : actionLabel}
        </Button>
      </div>
    </div>
  )
}

function WebHostRow({
  name,
  online,
  status,
  unknown,
  session,
}: {
  name: string
  online: boolean
  status: RemoteDesktopHostStatus | null
  unknown: boolean
  session: RemoteDesktopSessionSnapshot | null
}) {
  const { t } = useTranslation(['remoteDesktop', 'sidebar', 'common'])
  const sessionAlive = session !== null && isRemoteDesktopSessionAlive(session.phase)
  const isPaused = session?.phase === 'paused'
  const ready = Boolean(
    online && status?.supported && status.installed && status.enabled && status.permissionsReady,
  )
  const canOpen = ready || sessionAlive
  const canRetry = unknown && online && !sessionAlive
  const hint = !online
    ? t('entry.offlineHint')
    : unknown
      ? t('sidebar:work.unknown')
      : !status
        ? t('entry.checking')
        : !status.installed
          ? t('entry.installLocalHint')
          : !status.enabled
            ? t('entry.enableLocalHint')
            : !status.permissionsReady
              ? t('entry.permissionLocalHint')
              : t('entry.readyDesc', { host: name })

  return (
    <div
      className={cn(
        'k-rd-hub__row',
        canOpen && 'k-rd-hub__row--clickable',
        !online && 'k-rd-hub__row--dimmed',
      )}
      onClick={() => {
        if (canOpen) openRemoteDesktop(null, name)
      }}
    >
      <span className="k-rd-hub__tile" aria-hidden>
        <Icon icon={ComputerIcon} size={15} />
      </span>
      <div className="k-rd-hub__row-main">
        <div className="k-rd-hub__row-title">
          <span className="k-rd-hub__row-name">{name}</span>
          {(isPaused || sessionAlive) && (
            <span className="k-rd-hub__pill k-rd-hub__pill--success">
              {isPaused ? t('hub.state.paused') : t('hub.state.live')}
            </span>
          )}
        </div>
        <div className="k-rd-hub__row-desc">{hint}</div>
      </div>
      <div className="k-rd-hub__row-end" onClick={(e) => e.stopPropagation()}>
        <Button
          size="sm"
          variant={isPaused || sessionAlive ? 'primary' : 'secondary'}
          disabled={!canOpen && !canRetry}
          onClick={() => {
            if (canRetry) void refreshRemoteDesktopHostStatus(null)
            else openRemoteDesktop(null, name)
          }}
        >
          {canRetry
            ? t('common:actions.retry')
            : isPaused
              ? t('hub.actions.resume')
              : sessionAlive
                ? t('hub.actions.return')
                : t('hub.actions.connect')}
        </Button>
      </div>
    </div>
  )
}

export default RemoteDesktopHub
