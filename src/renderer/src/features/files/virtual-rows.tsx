import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  DEFAULT_VIRTUAL_ROW_HEIGHT,
  VIRTUAL_ROW_OVERSCAN,
  computeRevealRowScrollTop,
  computeVirtualWindow,
  nextVirtualViewport,
  resolveVirtualRowHeight,
  shouldTriggerVirtualReveal,
} from '@shared/virtual-rows'
import { rowGlide, virtualGaps } from '@renderer/lib/row-glide'
import { useUiScale } from '@renderer/lib/ui-scale'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { cn } from '@renderer/lib/utils'

/**
 * A key on a row of a list that is one Tab stop: the row to move to, or null to leave the key
 * alone. ArrowUp, ArrowDown, Home, End, PageUp and PageDown move without it.
 */
export type RowKey = (index: number, event: KeyboardEvent) => number | null

/** The hover fill the file rows of a list share. */
const FILE_ROWS_GLIDE = rowGlide(
  '.kp-node:not(.kp-node--edit)',
  '[aria-current], [data-chosen], [data-drop]',
  virtualGaps,
)

/** Scrolls the list just enough to show the row. */
function revealRow(el: HTMLElement, index: number, rowHeight: number, count: number): void {
  const style = getComputedStyle(el)
  const target = computeRevealRowScrollTop({
    scrollTop: el.scrollTop,
    clientHeight: el.clientHeight,
    paddingTop: parseFloat(style.paddingTop),
    paddingBottom: parseFloat(style.paddingBottom),
    index,
    rowHeight,
    count,
  })
  if (target !== null) el.scrollTop = target
}

/**
 * A scrolling list of fixed-height rows that renders only those near the view, so a project of
 * tens of thousands of files scrolls like a short one. `scrollTo` brings a row into view; when
 * `scrollKey` is supplied, each non-null reveal key runs once so unrelated list updates never yank
 * the user's scroll position. With `roving`, the list is one Tab stop: `children` gets each row's
 * `tabIndex`, and the arrow keys move between rows.
 */
