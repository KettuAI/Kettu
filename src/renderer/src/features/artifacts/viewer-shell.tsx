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
  clampTocWidth,
  dragTocWidth,
  stepTocWidth,
} from '@shared/markdown-toc'
import { Icon } from '@renderer/components/affect/app-shell'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { viewerCard } from '@renderer/lib/motion'
import { cn } from '@renderer/lib/utils'
import { useBackLayer } from '@renderer/stores/back-layers'
import { isEditable } from './keys'
import {
  EDGE,
  LEFT_W,
  NO_SHELL,
  RIGHT_W,
  ShellContext,
  STACK_PX,
  TIGHT_PX,
  tierOf,
  useShell,
  type BarSave,
  type FoldedZoom,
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
 * What a kind puts into one of the shell's places. The contents card and the kind's right card
 * show it only while they are open; the tools, the zoom and the notice hide while nothing is in
 * them.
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
  /** Open at the wide tier while the user has not chosen; narrower it would lie over the content. */
  byDefault: boolean
  open: boolean | null
  /** Null where the user is back at what it does by itself, so another width keeps its own way. */
  onOpenChange: (open: boolean | null) => void
  /** Enables smooth docked resizing (180-380px) persisted through the caller. */
  resizable?: {
    width: number
    onCommit: (width: number) => void
    onReset: () => void
  }
}

/**
 * One artifact viewer's frame, the same for every kind, in the main area and in a session's side
 * panel: the bar on top, the content on the shell's ground, and around it the contents card on the
 * left, one card on the right, the tools at the foot's middle, the zoom at its right and a notice
 * at the top. The cards float: opening one moves neither these nor the other card, and only the
 * right one, beside the content, makes it give room. At the bottom of a narrow view it does not.
 */
