import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import {
  isFocusWithinArtifactViewer,
  resolvePoppedLeftCardArrowTargetIndex,
  shouldFocusLeftCardOnOpen,
  shouldRestoreLeftCardOpenerFocus,
  shouldRoutePoppedLeftCardArrowKey,
  type LeftCardCloseReason,
} from '@shared/artifact-left-card-focus'
import {
  MAX_TOC_WIDTH,
  MIN_TOC_WIDTH,
  DEFAULT_TOC_WIDTH,
  clampTocWidth,
  dragTocWidth,
  stepTocWidth,
} from '@shared/markdown-toc'
import { Icon } from '@renderer/components/affect/app-shell'
import { useHostNoticeRoom } from '@renderer/features/shell/host-notice'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { cardIn, cardOut } from '@renderer/lib/motion'
import { cn } from '@renderer/lib/utils'
import { useBackLayer } from '@renderer/stores/back-layers'
import { isEditable } from './keys'
import {
  EDGE,
  LABELLED_PX,
  LEFT_W,
  NO_SHELL,
  RIGHT_W,
  ShellContext,
  TIGHT_PX,
  tierOf,
  useShell,
  type Insets,
  type ShellValue,
  type Slot,
} from './viewer-shell-context'
import './viewer-shell.css'

const POPPED_ESCAPE_STOP_SELECTOR =
  '[role="menu"], [role="dialog"], [role="alertdialog"], .ui-as-popover'
const POPPED_ARROW_EXCLUDED_SELECTOR =
  '[role="tree"], [role="listbox"], [role="radiogroup"], [role="tablist"], [role="menu"], [role="dialog"], [role="alertdialog"], .ui-as-popover'

function isVisibleTreeItem(el: HTMLElement): boolean {
  return (
    !el.closest('.ui-tvc__fold:not([data-open])') && el.getAttribute('aria-disabled') !== 'true'
  )
}

function navigableLeftCardItems(body: HTMLElement): HTMLElement[] {
  const treeItems = Array.from(body.querySelectorAll<HTMLElement>('[role="treeitem"]')).filter(
    isVisibleTreeItem,
  )
  if (treeItems.length > 0) return treeItems
  return Array.from(body.querySelectorAll<HTMLElement>('[role="option"]:not([disabled])')).filter(
    (el) => el.getAttribute('aria-disabled') !== 'true',
  )
}

function activeLeftCardItemIndex(items: readonly HTMLElement[]): number {
  if (items.length === 0) return -1
  if (items[0]?.getAttribute('role') === 'treeitem') {
    const byTab = items.findIndex((el) => el.tabIndex === 0)
    if (byTab >= 0) return byTab
  }
  return items.findIndex((el) => el.getAttribute('aria-selected') === 'true')
}

function findInitialLeftCardFocusTarget(
  body: HTMLElement,
  fallbackCard: HTMLElement | null,
): HTMLElement | null {
  const items = navigableLeftCardItems(body)
  if (items.length > 0) {
    const index = activeLeftCardItemIndex(items)
    return items[index >= 0 ? index : 0] ?? null
  }
  const fallbackControl = body.querySelector<HTMLElement>(
    'input:not([disabled]), button:not([disabled])',
  )
  return fallbackControl ?? fallbackCard
}

/**
 * What a kind puts into one of the shell's places. The left card and the kind's right card show
 * it only while they are open; the dock and the pill hide while nothing is in them.
 */
export function ViewerSlot({ slot, children }: { slot: Slot; children: ReactNode }) {
  const target = useShell().targets[slot]
  return target ? createPortal(children, target) : null
}

/** The right card's content, one at a time: shown by key, faded across when it changes. */
export interface RightContent {
  key: string
  /** Its body; null for a card the kind fills through its `right` slot. */
  body: ReactNode | null
  onClose: () => void
}

/** The navigator a kind has in the left card. */
export interface LeftCard {
  title: ReactNode
  /** Open when the user has not chosen, at the wide and middle tiers. */
  byDefault: boolean
  open: boolean | null
  onOpenChange: (open: boolean) => void
  /** Its width, when not the shell's usual one. */
  width?: number
  /** Enables smooth docked resizing (180-380px) persisted through the caller. */
  resizable?: {
    width: number
    onCommit: (width: number) => void
    onReset: () => void
  }
  /**
   * In the side panel or where the viewer is narrow, it pops under the content's top left over
   * the content instead of standing along the left edge.
   */
  pop?: boolean
}