export function VirtualRows({
  count,
  scrollTo,
  scrollKey,
  rowHeight = DEFAULT_VIRTUAL_ROW_HEIGHT,
  className,
  initialScroll = 0,
  onScrollTop,
  roving = false,
  onRowKey,
  role,
  label,
  glide = FILE_ROWS_GLIDE,
  children,
}: {
  count: number
  scrollTo?: number | null
  /** Monotonic reveal token; when provided, `scrollTo` only scrolls once per non-null key. */
  scrollKey?: string | number | null
  /** Every row's height at the default interface text size, when it is not the tree's. */
  rowHeight?: number
  className?: string
  /** Where the list starts scrolled to, as `onScrollTop` reported it before. */
  initialScroll?: number
  onScrollTop?: (top: number) => void
  roving?: boolean
  onRowKey?: RowKey
  role?: 'tree'
  label?: string
  /** Attaches the rows' hover fill, when they are not file rows; it must keep its identity. */
  glide?: ReturnType<typeof rowGlide>
  children: (index: number, tabIndex: number | undefined) => ReactNode
}) {
  const effectiveRowHeight = resolveVirtualRowHeight(rowHeight) * useUiScale()
  const box = useRef<HTMLDivElement>(null)
  const rowsBox = useRef<HTMLDivElement>(null)
  const rowHeightRef = useRef(effectiveRowHeight)
  const lastObservedHeight = useRef(0)
  const lastObservedScrollTop = useRef(initialScroll)
  const revealedKeyRef = useRef<string | number | null>(null)
  useLayoutEffect(() => {
    rowHeightRef.current = effectiveRowHeight
  }, [effectiveRowHeight])
  // A new row height keeps the rows in view where they were.
  const drawnRowHeight = useRef(effectiveRowHeight)
  useLayoutEffect(() => {
    const el = box.current
    const previous = drawnRowHeight.current
    drawnRowHeight.current = effectiveRowHeight
    if (el && previous !== effectiveRowHeight) {
      el.scrollTop = (el.scrollTop * effectiveRowHeight) / previous
    }
  }, [effectiveRowHeight])
  const [startTop] = useState(initialScroll)
  const [view, setView] = useState({ top: initialScroll, height: 0 })
  const updateView = (top: number, height: number): void => {
    const rh = rowHeightRef.current
    setView((prev) => nextVirtualViewport(prev, top, height, rh, VIRTUAL_ROW_OVERSCAN))
  }
  // The row that holds the list's Tab stop: the one shown with the open file, else the last used.
  const followToken =
    scrollKey !== undefined
      ? scrollKey !== null && scrollTo !== null && scrollTo !== undefined
        ? scrollKey
        : null
      : (scrollTo ?? null)
  const [active, setActive] = useState(scrollTo ?? 0)
  const [followed, setFollowed] = useState<string | number | null>(followToken)
  if (followToken !== followed) {
    setFollowed(followToken)
    if (followToken !== null && scrollTo !== null && scrollTo !== undefined) setActive(scrollTo)
  }
  // A row moved to by key, focused once the scroll has drawn it.
  const focusing = useRef<number | null>(null)
  const current = Math.min(active, Math.max(0, count - 1))

  useLayoutEffect(() => {
    if (box.current && startTop > 0) box.current.scrollTop = startTop
  }, [startTop])

  useEffect(() => glide(box.current), [glide])

  useEffect(() => {
    const el = box.current
    if (!el) return
    const sync = () => {
      const height = el.clientHeight
      if (height <= 0) return
      const top = el.scrollTop
      if (height === lastObservedHeight.current && top === lastObservedScrollTop.current) return
      lastObservedHeight.current = height
      lastObservedScrollTop.current = top
      updateView(top, height)
    }
    const resizeDefer = createShellResizeDeferrer(el, sync)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      sync()
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])

  const hasHeight = view.height > 0
  useEffect(() => {
    const el = box.current
    if (!el) return
    const effectiveKey = scrollKey !== undefined ? scrollKey : (scrollTo ?? null)
    if (effectiveKey === null) {
      revealedKeyRef.current = null
      return
    }
    if (
      !shouldTriggerVirtualReveal({
        scrollTo,
        scrollKey,
        lastRevealedKey: revealedKeyRef.current,
        count,
        clientHeight: el.clientHeight,
      })
    ) {
      return
    }
    revealedKeyRef.current = effectiveKey
    revealRow(el, scrollTo!, effectiveRowHeight, count)
  }, [scrollTo, scrollKey, effectiveRowHeight, count, hasHeight])

  const { first, last, totalHeight, offsetY } = computeVirtualWindow(
    view,
    count,
    effectiveRowHeight,
    VIRTUAL_ROW_OVERSCAN,
  )
  const rows: ReactNode[] = []
  for (let i = first; i < last; i++) {
    rows.push(children(i, roving ? (i === current ? 0 : -1) : undefined))
  }
  const drawn = current >= first && current < last

  const focusRow = (index: number): boolean => {
    if (index < first || index >= last) return false
    const row = rowsBox.current?.children[index - first]
    if (!(row instanceof HTMLElement)) return false
    row.focus()
    return true
  }

  useLayoutEffect(() => {
    const index = focusing.current
    if (index !== null && focusRow(index)) focusing.current = null
  })

  const moveTo = (index: number): void => {
    const next = Math.max(0, Math.min(count - 1, index))
    setActive(next)
    if (box.current) revealRow(box.current, next, effectiveRowHeight, count)
    if (!focusRow(next)) focusing.current = next
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!roving || count === 0 || event.altKey || event.metaKey || event.ctrlKey) return
    if (event.nativeEvent.isComposing) return
    const page = Math.max(1, Math.floor((box.current?.clientHeight ?? 0) / effectiveRowHeight) - 1)
    let next: number | null
    if (event.key === 'ArrowDown') next = current + 1
    else if (event.key === 'ArrowUp') next = current - 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = count - 1
    else if (event.key === 'PageDown') next = current + page
    else if (event.key === 'PageUp') next = current - page
    else next = onRowKey?.(current, event) ?? null
    if (next === null) return
    event.preventDefault()
    moveTo(next)
  }

  return (
    <div
      ref={box}
      role={role}
      aria-label={label}
      // While its row is scrolled away, the list itself takes the Tab stop and hands it on.
      tabIndex={roving && !drawn && count > 0 ? 0 : undefined}
      className={cn(
        'relative isolate min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain [overflow-anchor:none]',
        className,
      )}
      onScroll={(event) => {
        const { scrollTop, clientHeight } = event.currentTarget
        if (clientHeight <= 0) return
        lastObservedHeight.current = clientHeight
        lastObservedScrollTop.current = scrollTop
        updateView(scrollTop, clientHeight)
        onScrollTop?.(scrollTop)
      }}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        if (!roving) return
        if (event.target === event.currentTarget) {
          moveTo(current)
          return
        }
        // A row focused by a click takes the Tab stop.
        const at = rowsBox.current
          ? Array.prototype.indexOf.call(rowsBox.current.children, event.target)
          : -1
        if (at >= 0 && first + at !== current) setActive(first + at)
      }}
    >
      {/* Never shrunk by a flex list around it, so the list scrolls its whole length. */}
      <div className="relative shrink-0" style={{ height: totalHeight }}>
        <div
          ref={rowsBox}
          className="absolute inset-x-0 top-0"
          style={{ transform: `translateY(${offsetY}px)` }}
        >
          {rows}
        </div>
      </div>
    </div>
  )
}