export function ArtifactShell({
  where,
  bar,
  version = null,
  frameYields,
  ground,
  left,
  right,
  expanded = false,
  children,
}: {
  where: 'main' | 'panel'
  bar: ReactNode
  /** Current shown version number, used to filter no-op saves from the top-bar save slot. */
  version?: number | null
  /**
   * The content's frame ends where the right card begins. The other kinds are told how much the card
   * covers and make room themselves.
   */
  frameYields: boolean
  ground: 'dots' | 'stage' | 'paper' | 'plain'
  left: LeftCard | null
  right: RightContent | null
  expanded?: boolean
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
  const [foldedZoom, setFoldedZoom] = useState<FoldedZoom | null>(null)
  const [barSave, setBarSave] = useState<BarSave | null>(null)
  const full = where === 'main' || expanded
  const [targets, setTargets] = useState<Record<Slot, HTMLElement | null>>(NO_SHELL.targets)
  const [cards, setCards] = useState<{ left: HTMLElement | null; right: HTMLElement | null }>(
    NO_SHELL.cards,
  )
  const [bodyEl, setBodyEl] = useState<HTMLElement | null>(null)
  const tier = tierOf(width || (where === 'panel' ? 560 : 1280))
  const narrow = tier === 'narrow'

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
  const leftWanted = left ? (left.open ?? (tier === 'wide' && left.byDefault)) : false
  const leftShown = leftWanted && (tier === 'wide' || !right)
  const rightShown = right !== null
  const leftPops = tier !== 'wide'
  // The dock and close helpers read these when invoked so callbacks keep stable identities.
  const latestRef = useRef({ left, right, tier })
  useLayoutEffect(() => {
    latestRef.current = { left, right, tier }
  })
  const chooseLeft = useCallback((shown: boolean) => {
    const { left: now, tier: at } = latestRef.current
    now?.onOpenChange(shown === (at === 'wide' && now.byDefault) ? null : shown)
  }, [])
  const closePoppedLeftCard = useCallback(
    (reason: LeftCardCloseReason) => {
      const opener = leftOpenerRef.current
      leftFocusPendingRef.current = false
      leftOpenerRef.current = null
      chooseLeft(false)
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
    },
    [chooseLeft],
  )
  useBackLayer(leftPops && leftShown && Boolean(left), () => closePoppedLeftCard('outside'))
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
  const leftWidth = leftResizable && left?.resizable ? clampTocWidth(left.resizable.width) : LEFT_W
  const leftRoom = leftShown && !leftPops ? leftWidth + EDGE : 0
  const rightRoom = rightShown && !narrow ? RIGHT_W + EDGE : 0
  const contentRight = frameYields ? rightRoom : 0
  const insetRight = rightRoom - contentRight
  const openLeft = leftPops ? null : leftShown
  const openRight = rightShown && !frameYields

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
  const zoomTarget = useCallback((el: HTMLElement | null) => setTarget('zoom', el), [])
  const hasLeft = left !== null
  const setLeft = useCallback(
    (shown: boolean) => {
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
      chooseLeft(shown)
    },
    [chooseLeft],
  )
  const tight = width > 0 && width < TIGHT_PX
  const activeLeftCard = leftShown ? cards.left : null
  const activeRightCard = rightShown && !narrow ? cards.right : null
  const value = useMemo<ShellValue>(
    () => ({
      where,
      full,
      tier,
      width,
      tight,
      insets: { left: leftRoom, right: insetRight },
      open: { left: openLeft, right: openRight },
      cards: { left: activeLeftCard, right: activeRightCard },
      body: bodyEl,
      targets,
      leftCard: hasLeft ? { shown: leftShown, popped: leftPops, setShown: setLeft } : null,
      foldedZoom,
      setFoldedZoom,
      version,
      barSave,
      setBarSave,
    }),
    [
      where,
      full,
      tier,
      width,
      tight,
      leftRoom,
      insetRight,
      openLeft,
      openRight,
      activeLeftCard,
      activeRightCard,
      bodyEl,
      targets,
      leftShown,
      leftPops,
      hasLeft,
      setLeft,
      foldedZoom,
      version,
      barSave,
    ],
  )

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
      animate: { opacity: 1, filter: 'blur(0px)', x: 0, y: 0, transition: viewerCard },
      exit: { opacity: 0, filter: 'blur(6px)', ...from, transition: viewerCard },
    }
  }

  useEffect(() => {
    if (!leftResizable) leftDragCleanupRef.current?.()
  }, [leftResizable])

  useEffect(() => () => leftDragCleanupRef.current?.(), [])

  const applyLiveLeftWidth = useCallback((nextWidth: number) => {
    root.current?.style.setProperty('--avs-left-w', `${nextWidth}px`)
  }, [])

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
    applyLiveLeftWidth(LEFT_W)
    leftResizerRef.current?.setAttribute('aria-valuenow', String(LEFT_W))
    left?.resizable?.onReset()
  }

  const onLeftResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!left?.resizable) return
    if (event.key === 'Home') {
      event.preventDefault()
      onLeftResizeDoubleClick()
      return
    }
    const next = stepTocWidth(left.resizable.width, event.key, event.shiftKey)
    if (next === undefined) return
    event.preventDefault()
    applyLiveLeftWidth(next)
    leftResizerRef.current?.setAttribute('aria-valuenow', String(next))
    left.resizable.onCommit(next)
  }

  const style = {
    '--avs-left-w': `${leftWidth}px`,
    '--avs-content-r': `${contentRight}px`,
  } as CSSProperties

  return (
    <ShellContext.Provider value={value}>
      <div
        ref={root}
        className="avs"
        data-where={where}
        data-tier={tier}
        data-tight={tight || undefined}
        data-stacked={(width > 0 && width < STACK_PX) || undefined}
        data-full={full || undefined}
        style={style}
      >
        {bar}
        <div ref={setBodyEl} className="avs-body">
          <div
            className="avs-content"
            data-ground={ground}
            onPointerDownCapture={(event) => {
              // Portaled cards live under this React subtree; ignore presses inside those portals.
              if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) {
                return
              }
              // When the left card lies over the content, a press on the content folds it.
              if (leftPops && leftShown) closePoppedLeftCard('outside')
            }}
          >
            {children}
          </div>
          <div ref={pillTarget} className="avs-pill" />
          <div className="avs-foot">
            <div ref={dockTarget} className="avs-foot__mid" />
            <div ref={zoomTarget} className="avs-foot__end" />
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
                  <CardClose
                    label={t('common:actions.close')}
                    onClick={() => (leftPops ? closePoppedLeftCard('escape') : chooseLeft(false))}
                  />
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
                ref={narrow ? undefined : rightCardEl}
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
      <Icon icon={Cancel01Icon} size={16} stroke={1.9} />
    </button>
  )
}
