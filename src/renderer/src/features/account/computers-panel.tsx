import {
  useCallback,
  useLayoutEffect,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  ArrowRight01Icon,
  DashboardSquare01Icon,
  SmartPhone01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveRemoteAccessSummary } from '@shared/computer-switcher'
import { workspaceFilterOf } from '@shared/host-workspaces'
import { isHostOnline } from '@shared/remote/hosts'
import {
  useProtectedContainer,
  useProtectedHostMode,
} from '@renderer/components/ui/protected-surface-context'
import { Spinner } from '@renderer/components/ui/spinner'
import { useHostModalLayerId } from '@renderer/components/ui/top-layer-context'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import { Glyph } from '@renderer/features/shell/glyph'
import { activityOf, type HostActivity } from '@renderer/features/sidebar/host-activity'
import { useThisDeviceText } from '@renderer/features/sidebar/this-device'
import {
  resolvePopoverAnchor,
  resolvePopoverClipBox,
  resolvePopoverLayout,
  resolvePopoverMaxWidth,
} from '@renderer/lib/affect-popover'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { hostPlatform } from '@renderer/lib/platform'
import { activateTopLayer, deactivateTopLayer, nextTopLayerId } from '@renderer/lib/top-layer'
import { useNow } from '@renderer/lib/use-now'
import { isAway, useHomeHost, useHostsStore, type OtherHost } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSettingsStore } from '@renderer/stores/settings'
import { THIS_COMPUTER } from '@renderer/stores/view'
import { ComputerOsLogo, ComputersIcon } from './computer-glyphs'
import { buildDesktopHostMenuPlan, resolveHostConnectionIndicator } from './host-switcher-model'
import { useThisComputerName } from './use-account'

const PANEL_CLASSIC_GAP = 8
const PANEL_RAIL_GAP = 12

function isTopLayerOpen(el: HTMLElement): boolean {
  if (!el.hasAttribute('popover')) return false
  try {
    return typeof el.matches === 'function' && el.matches(':popover-open')
  } catch {
    return false
  }
}

function viewportRect() {
  return {
    top: 0,
    left: 0,
    right: document.documentElement.clientWidth || window.innerWidth,
    bottom: document.documentElement.clientHeight || window.innerHeight,
  }
}

function layoutComputersPopover(el: HTMLElement, side: 'right' | 'top'): void {
  const anchor = resolvePopoverAnchor(el)
  if (!anchor) return

  const list = el.querySelector<HTMLElement>('.kettu-computers-list')
  const savedScroll = list?.scrollTop ?? 0

  el.style.setProperty('--as-popover-max-h', 'none')
  el.removeAttribute('data-overflow')

  const topLayer = isTopLayerOpen(el)
  const box = topLayer ? viewportRect() : resolvePopoverClipBox(el)
  const anchorRect = anchor.getBoundingClientRect()
  const scaleX = topLayer ? 1 : anchor.offsetWidth > 0 ? anchorRect.width / anchor.offsetWidth : 1
  const scaleY = topLayer
    ? 1
    : anchor.offsetHeight > 0
      ? anchorRect.height / anchor.offsetHeight
      : 1

  if (topLayer) {
    const maxWidth = resolvePopoverMaxWidth(box, scaleX)
    if (maxWidth !== null && maxWidth > 0) {
      el.style.setProperty('--as-popover-max-w', `${maxWidth}px`)
    } else {
      el.style.removeProperty('--as-popover-max-w')
    }
  } else {
    el.style.removeProperty('--as-popover-max-w')
  }

  const elRect = el.getBoundingClientRect()
  const contentWidth = el.offsetWidth || (scaleX > 0 ? elRect.width / scaleX : elRect.width)
  const contentHeight = el.offsetHeight || (scaleY > 0 ? elRect.height / scaleY : elRect.height)

  const layout = resolvePopoverLayout({
    preferredSide: side,
    preferredAlign: 'start',
    anchor: anchorRect,
    clip: box,
    contentWidth,
    contentHeight,
    scaleX,
    scaleY,
    gap: PANEL_CLASSIC_GAP,
    rightGap: PANEL_RAIL_GAP,
  })

  if (el.dataset.side !== layout.side) el.dataset.side = layout.side
  if (el.dataset.align !== layout.align) el.dataset.align = layout.align
  if (layout.maxHeight !== null) {
    el.style.setProperty('--as-popover-max-h', `${layout.maxHeight}px`)
  } else {
    el.style.removeProperty('--as-popover-max-h')
  }
  el.toggleAttribute('data-overflow', layout.overflow)

  if (topLayer) {
    if (layout.side === 'right') {
      el.style.top = 'auto'
      el.style.bottom = `${box.bottom - anchorRect.bottom}px`
      el.style.left = `${anchorRect.right + PANEL_RAIL_GAP}px`
      el.style.right = 'auto'
    } else {
      if (layout.side === 'top') {
        el.style.top = 'auto'
        el.style.bottom = `${box.bottom - anchorRect.top + PANEL_CLASSIC_GAP}px`
      } else {
        el.style.top = `${anchorRect.bottom + PANEL_CLASSIC_GAP}px`
        el.style.bottom = 'auto'
      }
      if (layout.align === 'end') {
        el.style.left = 'auto'
        el.style.right = `${box.right - anchorRect.right}px`
      } else {
        el.style.left = `${anchorRect.left}px`
        el.style.right = 'auto'
      }
    }
  }

  const nextTranslate = layout.dx || layout.dy ? `${layout.dx}px ${layout.dy}px` : ''
  if (el.style.translate !== nextTranslate) {
    el.style.translate = nextTranslate
  }

  if (list && savedScroll > 0) list.scrollTop = savedScroll
}

