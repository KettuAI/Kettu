// Side-by-side diff view with independent line flow, synchronized scrolling, connected change
// ribbons, virtualized rows, one-side selection/copy, and cross-side find highlights.

import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import type { FileDiffMetadata, SelectedLineRange } from '@pierre/diffs'
import { ArrowRight01Icon, SquareLock02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  buildSplitLayout,
  computeScrollOffsets,
  findNextChangeFromScroll,
  maxDiffLineDisplayWidth,
  scrollLeftForHorizontalSpan,
  scrollTopForChange,
  scrollTopForSegmentLine,
  scrollTopForSideLine,
  scrollTopForUnifiedY,
  searchSplitDiff,
  stripLineEol,
  visibleRibbonBounds,
  type ChangeWordHighlights,
  type ColRange,
  type SplitChangeSegment,
  type SplitDiffLayout,
  type SplitFindMatch,
  type SplitLineAnnotation,
} from '@shared/split-diff'
import {
  compareSplitPoints,
  extractSplitSelectionText,
  foldInSplitSelection,
  isSplitSelectionCollapsed,
  lineAtSplitY,
  sameSplitSelection,
  selectAllSplitSide,
  splitSelectionRangeForLine,
  wordBoundsAt,
  type SplitSide,
  type SplitTextPoint,
  type SplitTextSelection,
} from '@shared/split-diff-selection'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { isMod } from '@renderer/lib/platform'
import { SplitGutterActions } from './split-diff-actions'
import { useSplitDiffHighlights } from './split-diff-highlight'
import {
  DEFAULT_MEASURED,
  hitTestSplitChange,
  measureLineWidthPx,
  measureMetrics,
  paintSplitGutterActions,
  sameMetrics,
  type DiffPartialControl,
  type DiffRevertControl,
  type MeasuredMetrics,
} from './split-diff-metrics'
import {
  collectVisibleRows,
  getCachedWordHighlights,
  OVERSCAN_PX,
  paintSvgRibbons,
  renderCodeLine,
  RIBBON_MARGIN_PX,
  type SplitDiffNoteSpec,
} from './split-diff-rows'
import './split-diff.css'

export type { DiffPartialControl, DiffRevertControl, SplitDiffNoteSpec }

const RECENTER_MARGIN_PX = 160

export interface SplitDiffCommitHeader {
  leftHash: string | null
  leftLabel: string | null
  rightHash: string | null
  rightLabel: string | null
}

export interface SplitDiffHandle {
  scrollToChange: (index: number) => void
  scrollToLine: (side: 'left' | 'right', lineNumber: number) => void
  nextChangeFromScroll: (direction: 1 | -1) => number
  visibleChangeIndex: () => number
  ensureChangeVisible: (index: number) => boolean
  ensureLinesVisible: (side: SplitSide, startLine: number, endLine: number) => boolean
  extractSelectionText: (selection: SplitTextSelection | null) => string | null
  scrollToMatchIndex: (index: number) => void
  expandFold: (key: string) => void
  setScrollTop: (scrollTop: number) => void
}

function isLineSelected(
  selected: SelectedLineRange | null,
  side: 'left' | 'right',
  lineNumber: number,
): boolean {
  if (!selected) return false
  const lineSide = side === 'left' ? 'deletions' : 'additions'
  const startSide = selected.side ?? 'additions'
  const endSide = selected.endSide ?? startSide
  if (startSide !== lineSide && endSide !== lineSide) return false
  const lo = Math.min(selected.start, selected.end)
  const hi = Math.max(selected.start, selected.end)
  return lineNumber >= lo && lineNumber <= hi
}

interface CaretPositionLike {
  offsetNode: Node
  offset: number
}

interface DocumentCaretApi {
  caretPositionFromPoint?: (x: number, y: number) => CaretPositionLike | null
  caretRangeFromPoint?: (x: number, y: number) => Range | null
}

/** Converts a DOM caret node+offset inside `codeEl` into a 0-based UTF-16 column offset. */
function domOffsetInCode(
  codeEl: HTMLElement,
  targetNode: Node,
  targetOffset: number,
): number | null {
  if (!codeEl.contains(targetNode)) return null
  if (targetNode === codeEl) {
    let col = 0
    for (let i = 0; i < targetOffset && i < codeEl.childNodes.length; i++) {
      col += codeEl.childNodes[i]!.textContent?.length ?? 0
    }
    return col
  }
  const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT)
  let col = 0
  if (targetNode.nodeType === Node.TEXT_NODE) {
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node === targetNode) return col + targetOffset
      col += node.textContent?.length ?? 0
    }
    return null
  }
  // Element node inside codeEl (e.g. span boundary): measure up to its `targetOffset`-th child.
  const limitChild = targetNode.childNodes[targetOffset] ?? null
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (
      limitChild
        ? node === limitChild ||
          (limitChild.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        : (targetNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
          !targetNode.contains(node)
    ) {
      return col
    }
    col += node.textContent?.length ?? 0
  }
  return col
}

/** Measures the viewport X coordinate of UTF-16 offset `col` within `codeEl` using a DOM Range. */
function clientXAtCol(codeEl: HTMLElement, col: number): number | null {
  const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT)
  let seen = 0
  let lastText: Text | null = null
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    lastText = node
    const len = node.data.length
    if (col <= seen + len) {
      const range = document.createRange()
      const off = Math.max(0, Math.min(len, col - seen))
      range.setStart(node, off)
      range.setEnd(node, off)
      const rect = range.getBoundingClientRect()
      if (rect.width > 0 || rect.height > 0 || rect.left > 0) return rect.left
      // Collapsed range at start/end of a text node can return an all-zero rect in some builds;
      // measure the adjacent character instead.
      if (off < len) {
        range.setEnd(node, off + 1)
        return range.getBoundingClientRect().left
      }
      if (off > 0) {
        range.setStart(node, off - 1)
        return range.getBoundingClientRect().right
      }
    }
    seen += len
  }
  if (lastText) {
    const range = document.createRange()
    range.selectNodeContents(lastText)
    return range.getBoundingClientRect().right
  }
  return null
}

/** Measures the viewport `[left, right]` X bounds of UTF-16 span `[startCol, endCol)` in `codeEl`. */
function measureCodeSpanClientX(
  codeEl: HTMLElement,
  startCol: number,
  endCol: number,
): [left: number, right: number] | null {
  if (endCol <= startCol) return null
  const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT)
  let seen = 0
  let startNode: Text | null = null
  let startOffset = 0
  let endNode: Text | null = null
  let endOffset = 0
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const len = node.data.length
    if (startNode === null && startCol <= seen + len) {
      startNode = node
      startOffset = Math.max(0, Math.min(len, startCol - seen))
    }
    if (endNode === null && endCol <= seen + len) {
      endNode = node
      endOffset = Math.max(0, Math.min(len, endCol - seen))
      break
    }
    seen += len
  }
  if (startNode && endNode) {
    const range = document.createRange()
    range.setStart(startNode, startOffset)
    range.setEnd(endNode, endOffset)
    const rect = range.getBoundingClientRect()
    if (rect.right > rect.left) return [rect.left, rect.right]
  }
  const left = clientXAtCol(codeEl, startCol)
  const right = clientXAtCol(codeEl, endCol)
  return left !== null && right !== null && right > left ? [left, right] : null
}

/** Resolves a viewport X coordinate to an exact UTF-16 column inside a mounted `.ksd__code`. */
function caretColFromCodeEl(
  codeEl: HTMLElement,
  clientX: number,
  lineLength: number,
  charWidth: number,
): number {
  if (lineLength <= 0) return 0
  const rect = codeEl.getBoundingClientRect()
  if (clientX <= rect.left) return 0
  if (clientX >= rect.right) return lineLength
  const midY = rect.top + rect.height / 2
  const doc = document as unknown as DocumentCaretApi
  let col: number | null = null
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, midY)
    if (pos) col = domOffsetInCode(codeEl, pos.offsetNode, pos.offset)
  }
  if (col === null && typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, midY)
    if (range) col = domOffsetInCode(codeEl, range.startContainer, range.startOffset)
  }
  if (col === null) {
    // Binary search exact glyph positions via Range (handles CJK, tabs, and user-select: none).
    let low = 0
    let high = lineLength
    let measured = false
    while (low < high) {
      const mid = (low + high) >> 1
      const x = clientXAtCol(codeEl, mid)
      if (x === null) break
      measured = true
      if (x < clientX) low = mid + 1
      else high = mid
    }
    if (measured) {
      const prevX = low > 0 ? clientXAtCol(codeEl, low - 1) : null
      const currX = clientXAtCol(codeEl, low)
      col =
        prevX !== null && currX !== null && Math.abs(clientX - prevX) < Math.abs(currX - clientX)
          ? low - 1
          : low
    } else {
      col = Math.round((clientX - rect.left) / Math.max(1, charWidth))
    }
  }
  return Math.max(0, Math.min(lineLength, col))
}

