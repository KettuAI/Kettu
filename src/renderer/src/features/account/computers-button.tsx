import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { useHostActivity, waitingElsewhereCount } from '@renderer/features/sidebar/host-activity'
import { deepActiveElement, eventTargetsContainer } from '@renderer/lib/affect-popover'
import { supportsFineHover } from '@renderer/lib/glide-fill'
import { hostPlatform, isMod, multiHost } from '@renderer/lib/platform'
import { activeTopLayerTiers, subscribeTopLayerChange } from '@renderer/lib/top-layer'
import { barTipOffset } from '@renderer/lib/ui-scale'
import { useBackLayer } from '@renderer/stores/back-layers'
import { switchHost } from '@renderer/stores/host-switch'
import {
  isAway,
  shownHosts,
  useHomeHost,
  useOtherHosts,
  type OtherHost,
} from '@renderer/stores/hosts'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useRemoteStore } from '@renderer/stores/remote'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { openSettings, useViewStore } from '@renderer/stores/view'
import { ComputerOsLogo, ComputersIcon } from './computer-glyphs'
import { resolveDesktopSwitcherState, resolveHostShortcutChoice } from './host-switcher-model'
import { closeFootPopovers, hasOtherFootPopoverOpen, useFootPopover } from './menu-close'
import { useThisComputerName } from './use-account'

const ComputersPanel = lazySoon(() =>
  import('./computers-panel').then((module) => ({ default: module.ComputersPanel })),
)

const HOVER_OPEN_MS = 150
const HOVER_CLOSE_MS = 240
const EXIT_FADE_MS = 90

type OpenMode = null | 'hover' | 'pin'

function chooseHost(choice: string | null, hosts: readonly OtherHost[]): void {
  const host = hosts.find((h) => h.id === choice)
  switchHost(choice, host?.connection.state === 'connecting')
}

/** Whether something lies over the page, which a panel opened by hovering would cover. */
function coveredByLayer(): boolean {
  const tiers = activeTopLayerTiers()
  return tiers.has('popover') || tiers.has('modal') || tiers.has('protected-modal')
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
  const stopWaitingRef = useRef<(() => void) | undefined>(undefined)

  const stopWaiting = useCallback(() => {
    stopWaitingRef.current?.()
    stopWaitingRef.current = undefined
  }, [])

  const clearTimers = useCallback(() => {
    stopWaiting()
    clearTimeout(openTimerRef.current)
    clearTimeout(closeTimerRef.current)
    clearTimeout(fadeTimerRef.current)
    openTimerRef.current = undefined
    closeTimerRef.current = undefined
    fadeTimerRef.current = undefined
  }, [stopWaiting])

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
      if (mode === 'pin') closeFootPopovers('computers')
      setClosing(false)
      openModeRef.current = mode
      setOpenMode(mode)
    },
    [clearTimers],
  )

  const openOnHover = useCallback(() => {
    if (hasOtherFootPopoverOpen('computers', true)) return
    if (!coveredByLayer()) {
      openWith('hover')
      return
    }
    // Such as the card of the row the pointer came from, which is still closing.
    stopWaiting()
    stopWaitingRef.current = subscribeTopLayerChange(() => {
      if (!coveredByLayer()) openWith('hover')
    })
  }, [openWith, stopWaiting])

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
        if (pointerInsideRef.current && openModeRef.current === null) openOnHover()
      }, HOVER_OPEN_MS)
    },
    [openOnHover],
  )

  const scheduleHoverClose = useCallback(() => {
    pointerInsideRef.current = false
    stopWaiting()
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
  }, [closeAnimated, stopWaiting])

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
        <PartBoundary>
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
        </PartBoundary>
      )}
    </span>
  )
}
