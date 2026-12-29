import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  beginThreadWidthDrag,
  clearThreadWidthPreview,
  dragThreadWidth,
  endThreadWidthDrag,
  isThreadWidthDragging,
  MIN_WIDTH,
  onThreadWidthDragEnd,
  previewThreadWidth,
  resetThreadWidth,
  setThreadWidth,
  stepThreadWidth,
  THREAD_COLUMN_PREVIEW_SELECTOR,
} from '@renderer/stores/thread-width'
import { hasRailRoom } from './outline/rail'

interface Size {
  /** The content's width now. */
  width: number
  /** The most it can take: all the room the column has. */
  most: number
  /** Whether the left outer gutter fits both the full outline rail and the left width grip. */
  leftRoom: boolean
}

/** The content's width and the room for it, read from the box that lies where the column does. */
function useSize(outer: RefObject<HTMLDivElement | null>, box: RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState<Size | null>(null)
  useLayoutEffect(() => {
    const room = outer.current
    const column = box.current
    if (!room || !column) return
    let observedRoomWidth: number | null = null
    let observedColumnBorder: number | null = null
    let observedColumnContent: number | null = null

    const commit = (roomWidth: number, columnBorder: number, padding: number): void => {
      if (roomWidth <= 0 || columnBorder <= 0) return
      const inset = padding / 2
      const columnLeft = Math.max(0, (roomWidth - columnBorder) / 2)
      const next: Size = {
        width: Math.round(columnBorder - padding),
        most: Math.round(roomWidth - padding),
        leftRoom: hasRailRoom(columnLeft, inset),
      }
      setSize((current) =>
        current &&
        current.width === next.width &&
        current.most === next.most &&
        current.leftRoom === next.leftRoom
          ? current
          : next,
      )
    }

    const measureDom = (): void => {
      const style = getComputedStyle(column)
      const inset = Number.parseFloat(style.paddingLeft) || 0
      commit(room.clientWidth, column.clientWidth, inset * 2)
    }

    const measureObserved = (): void => {
      if (
        observedRoomWidth === null ||
        observedColumnBorder === null ||
        observedColumnContent === null
      ) {
        return
      }
      const padding = Math.max(0, observedColumnBorder - observedColumnContent)
      commit(observedRoomWidth, observedColumnBorder, padding)
    }

    if (typeof ResizeObserver === 'undefined') {
      measureDom()
      return
    }
    let deferredByDrag = false
    const resizeDefer = createShellResizeDeferrer(room, measureDom)
    const observer = new ResizeObserver((entries) => {
      let changed = false
      for (const entry of entries) {
        if (entry.target === room) {
          const nextRoom = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
          if (nextRoom !== observedRoomWidth) {
            observedRoomWidth = nextRoom
            changed = true
          }
        } else if (entry.target === column) {
          const nextBorder = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
          const nextContent = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
          if (nextBorder !== observedColumnBorder || nextContent !== observedColumnContent) {
            observedColumnBorder = nextBorder
            observedColumnContent = nextContent
            changed = true
          }
        }
      }
      if (!changed) return
      if (isThreadWidthDragging()) {
        deferredByDrag = true
        return
      }
      if (resizeDefer.defer()) return
      measureObserved()
    })
    const unsubscribeDragEnd = onThreadWidthDragEnd(() => {
      if (!deferredByDrag) return
      deferredByDrag = false
      measureDom()
    })
    observer.observe(room)
    observer.observe(column)
    return () => {
      unsubscribeDragEnd()
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [outer, box])
  return size
}

/**
 * Handles on the thread's two side edges that widen or narrow the content, the composer under it
 * included: drag one and the edge follows the pointer while the other mirrors it, since the column
 * is centred. Double-click or Home resets to the selected conversation width preset. When the
 * left gutter is tight, the left handle yields to the compact outline rail while the right handle
 * remains available for narrowing the column.
 */
export function ThreadWidthGrips({ gutter }: { gutter: number }) {
  const outer = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const size = useSize(outer, box)
  // Keep the left handle mounted until an active drag or keyboard focus ends so widening across
  // the compact threshold never drops pointer capture or focus mid-interaction.
  const [leftHeld, setLeftHeld] = useState(false)
  const showLeft = Boolean(size && (size.leftRoom || leftHeld))
  return (
    // Leaves the width the thread's scrollbar takes, so the box lies where the column does.
    <div
      ref={outer}
      className="ks-width-grips pointer-events-none absolute inset-y-0 left-0 z-5"
      style={{ '--kb-gutter': `${gutter}px` } as CSSProperties}
    >
      <div ref={box} className="ks-thread__column relative mx-auto h-full w-full px-8">
        {size && size.most > MIN_WIDTH && (
          <>
            {showLeft && <WidthGrip side="left" size={size} onActiveChange={setLeftHeld} />}
            <WidthGrip side="right" size={size} />
          </>
        )}
      </div>
    </div>
  )
}

const GRIP_HALF_HEIGHT = 20
const GRIP_EDGE_INSET = 16

/**
 * Clamps a pointer's vertical offset relative to the grip track center so the 40 px grip pill
 * tracks the cursor without clipping past the visible column top or bottom edges.
 */
function clampGripOffset(clientY: number, top: number, height: number): number {
  if (
    !Number.isFinite(clientY) ||
    !Number.isFinite(top) ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    return 0
  }
  const halfTrack = Math.max(0, height / 2 - GRIP_HALF_HEIGHT - GRIP_EDGE_INSET)
  const raw = clientY - (top + height / 2)
  return Math.round(Math.min(halfTrack, Math.max(-halfTrack, raw)))
}

export function WidthGrip({
  side,
  size,
  onActiveChange,
}: {
  side: 'left' | 'right'
  size: Size
  onActiveChange?: (active: boolean) => void
}) {
  const { t } = useTranslation('session')
  const preset = useSettingsStore((s) => s.settings.appearance.conversationWidth)
  // Where a drag started: pointer x, starting bounds, touched column targets, and last width.
  const drag = useRef<{
    x: number
    from: Size
    columns: Set<HTMLElement>
    last: number | null
  } | null>(null)
  // Cached vertical track geometry measured on pointer enter/down so pointermove never forces reflow.
  const boundsRef = useRef<{ top: number; height: number } | null>(null)
  const lastOffsetRef = useRef<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const keyboardFocused = useRef(false)

  useEffect(
    () => () => {
      const current = drag.current
      if (current) {
        drag.current = null
        if (current.last !== null) {
          setThreadWidth(current.last)
        }
        clearThreadWidthPreview(Array.from(current.columns))
        endThreadWidthDrag()
      }
      onActiveChange?.(false)
    },
    [onActiveChange],
  )

  const syncActive = (nextDragging: boolean, nextKeyboardFocused: boolean): void => {
    onActiveChange?.(nextDragging || nextKeyboardFocused)
  }

  const syncGripY = (el: HTMLDivElement, clientY: number, measureFresh: boolean): void => {
    if (measureFresh || !boundsRef.current) {
      const rect = el.getBoundingClientRect()
      boundsRef.current = { top: rect.top, height: rect.height }
    }
    const offset = clampGripOffset(clientY, boundsRef.current.top, boundsRef.current.height)
    if (offset === lastOffsetRef.current) return
    lastOffsetRef.current = offset
    el.style.setProperty('--ks-grip-offset', `${offset}px`)
  }

  const enter = (event: PointerEvent<HTMLDivElement>) => {
    syncGripY(event.currentTarget, event.clientY, true)
  }
  const leave = () => {
    if (!drag.current) boundsRef.current = null
  }
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    syncGripY(event.currentTarget, event.clientY, true)
    event.currentTarget.setPointerCapture(event.pointerId)
    const columns = new Set(document.querySelectorAll<HTMLElement>(THREAD_COLUMN_PREVIEW_SELECTOR))
    drag.current = { x: event.clientX, from: size, columns, last: null }
    beginThreadWidthDrag()
    setDragging(true)
    syncActive(true, keyboardFocused.current)
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    syncGripY(event.currentTarget, event.clientY, false)
    const current = drag.current
    if (!current) return
    event.nativeEvent.stopPropagation()
    const next = dragThreadWidth(
      current.from.width,
      current.from.most,
      side,
      event.clientX - current.x,
    )
    if (next === current.last) return
    current.last = next
    const columns = Array.from(
      document.querySelectorAll<HTMLElement>(THREAD_COLUMN_PREVIEW_SELECTOR),
    )
    for (const el of columns) current.columns.add(el)
    previewThreadWidth(columns, next)
    event.currentTarget.setAttribute('aria-valuenow', String(next))
  }
  const up = () => {
    const current = drag.current
    if (!current) return
    drag.current = null
    boundsRef.current = null
    if (current.last !== null) {
      setThreadWidth(current.last)
    }
    clearThreadWidthPreview(Array.from(current.columns))
    endThreadWidthDrag()
    setDragging(false)
    syncActive(false, keyboardFocused.current)
  }
  const focus = (event: FocusEvent<HTMLDivElement>) => {
    keyboardFocused.current = event.currentTarget.matches(':focus-visible')
    if (keyboardFocused.current) {
      lastOffsetRef.current = null
      event.currentTarget.style.removeProperty('--ks-grip-offset')
      syncActive(drag.current !== null, true)
    }
  }
  const blur = () => {
    keyboardFocused.current = false
    syncActive(drag.current !== null, false)
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = stepThreadWidth(size.width, size.most, side, event.key, event.shiftKey)
    if (next === undefined) return
    if (next === null) {
      resetThreadWidth()
      return
    }
    event.preventDefault()
    setThreadWidth(next)
  }

  const hint = t('thread.width.hint', { preset: t(`thread.width.presets.${preset}`) })

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('thread.width.label')}
      title={hint}
      aria-valuenow={size.width}
      aria-valuemin={Math.min(MIN_WIDTH, size.most)}
      aria-valuemax={size.most}
      tabIndex={0}
      className="ks-width-grip"
      data-side={side}
      data-dragging={dragging || undefined}
      onMouseDown={(event) => {
        if (event.button === 0) event.preventDefault()
      }}
      onPointerEnter={enter}
      onPointerLeave={leave}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={up}
      onFocus={focus}
      onBlur={blur}
      onDoubleClick={resetThreadWidth}
      onKeyDown={keyDown}
    />
  )
}