/** Computes content-space `[topY, bottomY]` and unified Y span for 1-based lines on `side`. */
function lineSpanMetrics(
  layout: SplitDiffLayout,
  side: SplitSide,
  startLine: number,
  endLine: number,
): { topY: number; bottomY: number; uStart: number; uEnd: number } | null {
  let topY = Infinity
  let bottomY = -Infinity
  let uStart = Infinity
  let uEnd = -Infinity
  for (const seg of layout.segments) {
    if (seg.kind === 'note') continue
    const baseLine = side === 'left' ? seg.oldLine : seg.newLine
    const count =
      seg.kind === 'fold'
        ? seg.count
        : seg.kind === 'same'
          ? seg.count
          : side === 'left'
            ? seg.oldCount
            : seg.newCount
    if (count <= 0) continue
    const segEnd = baseLine + count - 1
    if (segEnd < startLine || baseLine > endLine) continue
    const segY = side === 'left' ? seg.yl : seg.yr
    const segH = side === 'left' ? seg.hl : seg.hr
    if (seg.kind === 'fold') {
      topY = Math.min(topY, segY)
      bottomY = Math.max(bottomY, segY + segH)
      uStart = Math.min(uStart, seg.u)
      uEnd = Math.max(uEnd, seg.u + seg.hu)
    } else {
      const lo = Math.max(startLine, baseLine) - baseLine
      const hi = Math.min(endLine, segEnd) - baseLine
      topY = Math.min(topY, segY + lo * layout.rowHeight)
      bottomY = Math.max(bottomY, segY + (hi + 1) * layout.rowHeight)
      uStart = Math.min(uStart, seg.u + Math.min(seg.hu, lo * layout.rowHeight))
      uEnd = Math.max(uEnd, seg.u + Math.min(seg.hu, (hi + 1) * layout.rowHeight))
    }
  }
  return Number.isFinite(topY) ? { topY, bottomY, uStart, uEnd } : null
}