/** The panel of `ComputersButton`: every computer and workspace, then Remote access. */
export function ComputersPanel({
  panelRef,
  placement,
  closing,
  hosts,
  value,
  activity,
  hiddenWaiting,
  onPick,
  onOpenRemote,
  onPointerEnter,
  onPointerLeave,
}: {
  panelRef: React.RefObject<HTMLDivElement | null>
  placement: 'footer' | 'activity-bar'
  closing: boolean
  hosts: OtherHost[]
  value: string | null
  activity: ReadonlyMap<string, HostActivity>
  hiddenWaiting: number
  onPick: (choice: string | null) => void
  onOpenRemote: () => void
  onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => void
}) {
  const inBar = placement === 'activity-bar'
  const side = inBar ? 'right' : 'top'
  const { t } = useTranslation('sidebar')
  const { t: ts } = useTranslation('settings')
  const selfName = useThisComputerName()
  const thisDevice = useThisDeviceText()
  const homeHost = useHomeHost()
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const remoteStatus = useRemoteStore((s) => s.status)
  const now = useNow()

  const protectedContainer = useProtectedContainer()
  const protectedMode = useProtectedHostMode()
  const ownerModalId = useHostModalLayerId()
  const useTopLayer = protectedContainer === null || protectedMode !== 'overlay'
  const [layerId] = useState(() => nextTopLayerId('computers-pop'))

  // Promote into host Top Layer so the panel escapes sidebar overflow/contain boundaries.
  useLayoutEffect(() => {
    const el = panelRef.current
    if (!useTopLayer || !el) return
    activateTopLayer({ id: layerId, element: el, tier: 'popover', ownerId: ownerModalId })
    return () => deactivateTopLayer(layerId)
  }, [useTopLayer, layerId, ownerModalId, panelRef])

  // Position relative to the activity bar button or Classic account row and keep inside viewport.
  useLayoutEffect(() => {
    const el = panelRef.current
    if (!el) return
    const update = () => layoutComputersPopover(el, side)
    update()

    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        update()
      })
    }
    const anchor = resolvePopoverAnchor(el)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    if (anchor) ro?.observe(anchor)
    ro?.observe(el)
    window.addEventListener('resize', schedule)
    const onScroll = (event: Event) => {
      const target = event.target
      if (target instanceof Node && el.contains(target)) return
      schedule()
    }
    window.addEventListener('scroll', onScroll, true)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      ro?.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [panelRef, side, hosts.length, workspaces.length])

  // Single glide fill across both the computers/workspaces list and the Remote access row.
  // Selected rows paint their own --bg-selected; ownsFill steps aside on them; no `rest` so
  // leaving the panel fades out in place without snapping back to row 1.
  const attachBody = useCallback((el: HTMLDivElement | null) => {
    if (!el || !supportsFineHover()) return
    return attachGlideFill(el, {
      resolve: (target) => {
        const row = target.closest('.kettu-computers-row')
        if (row) return row.matches(':disabled') ? null : row
        return undefined
      },
      ownsFill: (row) => row.getAttribute('aria-checked') === 'true',
      clip: (row) => row.closest('.kettu-computers-list'),
      followFocus: true,
    })
  }, [])

  const memberSep = t('account.workspaceMemberSep')
  const plan = buildDesktopHostMenuPlan({ hosts, value, workspaces, selfName })
  const selfOnline = homeHost ? isHostOnline(homeHost.connection) : true
  const onlineCount = (selfOnline ? 1 : 0) + hosts.filter((h) => isHostOnline(h.connection)).length
  const totalCount = hosts.length + 1
  const remoteSummary = resolveRemoteAccessSummary(remoteStatus)

  const renderActivity = (hostId: string | null): ReactNode => {
    const { waiting, running } = activityOf(activity, hostId)
    if (waiting === 0 && running === 0) return null
    return (
      <>
        {waiting > 0 && (
          <span className="kettu-computers-act" data-tone="wait">
            {t('computers.waiting', { count: waiting })}
          </span>
        )}
        {running > 0 && (
          <span className="kettu-computers-act">
            <TurnDots phase="working" />
            {t('computers.running', { count: running })}
          </span>
        )}
      </>
    )
  }

  const renderHostSub = (host: OtherHost): ReactNode => {
    const indicator = resolveHostConnectionIndicator(host.connection)
    if (indicator.away) return <span className="truncate">{connectionText(ts, host, now)}</span>
    if (indicator.connecting) {
      return (
        <>
          <Spinner className="size-3 shrink-0" />
          <span className="truncate">{ts('hosts.state.connecting')}</span>
        </>
      )
    }
    return (
      <>
        <i className="kettu-computers-dot" aria-hidden="true" />
        <span className="truncate">{routeName(ts, host, relayNodes)}</span>
      </>
    )
  }

  const allEntry = plan.find((entry) => entry.kind === 'all')
  const listItems: ReactNode[] = [
    <PanelRow
      key="all"
      icon={<ComputersIcon size={20} strokeWidth={1.65} />}
      name={t('hosts.all')}
      checked={Boolean(allEntry?.checked)}
      singleLine
      onClick={() => onPick(null)}
    />,
  ]

  let workspaceHeadingShown = false
  for (const entry of plan) {
    if (entry.kind === 'self') {
      const away = homeHost !== null && isAway(homeHost.connection)
      listItems.push(
        <PanelRow
          key="self"
          icon={<ComputerOsLogo platform={hostPlatform()} size={18} />}
          name={selfName}
          sub={homeHost ? renderHostSub(homeHost) : <span className="truncate">{thisDevice}</span>}
          end={away ? null : renderActivity(null)}
          checked={entry.checked}
          away={away}
          onClick={() => onPick(THIS_COMPUTER)}
        />,
      )
    } else if (entry.kind === 'remote') {
      const { host } = entry
      const indicator = resolveHostConnectionIndicator(host.connection)
      listItems.push(
        <PanelRow
          key={host.id}
          icon={<ComputerOsLogo platform={host.platform} size={18} />}
          name={host.name}
          sub={renderHostSub(host)}
          end={indicator.away ? null : renderActivity(host.id)}
          checked={entry.checked}
          away={indicator.away}
          onClick={() => onPick(host.id)}
        />,
      )
    } else if (entry.kind === 'workspace') {
      if (!workspaceHeadingShown) {
        workspaceHeadingShown = true
        listItems.push(
          <div key="ws-label" className="kettu-computers-label" role="presentation">
            {t('account.workspaces')}
          </div>,
        )
      }
      const membersText =
        entry.memberNames.length > 0
          ? entry.memberNames.join(memberSep)
          : t('account.workspaceEmptyMembers')
      const tooltip =
        entry.memberNames.length > 0
          ? t('account.workspaceTooltip', {
              label: entry.workspace.name,
              names: membersText,
            })
          : entry.workspace.name
      listItems.push(
        <PanelRow
          key={`ws-${entry.workspace.id}`}
          icon={<Glyph icon={DashboardSquare01Icon} size={18} strokeWidth={1.75} />}
          name={entry.workspace.name}
          sub={<span className="truncate">{membersText}</span>}
          title={tooltip}
          checked={entry.checked}
          disabled={entry.disabled}
          onClick={() => onPick(workspaceFilterOf(entry.workspace.id))}
        />,
      )
    }
  }

  let remoteEnd: ReactNode = null
  if (remoteSummary.kind === 'device-online') {
    remoteEnd = (
      <span className="kettu-computers-act">
        <i className="kettu-computers-dot" aria-hidden="true" />
        <span className="truncate">
          {t('computers.remoteDeviceOnline', { name: remoteSummary.name })}
        </span>
      </span>
    )
  } else if (remoteSummary.kind === 'count-online') {
    remoteEnd = (
      <span className="kettu-computers-act">
        <i className="kettu-computers-dot" aria-hidden="true" />
        {t('computers.remoteOnline', { count: remoteSummary.count })}
      </span>
    )
  } else if (remoteSummary.kind === 'off') {
    remoteEnd = <span className="kettu-computers-act">{t('computers.remoteOff')}</span>
  } else if (remoteSummary.kind === 'starting') {
    remoteEnd = <span className="kettu-computers-act">{t('computers.remoteStarting')}</span>
  } else if (remoteSummary.kind === 'failed') {
    remoteEnd = <span className="kettu-computers-act">{t('computers.remoteFailed')}</span>
  } else if (remoteSummary.kind === 'on') {
    remoteEnd = <span className="kettu-computers-act">{t('computers.remoteOn')}</span>
  }

  return (
    <div
      ref={panelRef}
      popover={useTopLayer ? 'manual' : undefined}
      data-kettu-top-layer={useTopLayer ? 'popover' : undefined}
      data-overlay-layer=""
      data-side={side}
      data-align="start"
      data-out={closing ? '' : undefined}
      role="dialog"
      aria-label={t('computers.title')}
      className="kettu-computers-pop"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <div className="kettu-computers-head">
        <b>{t('computers.title')}</b>
        <small>{t('computers.totalCount', { count: totalCount })}</small>
        {hiddenWaiting > 0 ? (
          <span data-wait="">{t('computers.waitingElsewhere', { count: hiddenWaiting })}</span>
        ) : (
          <span>{t('computers.online', { count: onlineCount })}</span>
        )}
      </div>
      <div ref={attachBody} className="kettu-computers-body">
        <div className="kettu-computers-list" role="menu" aria-label={t('computers.menuLabel')}>
          {listItems}
        </div>
        <div className="kettu-computers-foot">
          <button
            type="button"
            className="kettu-computers-row kettu-computers-row--line"
            data-remote=""
            onClick={onOpenRemote}
          >
            <span className="kettu-computers-row__ic" aria-hidden="true">
              <Glyph icon={SmartPhone01Icon} size={18} strokeWidth={1.75} />
            </span>
            <span className="kettu-computers-row__t">
              <span className="kettu-computers-row__n">{t('computers.remoteAccess')}</span>
            </span>
            {remoteEnd && <span className="kettu-computers-row__e">{remoteEnd}</span>}
            <span className="kettu-computers-row__go" aria-hidden="true">
              <Glyph icon={ArrowRight01Icon} size={13} />
            </span>
          </button>
        </div>
      </div>
    </div>
  )
}

function PanelRow({
  icon,
  name,
  sub,
  end,
  title,
  checked,
  away = false,
  disabled = false,
  singleLine = false,
  onClick,
}: {
  icon: ReactNode
  name: string
  sub?: ReactNode
  end?: ReactNode
  title?: string
  checked: boolean
  away?: boolean
  disabled?: boolean
  singleLine?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      disabled={disabled}
      title={title}
      data-off={away ? '' : undefined}
      className={
        singleLine ? 'kettu-computers-row kettu-computers-row--line' : 'kettu-computers-row'
      }
      onClick={onClick}
    >
      <span className="kettu-computers-row__ic" aria-hidden="true">
        {icon}
      </span>
      <span className="kettu-computers-row__t">
        <span className="kettu-computers-row__n">{name}</span>
        {sub && <span className="kettu-computers-row__s">{sub}</span>}
      </span>
      {end && <span className="kettu-computers-row__e">{end}</span>}
    </button>
  )
}