/**
 * One artifact viewer's frame, the same in the main area and in a session's side panel: the bar
 * on top, the content on the shell's ground, and around it the left card, the right card, the dock
 * at the foot and the pill at the top. The cards float over a canvas, which keeps its fit clear of
 * them, and stand beside any other content, which is never covered.
 */
export function ArtifactShell({
  where,
  bar,
  layout,
  ground,
  left,
  right,
  expanded = false,
  corner,
  start,
  children,
}: {
  where: 'main' | 'panel'
  bar: ReactNode
  /** `float`: the cards lie over the content; `beside`: the content gives them room. */
  layout: 'float' | 'beside'
  ground: 'dots' | 'plain'
  left: LeftCard | null
  right: RightContent | null
  expanded?: boolean
  /** The content's top right: the mode, and in the side panel More. */
  corner?: ReactNode
  /** The content's top left, where a kind's navigation folds. */
  start?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const reduce = useReducedMotionConfig()
  const root = useRef<HTMLDivElement>(null)
  const leftResizerRef = useRef<HTMLDivElement>(null)
  const leftDragCleanupRef = useRef<(() => void) | null>(null)
  const leftFocusPendingRef = useRef(false)
  const leftOpenerRef = useRef<HTMLElement | null>(null)
  const wasLeftPoppedRef = useRef(false)
  const [width, setWidth] = useState(0)
  const [bottomH, setBottomH] = useState(0)
  const [targets, setTargets] = useState<Record<Slot, HTMLElement | null>>(NO_SHELL.targets)
  const [cards, setCards] = useState<{ left: HTMLElement | null; right: HTMLElement | null }>(
    NO_SHELL.cards,
  )
  const tier = tierOf(width || (where === 'panel' ? 560 : 1280))
  const narrow = tier === 'narrow'
  // In the main area the bar is the window's title row, which the window's notice goes under.
  const noticeRoom = useHostNoticeRoom(where === 'main')

  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const syncWidth = () => {
      const measured = Math.round(el.getBoundingClientRect().width)
      if (measured > 0) setWidth(measured)
    }
    syncWidth()
    const resizeDefer = createShellResizeDeferrer(el, syncWidth)
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) setWidth(Math.round(entry.contentRect.width))
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])

  // Below wide the cards take turns: the right one folds the left, which comes back after it.
  const leftWanted = left ? (left.open ?? (narrow ? false : left.byDefault)) : false
  const leftShown = leftWanted && (tier === 'wide' || !right)
  const rightShown = right !== null
  const leftPops = (left?.pop ?? false) && (narrow || (where === 'panel' && tier !== 'wide'))
  // The dock and close helpers read these when invoked so callbacks keep stable identities.
  const latestRef = useRef({ left, right, tier })
  useLayoutEffect(() => {
    latestRef.current = { left, right, tier }
  })
  const closePoppedLeftCard = useCallback((reason: LeftCardCloseReason) => {
    const opener = leftOpenerRef.current
    leftFocusPendingRef.current = false
    leftOpenerRef.current = null
    latestRef.current.left?.onOpenChange(false)
    if (
      opener &&
      shouldRestoreLeftCardOpenerFocus({
        reason,
        openerConnected: opener.isConnected,
        openerWithinViewer: Boolean(root.current?.contains(opener)),
        openerDisabled:
          (opener instanceof HTMLButtonElement && opener.disabled) ||
          opener.getAttribute('aria-disabled') === 'true',
      })
    ) {
      opener.focus({ preventScroll: true })
    }
  }, [])
  useBackLayer((narrow || leftPops) && leftShown && Boolean(left), () =>
    closePoppedLeftCard('outside'),
  )
  useBackLayer(narrow && Boolean(right), () => right?.onClose())

  // Move focus into the left card when the user opens it or when it pops over the content.
  useEffect(() => {
    const poppedOpen = leftShown && leftPops
    const justPoppedOpen = poppedOpen && !wasLeftPoppedRef.current
    wasLeftPoppedRef.current = poppedOpen

    if (!leftShown) {
      leftFocusPendingRef.current = false
      leftOpenerRef.current = null
      return
    }

    const active = document.activeElement
    const insideCard = Boolean(active && cards.left?.contains(active))
    const withinViewer = isFocusWithinArtifactViewer({
      where,
      hasActive: Boolean(active),
      activeIsBody: active === document.body,
      activeInsideViewer: Boolean(active && root.current?.contains(active)),
    })

    if (justPoppedOpen && withinViewer && !insideCard) {
      leftFocusPendingRef.current = true
    }

    const body = targets.left
    if (!body) return

    if (
      !shouldFocusLeftCardOnOpen({
        requestedByUser: leftFocusPendingRef.current,
        justPoppedOpen,
        activeInsideCard: insideCard,
        activeWithinViewer: withinViewer,
      })
    ) {
      return
    }

    const focusTarget = findInitialLeftCardFocusTarget(body, leftPops ? cards.left : null)
    if (!focusTarget) return
    focusTarget.focus({ preventScroll: true })
    if (focusTarget.matches('[role="treeitem"], [role="option"]')) {
      focusTarget.scrollIntoView({ block: 'nearest' })
    }
    leftFocusPendingRef.current = false
  }, [leftShown, leftPops, targets.left, cards.left, where])

  // Popped over the content, the left card closes on Esc (ahead of viewer-level Escape handlers)
  // or a click inside a live frame, and routes fallback ArrowUp/ArrowDown navigation into its list.
  useEffect(() => {
    if (!leftShown || !leftPops || !left) return
    const onEscapeCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isEditable(event.target)) return
      const active = document.activeElement
      const targetEl = event.target instanceof Element ? event.target : null
      const withinViewer = isFocusWithinArtifactViewer({
        where,
        hasActive: Boolean(active),
        activeIsBody: active === document.body,
        activeInsideViewer: Boolean(active && root.current?.contains(active)),
      })
      if (!withinViewer || targetEl?.closest(POPPED_ESCAPE_STOP_SELECTOR)) return
      event.preventDefault()
      event.stopPropagation()
      closePoppedLeftCard('escape')
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isEditable(event.target)) return
      const active = document.activeElement
      const targetEl = event.target instanceof Element ? event.target : null
      const withinViewer = isFocusWithinArtifactViewer({
        where,
        hasActive: Boolean(active),
        activeIsBody: active === document.body,
        activeInsideViewer: Boolean(active && root.current?.contains(active)),
      })
      if (
        !shouldRoutePoppedLeftCardArrowKey({
          key: event.key,
          defaultPrevented: event.defaultPrevented,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          editable: isEditable(event.target),
          insideExcludedControl: Boolean(targetEl?.closest(POPPED_ARROW_EXCLUDED_SELECTOR)),
          activeWithinViewer: withinViewer,
        })
      ) {
        return
      }
      const body = targets.left
      if (!body) return
      const items = navigableLeftCardItems(body)
      if (items.length === 0) return
      const nextIndex = resolvePoppedLeftCardArrowTargetIndex({
        count: items.length,
        activeIndex: activeLeftCardItemIndex(items),
        key: event.key as 'ArrowDown' | 'ArrowUp',
      })
      const nextItem = nextIndex >= 0 ? items[nextIndex] : null
      if (!nextItem) return
      event.preventDefault()
      nextItem.focus()
    }
    const onBlur = () => {
      const active = document.activeElement
      if (
        active instanceof HTMLIFrameElement &&
        root.current?.querySelector('.avs-content')?.contains(active)
      ) {
        closePoppedLeftCard('blur')
      }
    }
    window.addEventListener('keydown', onEscapeCapture, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onEscapeCapture, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onBlur)
    }
  }, [leftShown, leftPops, left, where, targets.left, closePoppedLeftCard])

  const leftResizable = Boolean(leftShown && !leftPops && !narrow && left?.resizable)
  const leftWidth =
    leftResizable && left?.resizable ? clampTocWidth(left.resizable.width) : (left?.width ?? LEFT_W)
  const leftRoom = leftShown && !leftPops ? leftWidth + EDGE : 0
  const rightRoom = rightShown && !narrow ? RIGHT_W + EDGE : 0
  // Beside content gives the cards room; over a canvas they only move the fit and the chrome.
  const contentRoom: Insets =
    layout === 'beside' && !narrow ? { left: leftRoom, right: rightRoom } : { left: 0, right: 0 }
  // Narrow, the left card lies over the content, which keeps its fit.
  const insetLeft = layout === 'float' && !narrow ? leftRoom : contentRoom.left
  const insetRight = layout === 'float' ? rightRoom : contentRoom.right
  const chromeLeft = layout === 'float' || narrow ? leftRoom : 0
  const chromeRight = layout === 'float' ? rightRoom : 0
  const bottomRoom = rightShown && narrow ? bottomH + 2 * 8 : 0

  const setTarget = (slot: Slot, el: HTMLElement | null) =>
    setTargets((was) => (was[slot] === el ? was : { ...was, [slot]: el }))
  const setCard = (side: 'left' | 'right', el: HTMLElement | null) =>
    setCards((was) => (was[side] === el ? was : { ...was, [side]: el }))
  const leftCardEl = useCallback((el: HTMLDivElement | null) => setCard('left', el), [])
  const rightCardEl = useCallback((el: HTMLDivElement | null) => setCard('right', el), [])
  const leftTarget = useCallback((el: HTMLElement | null) => setTarget('left', el), [])
  const leftHeadTarget = useCallback((el: HTMLElement | null) => setTarget('leftHead', el), [])
  const rightTarget = useCallback((el: HTMLElement | null) => setTarget('right', el), [])
  const dockTarget = useCallback((el: HTMLElement | null) => setTarget('dock', el), [])
  const pillTarget = useCallback((el: HTMLElement | null) => setTarget('pill', el), [])
  const cornerTarget = useCallback((el: HTMLElement | null) => setTarget('corner', el), [])
  const hasLeft = left !== null
  const setLeft = useCallback((shown: boolean) => {
    const now = latestRef.current
    if (shown) {
      leftFocusPendingRef.current = true
      const active = document.activeElement
      leftOpenerRef.current =
        active instanceof HTMLElement && root.current?.contains(active) ? active : null
    } else {
      leftFocusPendingRef.current = false
      leftOpenerRef.current = null
    }
    // Below wide, opening the left card puts the right one away.
    if (shown && now.tier !== 'wide') now.right?.onClose()
    now.left?.onOpenChange(shown)
  }, [])
  const tight = width > 0 && width < TIGHT_PX
  const labelled = (width || 1280) >= LABELLED_PX
  const activeLeftCard = leftShown ? cards.left : null
  const activeRightCard = rightShown && !narrow ? cards.right : null
  const value = useMemo<ShellValue>(
    () => ({
      where,
      tier,
      tight,
      labelled,
      insets: { left: insetLeft, right: insetRight },
      chrome: { left: chromeLeft, right: chromeRight },
      cards: { left: activeLeftCard, right: activeRightCard },
      targets,
      leftCard: hasLeft ? { shown: leftShown, popped: leftPops, setShown: setLeft } : null,
    }),
    [
      where,
      tier,
      tight,
      labelled,
      insetLeft,
      insetRight,
      chromeLeft,
      chromeRight,
      activeLeftCard,
      activeRightCard,
      targets,
      leftShown,
      leftPops,
      hasLeft,
      setLeft,
    ],
  )

  const bottomCard = useRef<ResizeObserver | null>(null)
  const measureBottom = useCallback((el: HTMLDivElement | null) => {
    bottomCard.current?.disconnect()
    bottomCard.current = null
    if (!el) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBottomH(Math.round(entry.borderBoxSize[0]?.blockSize ?? 0))
    })
    observer.observe(el)
    bottomCard.current = observer
  }, [])

  const slide = (side: 'left' | 'right' | 'bottom' | 'top') => {
    if (reduce)
      return { initial: false as const, exit: { opacity: 0, transition: { duration: 0 } } }
    const from =
      side === 'left'
        ? { x: -12 }
        : side === 'right'
          ? { x: 12 }
          : side === 'top'
            ? { y: -8 }
            : { y: 12 }
    return {
      initial: { opacity: 0, filter: 'blur(6px)', ...from },
      animate: { opacity: 1, filter: 'blur(0px)', x: 0, y: 0, transition: cardIn },
      exit: { opacity: 0, filter: 'blur(6px)', ...from, transition: cardOut },
    }
  }

  useEffect(() => {
    if (!leftResizable) leftDragCleanupRef.current?.()
  }, [leftResizable])

  useEffect(() => () => leftDragCleanupRef.current?.(), [])

  const applyLiveLeftWidth = useCallback(
    (nextWidth: number) => {
      const rootEl = root.current
      if (!rootEl) return
      rootEl.style.setProperty('--avs-left-w', `${nextWidth}px`)
      const room = `${nextWidth + EDGE}px`
      if (layout === 'beside') {
        rootEl.style.setProperty('--avs-content-l', room)
      } else {
        rootEl.style.setProperty('--avs-chrome-l', room)
      }
    },
    [layout],
  )

  const onLeftResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !left?.resizable) return
    leftDragCleanupRef.current?.()
    const rootEl = root.current
    const handle = leftResizerRef.current
    if (!rootEl || !handle) return

    event.preventDefault()
    const pointerId = event.pointerId
    try {
      handle.setPointerCapture?.(pointerId)
    } catch {
      // Fall back to window listeners if pointer capture is unavailable for this pointer.
    }

    const rootRect = rootEl.getBoundingClientRect()
    const scale =
      rootEl.offsetWidth > 0 && rootRect.width > 0 ? rootRect.width / rootEl.offsetWidth : 1
    const cardRect = cards.left?.getBoundingClientRect()
    const startWidth =
      cardRect && cardRect.width > 0
        ? clampTocWidth(cardRect.width / (scale || 1))
        : clampTocWidth(left.resizable.width)
    const startX = event.clientX
    let latest = startWidth
    let moved = false
    let finished = false

    rootEl.dataset.leftResizing = ''
    handle.dataset.separator = 'active'
    handle.setAttribute('aria-valuenow', String(startWidth))

    const finish = (commit: boolean) => {
      if (finished) return
      finished = true
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      window.removeEventListener('blur', onUp)
      window.removeEventListener('keydown', onEscape, true)
      leftDragCleanupRef.current = null
      try {
        if (handle.hasPointerCapture?.(pointerId)) {
          handle.releasePointerCapture?.(pointerId)
        }
      } catch {
        // Ignore if capture was already released.
      }
      delete rootEl.dataset.leftResizing
      delete handle.dataset.separator
      const applied = commit && moved ? clampTocWidth(latest) : startWidth
      applyLiveLeftWidth(applied)
      handle.setAttribute('aria-valuenow', String(applied))
      if (commit && moved) {
        latestRef.current.left?.resizable?.onCommit(applied)
      }
    }

    // Direct CSS variable mutation avoids rAF latency and full-tree React re-renders during drag.
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      if (moveEvent.isTrusted && moveEvent.buttons === 0) {
        finish(true)
        return
      }
      const next = dragTocWidth(startWidth, (moveEvent.clientX - startX) / (scale || 1))
      if (next === latest) return
      moved = true
      latest = next
      applyLiveLeftWidth(next)
      handle.setAttribute('aria-valuenow', String(next))
    }

    const onUp = (upEvent: Event) => {
      if (upEvent instanceof PointerEvent && upEvent.pointerId !== pointerId) return
      finish(true)
    }
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return
      finish(false)
    }
    const onEscape = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return
      keyEvent.preventDefault()
      finish(false)
    }

    leftDragCleanupRef.current = () => finish(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    handle.addEventListener('lostpointercapture', onUp)
    window.addEventListener('blur', onUp)
    window.addEventListener('keydown', onEscape, true)
  }

  const onLeftResizeDoubleClick = () => {
    leftDragCleanupRef.current?.()
    applyLiveLeftWidth(DEFAULT_TOC_WIDTH)
    leftResizerRef.current?.setAttribute('aria-valuenow', String(DEFAULT_TOC_WIDTH))
    left?.resizable?.onReset()
  }

  const onLeftResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!left?.resizable) return
    const next = stepTocWidth(left.resizable.width, event.key, event.shiftKey)
    if (next === undefined) return
    event.preventDefault()
    applyLiveLeftWidth(next)
    leftResizerRef.current?.setAttribute('aria-valuenow', String(next))
    left.resizable.onCommit(next)
  }

  const style = {
    '--avs-left-w': `${leftWidth}px`,
    '--avs-content-l': `${contentRoom.left}px`,
    '--avs-content-r': `${contentRoom.right}px`,
    '--avs-content-b': `${bottomRoom}px`,
    '--avs-chrome-l': `${chromeLeft}px`,
    '--avs-chrome-r': `${chromeRight}px`,
    '--avs-notice': `${noticeRoom}px`,
  } as CSSProperties

  return (
    <ShellContext.Provider value={value}>
      <div
        ref={root}
        className="avs"
        data-where={where}
        data-tier={tier}
        data-tight={tight || undefined}
        data-expanded={expanded || undefined}
        style={style}
      >
        {bar}
        <div className="avs-body">
          <div
            className="avs-content"
            data-ground={ground}
            onPointerDownCapture={(event) => {
              // Portaled cards live under this React subtree; ignore presses inside those portals.
              if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) {
                return
              }
              // When the left card lies over the content, a press on the content folds it.
              if ((narrow || leftPops) && leftShown) closePoppedLeftCard('outside')
            }}
          >
            {children}
            <div ref={pillTarget} className="avs-pill" />
            {start && !(leftShown && !leftPops) && (
              <div className="avs-float avs-float--start">{start}</div>
            )}
            <div className="avs-float avs-float--end">
              <div ref={cornerTarget} className="avs-float__slot" />
              {corner}
            </div>
            <div
              ref={dockTarget}
              role="toolbar"
              aria-label={t('tools.label')}
              className="avs-dock"
            />
          </div>
          <AnimatePresence initial={false}>
            {leftShown && left && (
              <motion.div
                key="left"
                ref={leftCardEl}
                className="avs-card"
                data-side="left"
                data-pop={leftPops || undefined}
                tabIndex={leftPops ? -1 : undefined}
                {...slide(leftPops ? 'top' : 'left')}
              >
                <div className="avs-card__head">
                  <div className="avs-card__title">{left.title}</div>
                  <div ref={leftHeadTarget} className="avs-card__acts" />
                  {!leftPops && (
                    <CardClose
                      label={t('common:actions.close')}
                      onClick={() => left.onOpenChange(false)}
                    />
                  )}
                </div>
                <div ref={leftTarget} className="avs-card__body" />
              </motion.div>
            )}
          </AnimatePresence>
          {leftResizable && (
            <div
              ref={leftResizerRef}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={t('common:toc.resize')}
              aria-valuemin={MIN_TOC_WIDTH}
              aria-valuemax={MAX_TOC_WIDTH}
              aria-valuenow={leftWidth}
              title={t('common:toc.resizeHint')}
              className="avs-left-resizer app-region-no-drag"
              onPointerDown={onLeftResizePointerDown}
              onDoubleClick={onLeftResizeDoubleClick}
              onKeyDown={onLeftResizeKeyDown}
            />
          )}
          <AnimatePresence initial={false}>
            {right && (
              <motion.div
                key={narrow ? 'bottom' : 'right'}
                ref={narrow ? measureBottom : rightCardEl}
                className="avs-card"
                data-side={narrow ? 'bottom' : 'right'}
                {...slide(narrow ? 'bottom' : 'right')}
              >
                <CardClose label={t('common:actions.close')} onClick={right.onClose} floating />
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={right.key}
                    className="avs-card__swap"
                    initial={reduce ? false : { opacity: 0 }}
                    animate={{ opacity: 1, transition: { duration: reduce ? 0 : 0.14 } }}
                    exit={{ opacity: 0, transition: { duration: reduce ? 0 : 0.1 } }}
                  >
                    {right.body ?? <div ref={rightTarget} className="avs-card__slot" />}
                  </motion.div>
                </AnimatePresence>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </ShellContext.Provider>
  )
}

function CardClose({
  label,
  onClick,
  floating = false,
}: {
  label: string
  onClick: () => void
  floating?: boolean
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn('avs-card__close', floating && 'avs-card__close--float')}
    >
      <Icon icon={Cancel01Icon} size={14} />
    </button>
  )
}

/** A button of the dock: an icon, with its words in a tooltip, or a label beside it. */
export function DockButton({
  label,
  icon,
  pressed,
  disabled,
  children,
  onClick,
}: {
  label: string
  icon?: Parameters<typeof Icon>[0]['icon']
  pressed?: boolean
  disabled?: boolean
  /** Words shown beside the icon, where there is room. */
  children?: ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={children ? undefined : label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className="avs-dock__btn"
      data-text={children ? '' : undefined}
    >
      {icon && <Icon icon={icon} size={15} />}
      {children}
    </button>
  )
}

/** A hairline between the dock's groups. */
export function DockRule() {
  return <span aria-hidden className="avs-dock__rule" />
}