function SplitNoteHost({
  noteKey,
  y,
  onMeasure,
  children,
}: {
  noteKey: string
  y: number
  onMeasure: (key: string, height: number) => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const report = () => {
      const height = Math.ceil(el.getBoundingClientRect().height)
      if (height > 0) onMeasure(noteKey, height)
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [noteKey, onMeasure])
  return (
    <div
      ref={ref}
      className="ksd__note"
      style={{ top: y }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  )
}

function SplitDiffImpl({
  fileDiff,
  path,
  commitHeader,
  currentChange,
  onSelectChange,
  onScrollAway,
  selected,
  onSelect,
  textSelection = null,
  onTextSelectionChange,
  findQuery,
  activeMatchIndex,
  onFindSummary,
  controllerRef,
  scrollerRef,
  overview,
  notes,
  renderNote,
  revert = null,
  partial = null,
  bottomPadding = 24,
}: {
  fileDiff: FileDiffMetadata
  path: string
  commitHeader: SplitDiffCommitHeader | null
  currentChange: number | null
  onSelectChange: (index: number) => void
  onScrollAway: (scrollTop: number) => void
  selected: SelectedLineRange | null
  onSelect: (range: SelectedLineRange | null) => void
  textSelection?: SplitTextSelection | null
  onTextSelectionChange?: (selection: SplitTextSelection | null) => void
  findQuery: string
  activeMatchIndex: number
  onFindSummary: (summary: { total: number; capped: boolean }) => void
  controllerRef: RefObject<SplitDiffHandle | null>
  scrollerRef: RefObject<HTMLDivElement | null>
  /** Overview distribution strip rendered beside the scroller. */
  overview: (layout: SplitDiffLayout, spacerHeight: number) => ReactNode
  /** Inline review discussions anchored beneath lines of either side. */
  notes?: readonly SplitDiffNoteSpec[]
  renderNote?: (key: string) => ReactNode
  /** Single-change revert control for working-tree diffs, or null when read-only. */
  revert?: DiffRevertControl | null
  /** Per-change commit selection control for working-tree diffs, or null when read-only. */
  partial?: DiffPartialControl | null
  /** Extra space below the last line so bottom controls never crowd it. */
  bottomPadding?: number
}) {
  const { t } = useTranslation('files')
  const rootRef = useRef<HTMLDivElement>(null)
  const probeRef = useRef<HTMLSpanElement>(null)
  const stickyRef = useRef<HTMLDivElement>(null)
  const leftPaneRef = useRef<HTMLDivElement>(null)
  const rightPaneRef = useRef<HTMLDivElement>(null)
  const leftLayerRef = useRef<HTMLDivElement>(null)
  const rightLayerRef = useRef<HTMLDivElement>(null)
  const leftNumsRef = useRef<HTMLDivElement>(null)
  const rightNumsRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const pathPoolRef = useRef<SVGPathElement[]>([])
  const xbarRef = useRef<HTMLDivElement>(null)

  const [metrics, setMetrics] = useState<MeasuredMetrics>(DEFAULT_MEASURED)
  const [viewportSize, setViewportSize] = useState({ height: 600, paneWidth: 400, rootWidth: 912 })
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<string>>(() => new Set())
  const [windowOffsets, setWindowOffsets] = useState({ left: 0, right: 0 })
  const [noteHeights, setNoteHeights] = useState<Record<string, number>>({})

  const handleMeasureNote = useCallback((key: string, height: number) => {
    setNoteHeights((prev) =>
      Math.abs((prev[key] ?? 0) - height) < 1 ? prev : { ...prev, [key]: height },
    )
  }, [])

  const splitAnnotations = useMemo<SplitLineAnnotation[]>(
    () =>
      notes && notes.length > 0
        ? notes.map((note) => ({
            key: note.key,
            side: note.side,
            lineNumber: note.lineNumber,
            height: noteHeights[note.key] ?? note.initialHeight,
          }))
        : [],
    [notes, noteHeights],
  )

  const scrollXRef = useRef(0)
  const scrollOffsetsRef = useRef({ left: 0, right: 0 })
  const currentChangeRef = useRef(currentChange)
  const hoveredChangeRef = useRef<number | null>(null)
  const revertBusyRef = useRef<number | null>(revert?.busyIndex ?? null)
  const excludedChangesRef = useRef<ReadonlySet<number> | null>(partial?.excluded ?? null)
  const activeSideRef = useRef<SplitSide>('right')
  const lineDragRef = useRef<{ side: SplitSide; anchor: number } | null>(null)
  const textDragRef = useRef<{
    side: SplitSide
    mode: 'char' | 'word' | 'line'
    anchor: SplitTextPoint
    anchorWord: ColRange | null
    anchorLine: number
    lastX: number
    lastY: number
    autoScrollRaf: number
  } | null>(null)
  const selectedRef = useRef(selected)
  const textSelectionRef = useRef(textSelection)
  const onTextSelectionChangeRef = useRef(onTextSelectionChange)
  const windowOffsetsRef = useRef(windowOffsets)
  const viewportHeightRef = useRef(viewportSize.height)
  const paneWidthRef = useRef(viewportSize.paneWidth)

  const oldLines = fileDiff.deletionLines
  const newLines = fileDiff.additionLines
  const wideLeftNums = oldLines.length >= 10_000
  const wideRightNums = newLines.length >= 10_000

  const layout = useMemo(
    () =>
      buildSplitLayout(
        { oldLines, newLines, hunks: fileDiff.hunks, isPartial: fileDiff.isPartial },
        expandedFolds,
        {
          rowHeight: metrics.rowHeight,
          foldHeight: metrics.foldHeight,
          padTop: metrics.padTop,
          padBottom: metrics.padBottom + bottomPadding,
        },
        splitAnnotations,
      ),
    [
      oldLines,
      newLines,
      fileDiff.hunks,
      fileDiff.isPartial,
      expandedFolds,
      metrics,
      bottomPadding,
      splitAnnotations,
    ],
  )
  const layoutRef = useRef(layout)
  const metricsRef = useRef(metrics)

  // Compute horizontal overflow width once per file load using monospace display width
  // (CJK/fullwidth/emoji = 2 cells, tabs at tab stops, combining marks = 0) and off-DOM canvas
  // width measurement of the candidate widest lines, with zero DOM layout reads on vertical scroll.
  const widestLine = useMemo(
    () => maxDiffLineDisplayWidth(oldLines, newLines),
    [oldLines, newLines],
  )
  const contentWidthPx = useMemo(() => {
    if (widestLine.width === 0) return 0
    const measuredWide = measureLineWidthPx(
      widestLine.line,
      metrics.codeFont,
      metrics.letterSpacing,
    )
    const measuredLongest =
      widestLine.longestCharLine && widestLine.longestCharLine !== widestLine.line
        ? measureLineWidthPx(widestLine.longestCharLine, metrics.codeFont, metrics.letterSpacing)
        : 0
    const measured = Math.max(measuredWide, measuredLongest)
    const textWidth = measured > 0 ? measured : widestLine.width * metrics.charWidth
    return Math.ceil(textWidth + metrics.padX + 16)
  }, [widestLine, metrics.charWidth, metrics.codeFont, metrics.letterSpacing, metrics.padX])
  const maxScrollX = Math.max(0, contentWidthPx - viewportSize.paneWidth)
  const maxScrollXRef = useRef(maxScrollX)

  const findResult = useMemo(
    () => (findQuery.length > 0 ? searchSplitDiff(layout, oldLines, newLines, findQuery) : null),
    [findQuery, layout, newLines, oldLines],
  )
  const findResultRef = useRef(findResult)
  const activeMatchIndexRef = useRef(activeMatchIndex)
  const pendingFindMatchRef = useRef<{ match: SplitFindMatch; waitingFold: boolean } | null>(null)

  // Keep latest values in refs inside layout effects so imperative scroll/wheel handlers read
  // fresh state without mutating refs during render.
  useLayoutEffect(() => {
    currentChangeRef.current = currentChange
    selectedRef.current = selected
    textSelectionRef.current = textSelection
    onTextSelectionChangeRef.current = onTextSelectionChange
    revertBusyRef.current = revert?.busyIndex ?? null
    excludedChangesRef.current = partial?.excluded ?? null
    windowOffsetsRef.current = windowOffsets
    viewportHeightRef.current = viewportSize.height
    paneWidthRef.current = viewportSize.paneWidth
    layoutRef.current = layout
    metricsRef.current = metrics
    maxScrollXRef.current = maxScrollX
    findResultRef.current = findResult
    activeMatchIndexRef.current = activeMatchIndex
  })

  const applyScrollX = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(maxScrollXRef.current, next))
    if (clamped === scrollXRef.current) return
    scrollXRef.current = clamped
    stickyRef.current?.style.setProperty('--ksd-sx', `${-clamped}px`)
    if (xbarRef.current) xbarRef.current.scrollLeft = clamped
  }, [])

  const paintActions = useCallback((offsetLeft: number, offsetRight: number) => {
    paintSplitGutterActions(
      actionsRef.current,
      layoutRef.current,
      offsetLeft,
      offsetRight,
      metricsRef.current.actionSize,
      currentChangeRef.current,
      hoveredChangeRef.current,
      revertBusyRef.current,
      excludedChangesRef.current,
    )
  }, [])

  const paintScroll = useCallback(
    (scrollTop: number, allowRecenter: boolean) => {
      const curLayout = layoutRef.current
      const curMetrics = metricsRef.current
      const vHeight = viewportHeightRef.current
      const { offsetLeft, offsetRight } = computeScrollOffsets(curLayout, scrollTop, vHeight)
      scrollOffsetsRef.current = { left: offsetLeft, right: offsetRight }

      const tLeft = `translate3d(0, ${-offsetLeft}px, 0)`
      const tRight = `translate3d(0, ${-offsetRight}px, 0)`
      if (leftLayerRef.current) leftLayerRef.current.style.transform = tLeft
      if (leftNumsRef.current) leftNumsRef.current.style.transform = tLeft
      if (rightLayerRef.current) rightLayerRef.current.style.transform = tRight
      if (rightNumsRef.current) rightNumsRef.current.style.transform = tRight

      paintSvgRibbons(
        svgRef.current,
        pathPoolRef.current,
        curLayout,
        offsetLeft,
        offsetRight,
        vHeight,
        curMetrics.gutterWidth,
        curMetrics.numberWidth,
        currentChangeRef.current,
        excludedChangesRef.current,
      )
      paintActions(offsetLeft, offsetRight)

      if (allowRecenter) {
        const rendered = windowOffsetsRef.current
        if (
          Math.abs(offsetLeft - rendered.left) > OVERSCAN_PX - RECENTER_MARGIN_PX ||
          Math.abs(offsetRight - rendered.right) > OVERSCAN_PX - RECENTER_MARGIN_PX
        ) {
          const next = { left: offsetLeft, right: offsetRight }
          windowOffsetsRef.current = next
          setWindowOffsets(next)
        }
      }
    },
    [paintActions],
  )

  // Measure viewport & CSS scale metrics via ResizeObserver (never inside scroll handler).
  useLayoutEffect(() => {
    const root = rootRef.current
    const viewport = scrollerRef.current
    if (!root || !viewport) return
    const updateSize = () => {
      const nextMetrics = measureMetrics(root, probeRef.current)
      setMetrics((prev) => (sameMetrics(prev, nextMetrics) ? prev : nextMetrics))
      const height = Math.max(1, viewport.clientHeight)
      const rootWidth = Math.max(1, root.clientWidth)
      const paneWidth = Math.max(
        1,
        Math.floor((viewport.clientWidth - nextMetrics.gutterWidth) / 2),
      )
      setViewportSize((prev) =>
        prev.height === height && prev.paneWidth === paneWidth && prev.rootWidth === rootWidth
          ? prev
          : { height, paneWidth, rootWidth },
      )
    }
    updateSize()
    let cancelled = false
    void document.fonts?.ready.then(() => {
      if (!cancelled) updateSize()
    })
    const observer = new ResizeObserver(updateSize)
    observer.observe(viewport)
    observer.observe(root)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [scrollerRef])

  // Sync horizontal scroll offset when viewport widens.
  useEffect(() => {
    if (scrollXRef.current > maxScrollX) {
      scrollXRef.current = maxScrollX
      stickyRef.current?.style.setProperty('--ksd-sx', `${-maxScrollX}px`)
      if (xbarRef.current) xbarRef.current.scrollLeft = maxScrollX
    }
  }, [maxScrollX])

  // Repaint transforms & ribbons whenever layout, viewport height, or active F7 change updates.
  useLayoutEffect(() => {
    const viewport = scrollerRef.current
    const scrollTop = viewport?.scrollTop ?? 0
    paintScroll(scrollTop, false)
    const { offsetLeft, offsetRight } = computeScrollOffsets(layout, scrollTop, viewportSize.height)
    if (
      Math.abs(offsetLeft - windowOffsetsRef.current.left) > 1 ||
      Math.abs(offsetRight - windowOffsetsRef.current.right) > 1
    ) {
      const next = { left: offsetLeft, right: offsetRight }
      windowOffsetsRef.current = next
      setWindowOffsets(next)
    }
  }, [
    layout,
    viewportSize.height,
    currentChange,
    partial?.excluded,
    metrics,
    paintScroll,
    scrollerRef,
  ])

  // Native scroll listener runs with zero layout work; rAF coalesces high-frequency events.
  useEffect(() => {
    const viewport = scrollerRef.current
    if (!viewport) return
    let raf = 0
    const onScroll = () => {
      const scrollTop = viewport.scrollTop
      paintScroll(scrollTop, false)
      onScrollAway(scrollTop)
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0
          paintScroll(viewport.scrollTop, true)
        })
      }
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      viewport.removeEventListener('scroll', onScroll)
    }
  }, [paintScroll, onScrollAway, scrollerRef])

  // Shared horizontal wheel scroll (trackpad horizontal swipe + Shift+wheel for mouse users).
  useEffect(() => {
    const viewport = scrollerRef.current
    if (!viewport) return
    const onWheel = (event: WheelEvent) => {
      const limit = maxScrollXRef.current
      if (limit <= 0) return
      const dx =
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
          ? event.deltaX
          : event.shiftKey && event.deltaY !== 0
            ? event.deltaY
            : 0
      if (dx === 0) return
      const next = Math.max(0, Math.min(limit, scrollXRef.current + dx))
      if (next !== scrollXRef.current) {
        event.preventDefault()
        pendingFindMatchRef.current = null
        applyScrollX(next)
      }
    }
    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', onWheel)
  }, [applyScrollX, scrollerRef])

  const emitTextSelection = useCallback((next: SplitTextSelection | null) => {
    if (sameSplitSelection(textSelectionRef.current, next)) return
    textSelectionRef.current = next
    onTextSelectionChangeRef.current?.(next)
  }, [])

  /** Resolves pointer coordinates inside or outside `side`'s pane into an exact logical `(line, col)`. */
  const pointFromClient = useCallback(
    (side: SplitSide, clientX: number, clientY: number): SplitTextPoint | null => {
      const viewport = scrollerRef.current
      const pane = side === 'left' ? leftPaneRef.current : rightPaneRef.current
      if (!viewport || !pane) return null
      const curLayout = layoutRef.current
      const vHeight = Math.max(1, viewport.clientHeight)
      const { offsetLeft, offsetRight } = computeScrollOffsets(
        curLayout,
        viewport.scrollTop,
        vHeight,
      )
      const offset = side === 'left' ? offsetLeft : offsetRight
      const paneRect = pane.getBoundingClientRect()
      const contentY = clientY - paneRect.top + offset
      const hit = lineAtSplitY(curLayout, side, contentY)
      if (!hit) return null

      const sideLines = side === 'left' ? oldLines : newLines
      const lineText = stripLineEol(sideLines[hit.lineIndex] ?? '')
      if (hit.edge === 'before') return { line: hit.line, col: 0 }
      if (hit.edge === 'after') return { line: hit.line, col: lineText.length }

      const row = pane.querySelector<HTMLElement>(`.ksd__row[data-line="${hit.line}"]`)
      const codeEl = row?.querySelector<HTMLElement>('.ksd__code')
      if (codeEl) {
        return {
          line: hit.line,
          col: caretColFromCodeEl(codeEl, clientX, lineText.length, metricsRef.current.charWidth),
        }
      }
      const approxPad = 14
      const approxCol = Math.round(
        (clientX - paneRect.left - approxPad + scrollXRef.current) /
          Math.max(1, metricsRef.current.charWidth),
      )
      return { line: hit.line, col: Math.max(0, Math.min(lineText.length, approxCol)) }
    },
    [newLines, oldLines, scrollerRef],
  )

  const updateDragSelection = useCallback(
    (clientX: number, clientY: number) => {
      const drag = textDragRef.current
      if (!drag) return
      const point = pointFromClient(drag.side, clientX, clientY)
      if (!point) return
      const sideLines = drag.side === 'left' ? oldLines : newLines

      if (drag.mode === 'word' && drag.anchorWord) {
        const lineText = stripLineEol(
          sideLines[
            fileDiff.isPartial
              ? (lineAtSplitY(
                  layoutRef.current,
                  drag.side,
                  clientY -
                    (drag.side === 'left'
                      ? leftPaneRef.current
                      : rightPaneRef.current)!.getBoundingClientRect().top +
                    (drag.side === 'left'
                      ? computeScrollOffsets(
                          layoutRef.current,
                          scrollerRef.current!.scrollTop,
                          Math.max(1, scrollerRef.current!.clientHeight),
                        ).offsetLeft
                      : computeScrollOffsets(
                          layoutRef.current,
                          scrollerRef.current!.scrollTop,
                          Math.max(1, scrollerRef.current!.clientHeight),
                        ).offsetRight),
                )?.lineIndex ?? 0)
              : point.line - 1
          ] ?? '',
        )
        const [wStart, wEnd] = wordBoundsAt(lineText, point.col)
        const anchorStart: SplitTextPoint = { line: drag.anchorLine, col: drag.anchorWord[0] }
        const anchorEnd: SplitTextPoint = { line: drag.anchorLine, col: drag.anchorWord[1] }
        if (compareSplitPoints(point, anchorStart) < 0) {
          emitTextSelection({
            side: drag.side,
            anchor: anchorEnd,
            focus: { line: point.line, col: wStart },
          })
        } else {
          emitTextSelection({
            side: drag.side,
            anchor: anchorStart,
            focus: { line: point.line, col: wEnd },
          })
        }
        return
      }

      if (drag.mode === 'line') {
        const lineLen = (lineNum: number): number => {
          if (!fileDiff.isPartial) return stripLineEol(sideLines[lineNum - 1] ?? '').length
          const seg = layoutRef.current.segments.find((s) => {
            if (s.kind === 'fold' || s.kind === 'note') return false
            const base = drag.side === 'left' ? s.oldLine : s.newLine
            const cnt = s.kind === 'same' ? s.count : drag.side === 'left' ? s.oldCount : s.newCount
            return lineNum >= base && lineNum < base + cnt
          })
          if (!seg || seg.kind === 'fold' || seg.kind === 'note') return 0
          const base = drag.side === 'left' ? seg.oldLine : seg.newLine
          const baseIdx = drag.side === 'left' ? seg.oldIndex : seg.newIndex
          return stripLineEol(sideLines[baseIdx + (lineNum - base)] ?? '').length
        }
        if (point.line < drag.anchorLine) {
          emitTextSelection({
            side: drag.side,
            anchor: { line: drag.anchorLine, col: lineLen(drag.anchorLine) },
            focus: { line: point.line, col: 0 },
          })
        } else {
          emitTextSelection({
            side: drag.side,
            anchor: { line: drag.anchorLine, col: 0 },
            focus: { line: point.line, col: lineLen(point.line) },
          })
        }
        return
      }

      emitTextSelection({ side: drag.side, anchor: drag.anchor, focus: point })
    },
    [emitTextSelection, fileDiff.isPartial, newLines, oldLines, pointFromClient, scrollerRef],
  )

  // Track pointer drags across rows and auto-scroll smoothly when dragging past viewport edges.
  useEffect(() => {
    const stopAll = () => {
      lineDragRef.current = null
      const drag = textDragRef.current
      if (drag) {
        if (drag.autoScrollRaf) cancelAnimationFrame(drag.autoScrollRaf)
        textDragRef.current = null
      }
    }

    const stepAutoScroll = () => {
      const drag = textDragRef.current
      const viewport = scrollerRef.current
      if (!drag || !viewport) return
      drag.autoScrollRaf = 0
      const rect = viewport.getBoundingClientRect()
      const edge = 24
      let delta = 0
      if (drag.lastY < rect.top + edge) {
        delta = -Math.min(36, Math.max(6, Math.round((rect.top + edge - drag.lastY) * 0.45)))
      } else if (drag.lastY > rect.bottom - edge) {
        delta = Math.min(36, Math.max(6, Math.round((drag.lastY - (rect.bottom - edge)) * 0.45)))
      }
      if (delta === 0) return
      const maxScroll = Math.max(0, layoutRef.current.totalScroll - viewport.clientHeight)
      const nextTop = Math.max(0, Math.min(maxScroll, viewport.scrollTop + delta))
      if (nextTop !== viewport.scrollTop) {
        viewport.scrollTop = nextTop
        paintScroll(nextTop, true)
        updateDragSelection(drag.lastX, drag.lastY)
        drag.autoScrollRaf = requestAnimationFrame(stepAutoScroll)
      }
    }

    const onPointerMove = (event: globalThis.PointerEvent) => {
      const drag = textDragRef.current
      if (!drag) return
      drag.lastX = event.clientX
      drag.lastY = event.clientY
      updateDragSelection(event.clientX, event.clientY)
      const viewport = scrollerRef.current
      if (!viewport) return
      const rect = viewport.getBoundingClientRect()
      const outside = event.clientY < rect.top + 24 || event.clientY > rect.bottom - 24
      if (outside && !drag.autoScrollRaf) {
        drag.autoScrollRaf = requestAnimationFrame(stepAutoScroll)
      } else if (!outside && drag.autoScrollRaf) {
        cancelAnimationFrame(drag.autoScrollRaf)
        drag.autoScrollRaf = 0
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', stopAll)
    window.addEventListener('blur', stopAll)
    return () => {
      stopAll()
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', stopAll)
      window.removeEventListener('blur', stopAll)
    }
  }, [paintScroll, scrollerRef, updateDragSelection])

  const expandFold = useCallback((key: string) => {
    setExpandedFolds((prev) => {
      if (prev.has(key)) return prev
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }, [])

  const scrollMatchHorizontally = useCallback(
    (match: SplitFindMatch): boolean => {
      const pane = match.side === 'left' ? leftPaneRef.current : rightPaneRef.current
      if (!pane) return false
      const lineIndex = match.side === 'left' ? match.oldIndex : match.newIndex
      const row = pane.querySelector<HTMLElement>(`.ksd__row[data-line-index="${lineIndex}"]`)
      if (!row) return false
      const limit = maxScrollXRef.current
      if (limit <= 0) return true
      const paneRect = pane.getBoundingClientRect()
      if (paneRect.width <= 0) return true

      let bounds: [number, number] | null = null
      if (match.index === activeMatchIndexRef.current) {
        const marks = row.querySelectorAll<HTMLElement>('.ksd__find--cur')
        if (marks.length > 0) {
          let minLeft = Infinity
          let maxRight = -Infinity
          for (const mark of marks) {
            const rect = mark.getBoundingClientRect()
            if (rect.width <= 0 && rect.height <= 0) continue
            if (rect.left < minLeft) minLeft = rect.left
            if (rect.right > maxRight) maxRight = rect.right
          }
          if (Number.isFinite(minLeft) && Number.isFinite(maxRight) && maxRight > minLeft) {
            bounds = [minLeft, maxRight]
          }
        }
      }
      if (!bounds) {
        const codeEl = row.querySelector<HTMLElement>('.ksd__code')
        if (codeEl) bounds = measureCodeSpanClientX(codeEl, match.start, match.end)
      }
      if (!bounds) return true

      const curX = scrollXRef.current
      const nextX = scrollLeftForHorizontalSpan(
        curX,
        limit,
        paneRect.width,
        bounds[0] - paneRect.left + curX,
        bounds[1] - paneRect.left + curX,
      )
      applyScrollX(nextX)
      return true
    },
    [applyScrollX],
  )

  const scrollToMatch = useCallback(
    (match: SplitFindMatch) => {
      const viewport = scrollerRef.current
      if (!viewport) return
      if (match.foldKey) {
        pendingFindMatchRef.current = { match, waitingFold: true }
        expandFold(match.foldKey)
        return
      }
      pendingFindMatchRef.current = { match, waitingFold: false }
      const target = scrollTopForSegmentLine(
        layoutRef.current,
        match.segIndex,
        match.lineOffset,
        viewportHeightRef.current,
      )
      viewport.scrollTop = target
      paintScroll(target, true)
      if (scrollMatchHorizontally(match)) {
        pendingFindMatchRef.current = null
      }
    },
    [expandFold, paintScroll, scrollMatchHorizontally, scrollerRef],
  )

  // Complete deferred vertical (after fold expansion) and horizontal scroll once the virtualized
  // target row has mounted into its pane.
  useLayoutEffect(() => {
    const pending = pendingFindMatchRef.current
    if (!pending) return
    const { match } = pending
    if (pending.waitingFold) {
      const curLayout = layoutRef.current
      const segIdx = curLayout.segments.findIndex(
        (seg) =>
          seg.kind === 'same' &&
          match.newIndex >= seg.newIndex &&
          match.newIndex < seg.newIndex + seg.count,
      )
      if (segIdx < 0) return
      const viewport = scrollerRef.current
      if (!viewport) return
      const seg = curLayout.segments[segIdx]!
      const lineOff = seg.kind === 'same' ? match.newIndex - seg.newIndex : 0
      const target = scrollTopForSegmentLine(curLayout, segIdx, lineOff, viewportHeightRef.current)
      pending.waitingFold = false
      viewport.scrollTop = target
      paintScroll(target, true)
    }
    if (scrollMatchHorizontally(match)) {
      pendingFindMatchRef.current = null
    }
  }, [
    layout,
    windowOffsets,
    expandedFolds,
    activeMatchIndex,
    paintScroll,
    scrollMatchHorizontally,
    scrollerRef,
  ])

  const prevQueryRef = useRef('')
  useEffect(() => {
    const total = findResult?.matches.length ?? 0
    const capped = findResult?.capped ?? false
    onFindSummary({ total, capped })
    if (findQuery.length === 0) pendingFindMatchRef.current = null
    if (findQuery !== prevQueryRef.current) {
      prevQueryRef.current = findQuery
      const first = findResult?.matches[0]
      if (first) {
        const frame = requestAnimationFrame(() => scrollToMatch(first))
        return () => cancelAnimationFrame(frame)
      }
    }
    return undefined
  }, [findQuery, findResult, onFindSummary, scrollToMatch])

  useImperativeHandle(
    controllerRef,
    () => ({
      scrollToChange: (index: number) => {
        const viewport = scrollerRef.current
        if (!viewport) return
        const vHeight = Math.max(1, viewport.clientHeight)
        const target = scrollTopForChange(layoutRef.current, index, vHeight)
        viewport.scrollTop = target
        paintScroll(target, true)
      },
      scrollToLine: (side: 'left' | 'right', lineNumber: number) => {
        const viewport = scrollerRef.current
        if (!viewport) return
        const target = scrollTopForSideLine(
          layoutRef.current,
          side,
          lineNumber,
          viewportHeightRef.current,
        )
        viewport.scrollTop = target
        paintScroll(target, true)
      },
      nextChangeFromScroll: (direction: 1 | -1) => {
        const viewport = scrollerRef.current
        if (!viewport) return -1
        return findNextChangeFromScroll(
          layoutRef.current,
          viewport.scrollTop,
          Math.max(1, viewport.clientHeight),
          direction,
        )
      },
      visibleChangeIndex: () => {
        const viewport = scrollerRef.current
        const curLayout = layoutRef.current
        if (!viewport || curLayout.changes.length === 0) return -1
        const vHeight = Math.max(1, viewport.clientHeight)
        const { offsetLeft, offsetRight } = computeScrollOffsets(
          curLayout,
          viewport.scrollTop,
          vHeight,
        )
        for (const seg of curLayout.changes) {
          const leftIn =
            seg.hl > 0 && seg.yl - offsetLeft + seg.hl > 8 && seg.yl - offsetLeft < vHeight - 8
          const rightIn =
            seg.hr > 0 && seg.yr - offsetRight + seg.hr > 8 && seg.yr - offsetRight < vHeight - 8
          if (leftIn || rightIn) return seg.changeIndex
        }
        const next = findNextChangeFromScroll(curLayout, viewport.scrollTop, vHeight, 1)
        return next >= 0 ? next : 0
      },
      ensureChangeVisible: (index: number) => {
        const viewport = scrollerRef.current
        const curLayout = layoutRef.current
        const seg = curLayout.changes[index]
        if (!viewport || !seg) return false
        const vHeight = Math.max(1, viewport.clientHeight)
        const { offsetLeft, offsetRight } = computeScrollOffsets(
          curLayout,
          viewport.scrollTop,
          vHeight,
        )
        const tops: number[] = []
        const bottoms: number[] = []
        if (seg.hl > 0) {
          tops.push(seg.yl - offsetLeft)
          bottoms.push(seg.yl - offsetLeft + seg.hl)
        }
        if (seg.hr > 0) {
          tops.push(seg.yr - offsetRight)
          bottoms.push(seg.yr - offsetRight + seg.hr)
        }
        const topY = tops.length > 0 ? Math.min(...tops) : seg.yl - offsetLeft
        const botY = bottoms.length > 0 ? Math.max(...bottoms) : topY + curLayout.rowHeight
        const margin = 16
        if (topY >= 4 && botY <= vHeight - margin) return false
        const maxScroll = Math.max(0, curLayout.totalScroll - vHeight)
        let target = scrollTopForChange(curLayout, index, vHeight)
        const after = computeScrollOffsets(curLayout, target, vHeight)
        const afterBot = Math.max(
          seg.hl > 0 ? seg.yl - after.offsetLeft + seg.hl : -Infinity,
          seg.hr > 0 ? seg.yr - after.offsetRight + seg.hr : -Infinity,
        )
        const afterTop = Math.min(
          seg.hl > 0 ? seg.yl - after.offsetLeft : Infinity,
          seg.hr > 0 ? seg.yr - after.offsetRight : Infinity,
        )
        if (afterBot > vHeight - margin && afterTop > margin) {
          target = Math.min(maxScroll, target + (afterBot - (vHeight - margin)))
        }
        viewport.scrollTop = target
        paintScroll(target, true)
        return true
      },
      ensureLinesVisible: (side: SplitSide, startLine: number, endLine: number) => {
        const viewport = scrollerRef.current
        const curLayout = layoutRef.current
        if (!viewport) return false
        const span = lineSpanMetrics(curLayout, side, startLine, endLine)
        if (!span) return false
        const vHeight = Math.max(1, viewport.clientHeight)
        const { offsetLeft, offsetRight } = computeScrollOffsets(
          curLayout,
          viewport.scrollTop,
          vHeight,
        )
        const offset = side === 'left' ? offsetLeft : offsetRight
        const topY = span.topY - offset
        const botY = span.bottomY - offset
        const margin = 16
        if (topY >= 4 && botY <= vHeight - margin) return false
        const maxScroll = Math.max(0, curLayout.totalScroll - vHeight)
        const spanHeight = span.bottomY - span.topY
        let target: number
        if (topY >= 4 && spanHeight <= vHeight - margin * 2) {
          // Only the bottom edge was covered; nudge down cleanly without jumping.
          target = Math.min(maxScroll, viewport.scrollTop + (botY - (vHeight - margin)))
        } else {
          const anchorU =
            spanHeight <= vHeight * 0.6 ? (span.uStart + span.uEnd) / 2 : span.uStart + vHeight / 4
          target = scrollTopForUnifiedY(curLayout, anchorU, vHeight)
        }
        viewport.scrollTop = target
        paintScroll(target, true)
        return true
      },
      extractSelectionText: (selection: SplitTextSelection | null) => {
        if (!selection) return null
        const sideLines = selection.side === 'left' ? oldLines : newLines
        return extractSplitSelectionText(sideLines, selection, {
          layout: layoutRef.current,
          isPartial: fileDiff.isPartial,
        })
      },
      scrollToMatchIndex: (index: number) => {
        const match = findResultRef.current?.matches[index]
        if (match) scrollToMatch(match)
      },
      expandFold,
      setScrollTop: (scrollTop: number) => {
        const viewport = scrollerRef.current
        if (!viewport) return
        const maxTop = Math.max(0, layoutRef.current.totalScroll - viewportHeightRef.current)
        const clamped = Math.max(0, Math.min(maxTop, scrollTop))
        viewport.scrollTop = clamped
        paintScroll(clamped, true)
      },
    }),
    [expandFold, fileDiff.isPartial, newLines, oldLines, paintScroll, scrollToMatch, scrollerRef],
  )

  const visibleChanges = useMemo(() => {
    if (!revert && !partial) return []
    const bounds = visibleRibbonBounds(
      layout,
      windowOffsets.left,
      windowOffsets.right,
      viewportSize.height,
      OVERSCAN_PX,
    )
    if (!bounds) return []
    const list: SplitChangeSegment[] = []
    for (let i = bounds[0]; i <= bounds[1]; i++) {
      const seg = layout.segments[i]!
      if (seg.kind === 'change') list.push(seg)
    }
    return list
  }, [layout, revert, partial, viewportSize.height, windowOffsets.left, windowOffsets.right])

  // Position newly mounted gutter action buttons synchronously before browser paint.
  useLayoutEffect(() => {
    if (!revert && !partial) return
    paintActions(scrollOffsetsRef.current.left, scrollOffsetsRef.current.right)
  }, [
    paintActions,
    revert,
    partial,
    visibleChanges,
    currentChange,
    revert?.busyIndex,
    partial?.excluded,
    metrics,
  ])

  const onViewportPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!revert && !partial) return
      const target = event.target instanceof Element ? event.target : null
      const direct = target?.closest<HTMLElement>('[data-split-revert-idx], [data-split-check-idx]')
      let next: number | null = null
      if (direct) {
        const raw = direct.dataset.splitRevertIdx ?? direct.dataset.splitCheckIdx
        const idx = Number(raw)
        if (Number.isInteger(idx)) next = idx
      } else {
        const viewport = scrollerRef.current
        if (viewport) {
          const rect = viewport.getBoundingClientRect()
          const { left: ol, right: or } = scrollOffsetsRef.current
          next = hitTestSplitChange(
            layoutRef.current,
            ol,
            or,
            event.clientX - rect.left,
            event.clientY - rect.top,
            paneWidthRef.current,
            metricsRef.current.gutterWidth,
            metricsRef.current.numberWidth,
            viewportHeightRef.current,
            RIBBON_MARGIN_PX,
          )
        }
      }
      if (next !== hoveredChangeRef.current) {
        hoveredChangeRef.current = next
        paintActions(scrollOffsetsRef.current.left, scrollOffsetsRef.current.right)
      }
    },
    [paintActions, revert, partial, scrollerRef],
  )

  const onViewportPointerLeave = useCallback(() => {
    if (hoveredChangeRef.current === null) return
    hoveredChangeRef.current = null
    paintActions(scrollOffsetsRef.current.left, scrollOffsetsRef.current.right)
  }, [paintActions])

  const onRevertButtonClick = useCallback(
    (changeIndex: number, scrollTop: number) => {
      if (!revert || revert.disabled || revert.busyIndex !== null) return
      revert.onRevert(changeIndex, scrollTop)
    },
    [revert],
  )

  const onTogglePartialClick = useCallback(
    (changeIndex: number) => {
      if (!partial || partial.busy) return
      partial.onToggle(changeIndex)
    },
    [partial],
  )

  const leftVisible = useMemo(
    () => collectVisibleRows(layout, 'left', oldLines, windowOffsets.left, viewportSize.height),
    [layout, oldLines, windowOffsets.left, viewportSize.height],
  )
  const rightVisible = useMemo(
    () => collectVisibleRows(layout, 'right', newLines, windowOffsets.right, viewportSize.height),
    [layout, newLines, windowOffsets.right, viewportSize.height],
  )

  const highlights = useSplitDiffHighlights({
    path,
    oldLines,
    newLines,
    visibleLeft: leftVisible.range,
    visibleRight: rightVisible.range,
  })

  const onPanePointerDown = useCallback(
    (side: SplitSide, event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      if (event.target instanceof Element && event.target.closest('button.ksd__fold, .ksd__note'))
        return
      activeSideRef.current = side
      event.preventDefault()
      window.getSelection()?.removeAllRanges()
      scrollerRef.current?.focus({ preventScroll: true })
      if (selectedRef.current) onSelect(null)

      const point = pointFromClient(side, event.clientX, event.clientY)
      if (!point) return
      const sideLines = side === 'left' ? oldLines : newLines
      const lineLen = (lineNum: number): number => {
        if (!fileDiff.isPartial) return stripLineEol(sideLines[lineNum - 1] ?? '').length
        const hit = lineAtSplitY(
          layoutRef.current,
          side,
          event.clientY -
            (side === 'left' ? leftPaneRef.current : rightPaneRef.current)!.getBoundingClientRect()
              .top +
            (side === 'left'
              ? computeScrollOffsets(
                  layoutRef.current,
                  scrollerRef.current!.scrollTop,
                  Math.max(1, scrollerRef.current!.clientHeight),
                ).offsetLeft
              : computeScrollOffsets(
                  layoutRef.current,
                  scrollerRef.current!.scrollTop,
                  Math.max(1, scrollerRef.current!.clientHeight),
                ).offsetRight),
        )
        return hit ? stripLineEol(sideLines[hit.lineIndex] ?? '').length : 0
      }

      if (event.detail >= 3) {
        const endCol = lineLen(point.line)
        emitTextSelection({
          side,
          anchor: { line: point.line, col: 0 },
          focus: { line: point.line, col: endCol },
        })
        textDragRef.current = {
          side,
          mode: 'line',
          anchor: { line: point.line, col: 0 },
          anchorWord: null,
          anchorLine: point.line,
          lastX: event.clientX,
          lastY: event.clientY,
          autoScrollRaf: 0,
        }
        return
      }

      if (event.detail === 2) {
        const rawLine = !fileDiff.isPartial
          ? stripLineEol(sideLines[point.line - 1] ?? '')
          : (() => {
              const seg = layoutRef.current.segments.find((s) => {
                if (s.kind === 'fold' || s.kind === 'note') return false
                const base = side === 'left' ? s.oldLine : s.newLine
                const cnt = s.kind === 'same' ? s.count : side === 'left' ? s.oldCount : s.newCount
                return point.line >= base && point.line < base + cnt
              })
              if (!seg || seg.kind === 'fold' || seg.kind === 'note') return ''
              const base = side === 'left' ? seg.oldLine : seg.newLine
              const baseIdx = side === 'left' ? seg.oldIndex : seg.newIndex
              return stripLineEol(sideLines[baseIdx + (point.line - base)] ?? '')
            })()
        const bounds = wordBoundsAt(rawLine, point.col)
        emitTextSelection({
          side,
          anchor: { line: point.line, col: bounds[0] },
          focus: { line: point.line, col: bounds[1] },
        })
        textDragRef.current = {
          side,
          mode: 'word',
          anchor: { line: point.line, col: bounds[0] },
          anchorWord: bounds,
          anchorLine: point.line,
          lastX: event.clientX,
          lastY: event.clientY,
          autoScrollRaf: 0,
        }
        return
      }

      const prev = textSelectionRef.current
      const anchor = event.shiftKey && prev && prev.side === side ? prev.anchor : point
      emitTextSelection({ side, anchor, focus: point })
      textDragRef.current = {
        side,
        mode: 'char',
        anchor,
        anchorWord: null,
        anchorLine: anchor.line,
        lastX: event.clientX,
        lastY: event.clientY,
        autoScrollRaf: 0,
      }
    },
    [
      emitTextSelection,
      fileDiff.isPartial,
      newLines,
      oldLines,
      onSelect,
      pointFromClient,
      scrollerRef,
    ],
  )

  const onNumberPointerDown = useCallback(
    (side: SplitSide, lineNumber: number, event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      activeSideRef.current = side
      emitTextSelection(null)
      const lineSide = side === 'left' ? 'deletions' : 'additions'
      if (event.shiftKey && selected) {
        onSelect({
          start: selected.start,
          end: lineNumber,
          side: selected.side ?? lineSide,
          endSide: lineSide,
        })
      } else {
        lineDragRef.current = { side, anchor: lineNumber }
        onSelect({ start: lineNumber, end: lineNumber, side: lineSide, endSide: lineSide })
      }
      scrollerRef.current?.focus({ preventScroll: true })
    },
    [emitTextSelection, onSelect, scrollerRef, selected],
  )

  const onNumberPointerEnter = useCallback(
    (side: SplitSide, lineNumber: number) => {
      const drag = lineDragRef.current
      if (!drag || drag.side !== side) return
      const lineSide = side === 'left' ? 'deletions' : 'additions'
      onSelect({ start: drag.anchor, end: lineNumber, side: lineSide, endSide: lineSide })
    },
    [onSelect],
  )

  const onCopy = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (event.target instanceof Element && event.target.closest('textarea, input, .ksd__note')) {
        return
      }
      const domSel = window.getSelection()
      const anchor = domSel?.anchorNode
      const anchorEl = anchor instanceof Element ? anchor : anchor?.parentElement
      if (anchorEl?.closest('.ksd__note')) return
      const logical = textSelectionRef.current
      if (logical && !isSplitSelectionCollapsed(logical)) {
        const sideLines = logical.side === 'left' ? oldLines : newLines
        const text = extractSplitSelectionText(sideLines, logical, {
          layout: layoutRef.current,
          isPartial: fileDiff.isPartial,
        })
        if (text !== null) {
          event.preventDefault()
          event.clipboardData.setData('text/plain', text)
          return
        }
      }
      const gutter = selectedRef.current
      if (gutter) {
        const startSide = gutter.side ?? 'additions'
        const endSide = gutter.endSide ?? startSide
        if (startSide === endSide) {
          const side: SplitSide = startSide === 'deletions' ? 'left' : 'right'
          const sideLines = side === 'left' ? oldLines : newLines
          const lo = Math.min(gutter.start, gutter.end)
          const hi = Math.max(gutter.start, gutter.end)
          const lastCol = !fileDiff.isPartial
            ? stripLineEol(sideLines[hi - 1] ?? '').length
            : Number.MAX_SAFE_INTEGER
          const text = extractSplitSelectionText(
            sideLines,
            { side, anchor: { line: lo, col: 0 }, focus: { line: hi, col: lastCol } },
            { layout: layoutRef.current, isPartial: fileDiff.isPartial },
          )
          if (text !== null) {
            event.preventDefault()
            event.clipboardData.setData('text/plain', text)
          }
        }
      }
    },
    [fileDiff.isPartial, newLines, oldLines],
  )

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.target instanceof Element && event.target.closest('textarea, input, .ksd__note')) {
        return
      }
      if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        const side = activeSideRef.current
        const sideLines = side === 'left' ? oldLines : newLines
        const all = selectAllSplitSide(sideLines, side, {
          layout: layoutRef.current,
          isPartial: fileDiff.isPartial,
        })
        if (selectedRef.current) onSelect(null)
        window.getSelection()?.removeAllRanges()
        emitTextSelection(all)
      }
    },
    [emitTextSelection, fileDiff.isPartial, newLines, oldLines, onSelect],
  )

  const activeChangeSeg = currentChange !== null ? (layout.changes[currentChange] ?? null) : null
  const spacerHeight = Math.max(viewportSize.height, layout.totalScroll)

  const describeChange = useCallback(
    (seg: SplitChangeSegment): string => {
      const kindLabel =
        seg.changeKind === 'add'
          ? t('diff.kindAdded')
          : seg.changeKind === 'gone'
            ? t('diff.kindDeleted')
            : t('diff.kindChanged')
      const span = (start: number, count: number) =>
        t('diff.lineSpan', {
          count: Math.max(1, count),
          lines: count <= 1 ? String(start) : `${start}\u2013${start + count - 1}`,
        })
      if (seg.changeKind === 'add') {
        return t('diff.changeSummaryAdded', {
          kind: kindLabel,
          lines: span(seg.newLine, seg.newCount),
        })
      }
      if (seg.changeKind === 'gone') {
        return t('diff.changeSummaryDeleted', {
          kind: kindLabel,
          lines: span(seg.oldLine, seg.oldCount),
        })
      }
      return t('diff.changeSummaryChanged', {
        kind: kindLabel,
        oldLines: span(seg.oldLine, seg.oldCount),
        newLines: span(seg.newLine, seg.newCount),
      })
    },
    [t],
  )

  const visibleWordHighlights = useMemo(() => {
    const map = new Map<number, ChangeWordHighlights | null>()
    for (const items of [leftVisible.items, rightVisible.items]) {
      for (const item of items) {
        if (item.kind !== 'line' || item.changeIndex === null || map.has(item.changeIndex)) continue
        const changeSeg = layout.changes[item.changeIndex]
        if (!changeSeg) continue
        map.set(item.changeIndex, getCachedWordHighlights(fileDiff, oldLines, newLines, changeSeg))
      }
    }
    return map
  }, [fileDiff, layout.changes, leftVisible.items, newLines, oldLines, rightVisible.items])

  const renderSideRows = (side: 'left' | 'right', visible: typeof leftVisible) => {
    const findMap = side === 'left' ? findResult?.leftByLine : findResult?.rightByLine
    return visible.items.map((item) => {
      if (item.kind === 'note') {
        if (!renderNote) return null
        return (
          <SplitNoteHost
            key={item.key}
            noteKey={item.noteKey}
            y={item.y}
            onMeasure={handleMeasureNote}
          >
            {renderNote(item.noteKey)}
          </SplitNoteHost>
        )
      }
      if (item.kind === 'fold') {
        const foldSeg = layout.segments.find(
          (seg) => seg.kind === 'fold' && seg.key === item.foldKey,
        )
        const foldSelected =
          foldSeg?.kind === 'fold' ? foldInSplitSelection(textSelection, side, foldSeg) : false
        const label =
          item.foldCount > 0
            ? t('diff.unmodified', { count: item.foldCount })
            : t('diff.moreUnmodified')
        if (item.expandable) {
          return (
            <button
              key={item.key}
              type="button"
              className="ksd__fold"
              data-in-selection={foldSelected ? '' : undefined}
              style={{ top: item.y }}
              aria-hidden={side === 'right' || undefined}
              tabIndex={side === 'right' ? -1 : undefined}
              onClick={() => expandFold(item.foldKey)}
            >
              {side === 'left' && (
                <>
                  <PaneIcon icon={ArrowRight01Icon} size={11} />
                  <span>{label}</span>
                </>
              )}
            </button>
          )
        }
        return (
          <div
            key={item.key}
            className="ksd__fold"
            data-in-selection={foldSelected ? '' : undefined}
            style={{ top: item.y }}
            aria-hidden={side === 'right' || undefined}
          >
            {side === 'left' && <span>{label}</span>}
          </div>
        )
      }

      const wordHighlights =
        item.changeIndex !== null ? (visibleWordHighlights.get(item.changeIndex) ?? null) : null
      const wordRanges = wordHighlights
        ? (side === 'left' ? wordHighlights.left : wordHighlights.right).get(item.lineIndex)
        : undefined
      const findSpans = findMap?.get(item.lineIndex)
      const tokens = highlights.getLine(side, item.lineIndex)
      const rowSelected = isLineSelected(selected, side, item.lineNumber)
      const textSelRange = splitSelectionRangeForLine(
        textSelection,
        side,
        item.lineNumber,
        item.text.length,
      )
      const lineType =
        item.changeKind === null
          ? 'context'
          : side === 'left'
            ? 'change-deletion'
            : 'change-addition'

      return (
        <div
          key={item.key}
          className="ksd__row"
          style={{ top: item.y }}
          data-split-row=""
          data-line={item.lineNumber}
          data-line-index={item.lineIndex}
          data-line-type={lineType}
          data-change={item.changeKind ?? undefined}
          data-selected-line={rowSelected ? '' : undefined}
          data-text-selected={textSelRange ? '' : undefined}
          onClick={() => {
            if (item.changeIndex === null) return
            if (!isSplitSelectionCollapsed(textSelectionRef.current)) return
            onSelectChange(item.changeIndex)
          }}
        >
          <span className="ksd__code">
            {renderCodeLine(
              item.text,
              tokens,
              wordRanges,
              findSpans,
              activeMatchIndex,
              textSelRange,
            )}
          </span>
        </div>
      )
    })
  }

  const renderSideNumbers = (side: 'left' | 'right', visible: typeof leftVisible) => {
    const wide = side === 'left' ? wideLeftNums : wideRightNums
    return visible.items.map((item) => {
      if (item.kind === 'note') return null
      if (item.kind === 'fold') {
        return <div key={item.key} className="ksd__num ksd__num--fold" style={{ top: item.y }} />
      }
      const rowSelected = isLineSelected(selected, side, item.lineNumber)
      return (
        <div
          key={item.key}
          className="ksd__num"
          style={{ top: item.y }}
          data-change={item.changeKind ?? undefined}
          data-selected-line={rowSelected ? '' : undefined}
          data-wide-num={wide ? '' : undefined}
          onPointerDown={(event) => onNumberPointerDown(side, item.lineNumber, event)}
          onPointerEnter={() => onNumberPointerEnter(side, item.lineNumber)}
        >
          {item.lineNumber}
        </div>
      )
    })
  }

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={t('diff.splitRegion')}
      data-split-diff=""
      className="ksd"
    >
      <span ref={probeRef} className="ksd__probe" aria-hidden />
      {commitHeader && (
        <div className="ksd__head" data-split-commit-header="">
          <div className="ksd__head-side">
            <PaneIcon icon={SquareLock02Icon} size={13} />
            {commitHeader.leftHash && (
              <span className="ksd__head-hash">{commitHeader.leftHash.slice(0, 7)}</span>
            )}
            {commitHeader.leftLabel && (
              <span className="ksd__head-text" title={commitHeader.leftLabel}>
                {commitHeader.leftLabel}
              </span>
            )}
          </div>
          <div className="ksd__head-mid" aria-hidden />
          <div className="ksd__head-side">
            <PaneIcon icon={SquareLock02Icon} size={13} />
            {commitHeader.rightHash && (
              <span className="ksd__head-hash ksd__head-hash--new">
                {commitHeader.rightHash.slice(0, 7)}
              </span>
            )}
            {commitHeader.rightLabel && (
              <span className="ksd__head-text" title={commitHeader.rightLabel}>
                {commitHeader.rightLabel}
              </span>
            )}
          </div>
          <div className="ksd__head-rail" aria-hidden />
        </div>
      )}

      {/* Ordered accessible summary of every change in the file, each named by kind and line(s). */}
      {layout.changes.length > 0 && (
        <ol className="sr-only" aria-label={t('diff.changesList')}>
          {layout.changes.map((seg) => (
            <li key={seg.changeIndex}>
              <button type="button" onClick={() => onSelectChange(seg.changeIndex)}>
                {describeChange(seg)}
              </button>
            </li>
          ))}
        </ol>
      )}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {activeChangeSeg
          ? t('diff.activeChangeAnnouncement', {
              current: activeChangeSeg.changeIndex + 1,
              total: layout.changes.length,
              summary: describeChange(activeChangeSeg),
            })
          : ''}
      </div>

      <div className="ksd__body">
        <div
          ref={scrollerRef}
          tabIndex={-1}
          data-selectable=""
          data-diff-scroller=""
          className="ksd__viewport"
          onCopy={onCopy}
          onKeyDown={onKeyDown}
          onPointerMove={onViewportPointerMove}
          onPointerLeave={onViewportPointerLeave}
        >
          <div className="ksd__spacer" style={{ height: spacerHeight }}>
            <div ref={stickyRef} className="ksd__sticky" style={{ height: viewportSize.height }}>
              <div
                ref={leftPaneRef}
                className="ksd__pane"
                data-side="left"
                onPointerDown={(event) => onPanePointerDown('left', event)}
              >
                <div ref={leftLayerRef} className="ksd__layer">
                  {renderSideRows('left', leftVisible)}
                  {leftVisible.markers.map((mk) => (
                    <div
                      key={mk.key}
                      className="ksd__marker"
                      data-change={mk.changeKind}
                      style={{ top: mk.y - 0.75 }}
                    />
                  ))}
                  {activeChangeSeg && activeChangeSeg.hl > 0 && (
                    <div
                      className="ksd__frame"
                      data-change={activeChangeSeg.changeKind}
                      style={{ top: activeChangeSeg.yl - 0.5, height: activeChangeSeg.hl + 1 }}
                    />
                  )}
                </div>
              </div>

              <div className="ksd__gutter">
                <svg ref={svgRef} className="ksd__ribbons" aria-hidden />
                <div ref={leftNumsRef} className="ksd__nums" data-side="left" aria-hidden>
                  {renderSideNumbers('left', leftVisible)}
                </div>
                <div ref={rightNumsRef} className="ksd__nums" data-side="right" aria-hidden>
                  {renderSideNumbers('right', rightVisible)}
                </div>
                <SplitGutterActions
                  actionsRef={actionsRef}
                  visibleChanges={visibleChanges}
                  revert={revert}
                  partial={partial}
                  onRevertClick={onRevertButtonClick}
                  onTogglePartial={onTogglePartialClick}
                />
              </div>

              <div
                ref={rightPaneRef}
                className="ksd__pane"
                data-side="right"
                onPointerDown={(event) => onPanePointerDown('right', event)}
              >
                <div ref={rightLayerRef} className="ksd__layer">
                  {renderSideRows('right', rightVisible)}
                  {rightVisible.markers.map((mk) => (
                    <div
                      key={mk.key}
                      className="ksd__marker"
                      data-change={mk.changeKind}
                      style={{ top: mk.y - 0.75 }}
                    />
                  ))}
                  {activeChangeSeg && activeChangeSeg.hr > 0 && (
                    <div
                      className="ksd__frame"
                      data-change={activeChangeSeg.changeKind}
                      style={{ top: activeChangeSeg.yr - 0.5, height: activeChangeSeg.hr + 1 }}
                    />
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
        {overview(layout, spacerHeight)}
      </div>

      {maxScrollX > 0 && (
        <div
          ref={xbarRef}
          aria-hidden
          className="ksd__xbar"
          onScroll={(event) => {
            const next = Math.max(0, Math.min(maxScrollX, event.currentTarget.scrollLeft))
            if (next !== scrollXRef.current) pendingFindMatchRef.current = null
            scrollXRef.current = next
            stickyRef.current?.style.setProperty('--ksd-sx', `${-next}px`)
          }}
        >
          <div className="ksd__xbar-inner" style={{ width: viewportSize.rootWidth + maxScrollX }} />
        </div>
      )}
    </div>
  )
}

export const SplitDiff = memo(SplitDiffImpl)
