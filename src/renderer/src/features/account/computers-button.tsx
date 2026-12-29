import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useHostModalLayerId } from '@renderer/components/ui/top-layer-context'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  activityOf,
  useHostActivity,
  waitingElsewhereCount,
  type HostActivity,
} from '@renderer/features/sidebar/host-activity'
import { useThisDeviceText } from '@renderer/features/sidebar/this-device'
import {
  deepActiveElement,
  eventTargetsContainer,
  resolvePopoverAnchor,
  resolvePopoverClipBox,
  resolvePopoverLayout,
  resolvePopoverMaxWidth,
} from '@renderer/lib/affect-popover'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { hostPlatform, isMod, multiHost } from '@renderer/lib/platform'
import {
  activateTopLayer,
  activeTopLayerTiers,
  deactivateTopLayer,
  nextTopLayerId,
} from '@renderer/lib/top-layer'
import { barTipOffset } from '@renderer/lib/ui-scale'
import { useNow } from '@renderer/lib/use-now'
import { useBackLayer } from '@renderer/stores/back-layers'
import { switchHost } from '@renderer/stores/host-switch'
import {
  isAway,
  shownHosts,
  useHomeHost,
  useHostsStore,
  useOtherHosts,
  type OtherHost,
} from '@renderer/stores/hosts'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useRemoteStore } from '@renderer/stores/remote'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { openSettings, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { ComputerOsLogo, ComputersIcon } from './computer-glyphs'
import {
  buildDesktopHostMenuPlan,
  resolveDesktopSwitcherState,
  resolveHostConnectionIndicator,
  resolveHostShortcutChoice,
} from './host-switcher-model'
import { closeFootPopovers, hasOtherFootPopoverOpen, useFootPopover } from './menu-close'
import { useThisComputerName } from './use-account'

const HOVER_OPEN_MS = 150
const HOVER_CLOSE_MS = 240
const EXIT_FADE_MS = 90
const PANEL_CLASSIC_GAP = 8
const PANEL_RAIL_GAP = 12

type OpenMode = null | 'hover' | 'pin'

function chooseHost(choice: string | null, hosts: readonly OtherHost[]): void {
  const host = hosts.find((h) => h.id === choice)
  switchHost(choice, host?.connection.state === 'connecting')
}

function isEditableElement(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  if (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable
  ) {
    return true
  }
  return el.closest('.cm-editor, .ProseMirror, .xterm') !== null
}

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

/**
 * Unified computer switcher and remote access button in the Activity bar and Classic account row.
 * With one computer it opens Remote access directly; with several it opens a panel to pick a
 * computer, check activity across computers, and reach Remote access.
 */
export function ComputersButton({
  placement = 'footer',
  tabIndex,
}: {
  placement?: 'footer' | 'activity-bar'
  tabIndex?: number
} = {}) {
  const hosts = useOtherHosts()
  if (!multiHost || hosts.length === 0) {
    return <SingleComputerButton placement={placement} tabIndex={tabIndex} />
  }
  return <MultiComputersButton hosts={hosts} placement={placement} tabIndex={tabIndex} />
}

/** Single-computer button: no panel, direct Remote access click, tooltip and green online dot. */
function SingleComputerButton({
  placement,
  tabIndex,
}: {
  placement: 'footer' | 'activity-bar'
  tabIndex?: number
}) {
  const inBar = placement === 'activity-bar'
  const { t } = useTranslation('sidebar')
  const devices = useRemoteStore((s) => s.status?.devices.length ?? 0)
  const online = useRemoteStore((s) => (s.status?.online.length ?? 0) > 0)
  const label = t('account.remote', { count: devices })

  return (
    <Tooltip>
      <TooltipTrigger
        delay={inBar ? 500 : 350}
        render={
          <button
            type="button"
            data-ab-item={inBar ? 'remoteAccess' : undefined}
            tabIndex={tabIndex}
            aria-label={label}
            aria-haspopup="false"
            onClick={() => openSettings('remote')}
            className={inBar ? 'kettu-ab-btn' : 'ui-as-icon-btn ui-as-user-action'}
          />
        }
      >
        <span className="kettu-computers-ic">
          <ComputersIcon size={inBar ? 20 : 16} strokeWidth={inBar ? 1.65 : 1.9} />
        </span>
        {online && (
          <span
            aria-hidden="true"
            className={inBar ? 'kettu-ab-dot' : 'ui-as-user-action__dot kettu-remote-dot'}
            data-tone={inBar ? 'green' : undefined}
          />
        )}
      </TooltipTrigger>
      <TooltipContent
        side={inBar ? 'right' : 'top'}
        sideOffset={inBar ? barTipOffset : 6}
        className={inBar ? 'kettu-ab-tip' : undefined}
      >
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

function MultiComputersButton({
  hosts,
  placement,
  tabIndex,
}: {
  hosts: OtherHost[]
  placement: 'footer' | 'activity-bar'
  tabIndex?: number
}) {
  const inBar = placement === 'activity-bar'
  const { t } = useTranslation('sidebar')
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const selfName = useThisComputerName()
  const homeHost = useHomeHost()
  const localPlatform = hostPlatform()
  const homeHostAway = homeHost !== null && isAway(homeHost.connection)

  const activity = useHostActivity(true)
  const shownIds = useMemo(
    () => shownHosts(hosts, filter, [], workspaces),
    [hosts, filter, workspaces],
  )
  const hiddenWaiting = waitingElsewhereCount(activity, hosts, shownIds, homeHostAway)

  const state = resolveDesktopSwitcherState({
    hosts,
    filter,
    workspaces,
    selfName,
    localPlatform,
    allHostsLabel: t('hosts.all'),
    onlineHostsLabel: (count) => t('hosts.onlineCount', { count }),
  })
  const isSingleView =
    !state.isAllSelected && !state.isOnlineSelected && state.selectedWorkspace === null
  const singlePlatform = isSingleView ? (state.platform ?? localPlatform) : null
  const singleLogo = singlePlatform ? systemLogoOf(singlePlatform) : null
  const singleAway = isSingleView && (state.selectedRemote ? state.indicator.away : homeHostAway)
  const glyphKey = singleLogo ?? 'all'

  // Animate icon swaps only after initial mount so first paint stays quiet.
  const [glyphState, setGlyphState] = useState({ key: glyphKey, swaps: 0 })
  if (glyphState.key !== glyphKey) {
    setGlyphState({ key: glyphKey, swaps: glyphState.swaps + 1 })
  }
  const swapCount = glyphState.swaps

  const [openMode, setOpenMode] = useState<OpenMode>(null)
  const [closing, setClosing] = useState(false)
  const openModeRef = useRef<OpenMode>(null)
  useEffect(() => {
    openModeRef.current = openMode
  }, [openMode])
  const isOpen = openMode !== null
  const isRendered = isOpen || closing

  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const pointerInsideRef = useRef(false)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const fadeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clearTimers = useCallback(() => {
    clearTimeout(openTimerRef.current)
    clearTimeout(closeTimerRef.current)
    clearTimeout(fadeTimerRef.current)
    openTimerRef.current = undefined
    closeTimerRef.current = undefined
    fadeTimerRef.current = undefined
  }, [])

  const closeImmediate = useCallback(() => {
    clearTimers()
    openModeRef.current = null
    setOpenMode(null)
    setClosing(false)
  }, [clearTimers])

  const closeAnimated = useCallback(
    (restoreFocus: boolean) => {
      clearTimers()
      if (openModeRef.current === null) return
      openModeRef.current = null
      setOpenMode(null)
      if (restoreFocus) buttonRef.current?.focus({ preventScroll: true })
      if (prefersReducedMotion()) {
        setClosing(false)
        return
      }
      setClosing(true)
      fadeTimerRef.current = setTimeout(() => {
        fadeTimerRef.current = undefined
        setClosing(false)
      }, EXIT_FADE_MS)
    },
    [clearTimers],
  )

  const openWith = useCallback(
    (mode: 'hover' | 'pin') => {
      clearTimers()
      if (mode === 'hover') {
        if (hasOtherFootPopoverOpen('computers')) return
        const tiers = activeTopLayerTiers()
        if (tiers.has('popover') || tiers.has('modal') || tiers.has('protected-modal')) return
      } else {
        closeFootPopovers('computers')
      }
      setClosing(false)
      openModeRef.current = mode
      setOpenMode(mode)
    },
    [clearTimers],
  )

  useEffect(() => clearTimers, [clearTimers])
  useFootPopover('computers', isOpen, closeImmediate, openMode === 'pin')
  useOverlayPresence(isOpen, { dismissible: true })
  useBackLayer(isOpen, closeImmediate)

  const isInsideControl = useCallback((target: EventTarget | null): boolean => {
    if (!(target instanceof Node)) return false
    return Boolean(buttonRef.current?.contains(target) || panelRef.current?.contains(target))
  }, [])

  const handlePointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === 'touch' || !supportsFineHover()) return
      pointerInsideRef.current = true
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
      if (fadeTimerRef.current !== undefined) {
        clearTimeout(fadeTimerRef.current)
        fadeTimerRef.current = undefined
        setClosing(false)
        openModeRef.current = 'hover'
        setOpenMode('hover')
        return
      }
      if (openModeRef.current !== null) return
      clearTimeout(openTimerRef.current)
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = undefined
        if (pointerInsideRef.current && openModeRef.current === null) {
          openWith('hover')
        }
      }, HOVER_OPEN_MS)
    },
    [openWith],
  )

  const scheduleHoverClose = useCallback(() => {
    pointerInsideRef.current = false
    clearTimeout(openTimerRef.current)
    openTimerRef.current = undefined
    if (openModeRef.current !== 'hover') return
    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = undefined
      if (!pointerInsideRef.current && openModeRef.current === 'hover') {
        closeAnimated(false)
      }
    }, HOVER_CLOSE_MS)
  }, [closeAnimated])

  const handlePointerLeave = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === 'touch' || !supportsFineHover()) return
      if (isInsideControl(event.relatedTarget)) return
      scheduleHoverClose()
    },
    [isInsideControl, scheduleHoverClose],
  )

  // Leaving the document window entirely also closes an unpinned hover panel.
  useEffect(() => {
    const onDocLeave = () => scheduleHoverClose()
    document.documentElement.addEventListener('mouseleave', onDocLeave)
    return () => document.documentElement.removeEventListener('mouseleave', onDocLeave)
  }, [scheduleHoverClose])

  // Outside click and focus leaving the button/panel via Tab close the panel.
  useEffect(() => {
    if (!isOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (
        (buttonRef.current && eventTargetsContainer(event, buttonRef.current)) ||
        (panelRef.current && eventTargetsContainer(event, panelRef.current))
      ) {
        return
      }
      closeAnimated(false)
    }
    const onFocusIn = (event: FocusEvent) => {
      if (pointerInsideRef.current) return
      if (isInsideControl(event.target)) return
      closeAnimated(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [isOpen, closeAnimated, isInsideControl])

  // Escape, Mod+1..9 host shortcuts, and panel row arrow navigation while open.
  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        const active = deepActiveElement()
        closeAnimated(isInsideControl(active))
        return
      }
      if (isMod(event) && !event.shiftKey && !event.altKey) {
        const choice = resolveHostShortcutChoice(event.code, hosts)
        if (choice !== undefined) {
          event.preventDefault()
          event.stopPropagation()
          closeImmediate()
          chooseHost(choice, hosts)
        }
        return
      }
      if (
        event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return
      }
      const active = deepActiveElement()
      const focusHere = isInsideControl(active)
      // Do not hijack arrow keys while typing in an editor/composer if the panel merely hover-opened.
      if (!focusHere && (openModeRef.current !== 'pin' || isEditableElement(active))) return
      const panel = panelRef.current
      if (!panel) return
      const rows = [...panel.querySelectorAll<HTMLElement>('.kettu-computers-row:not(:disabled)')]
      if (rows.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      const at = rows.indexOf(active as HTMLElement)
      let nextIndex: number
      if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = rows.length - 1
      else if (event.key === 'ArrowDown') nextIndex = at < 0 ? 0 : (at + 1) % rows.length
      else nextIndex = at <= 0 ? rows.length - 1 : at - 1
      rows[nextIndex]?.focus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [isOpen, hosts, closeAnimated, closeImmediate, isInsideControl])

  const handleButtonClick = () => {
    if (openMode === 'pin') closeAnimated(false)
    else openWith('pin')
  }

  const handlePick = useCallback(
    (choice: string | null) => {
      closeImmediate()
      chooseHost(choice, hosts)
    },
    [closeImmediate, hosts],
  )

  const handleOpenRemote = useCallback(() => {
    closeImmediate()
    openSettings('remote')
  }, [closeImmediate])

  const baseLabel = isSingleView
    ? t('computers.labelOne', { name: state.name })
    : t('computers.labelAll', { name: state.name })
  const ariaLabel = hiddenWaiting > 0 ? `${baseLabel}${t('computers.nudge')}` : baseLabel

  return (
    <span className={inBar ? 'kettu-computers-anchor' : 'kettu-computers-anchor--classic'}>
      <button
        ref={buttonRef}
        type="button"
        data-ab-item={inBar ? 'remoteAccess' : undefined}
        tabIndex={tabIndex}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        data-open={isOpen ? '' : undefined}
        onClick={handleButtonClick}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className={inBar ? 'kettu-ab-btn' : 'ui-as-icon-btn ui-as-user-action'}
      >
        <span
          key={swapCount > 0 ? `${glyphKey}-${swapCount}` : glyphKey}
          className="kettu-computers-ic"
          data-in={swapCount > 0 ? '' : undefined}
          data-one={singleLogo ? '' : undefined}
          data-off={singleAway ? '' : undefined}
        >
          {singleLogo && singlePlatform ? (
            <ComputerOsLogo platform={singlePlatform} buttonPlacement={placement} />
          ) : (
            <ComputersIcon size={inBar ? 20 : 16} strokeWidth={inBar ? 1.65 : 1.9} />
          )}
        </span>
        {hiddenWaiting > 0 && (
          <span
            aria-hidden="true"
            className={inBar ? 'kettu-ab-dot' : 'ui-as-user-action__dot'}
            data-tone="fox"
          />
        )}
      </button>
      {isRendered && (
        <ComputersPanel
          panelRef={panelRef}
          placement={placement}
          closing={closing}
          hosts={hosts}
          value={state.value}
          activity={activity}
          hiddenWaiting={hiddenWaiting}
          onPick={handlePick}
          onOpenRemote={handleOpenRemote}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
        />
      )}
    </span>
  )
}

function ComputersPanel({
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
