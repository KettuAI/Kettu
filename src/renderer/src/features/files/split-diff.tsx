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
  buildRibbonGeometry,
  buildSplitLayout,
  computeChangeWordHighlights,
  computeScrollOffsets,
  DEFAULT_SPLIT_METRICS,
  findNextChangeFromScroll,
  scrollTopForChange,
  scrollTopForSegmentLine,
  scrollTopForSideLine,
  searchSplitDiff,
  stripLineEol,
  visibleRibbonBounds,
  visibleSegmentBounds,
  splitLineSpans,
  type ChangeWordHighlights,
  type ColRange,
  type HighlightToken,
  type SplitChangeKind,
  type SplitChangeSegment,
  type SplitDiffLayout,
  type SplitFindLineSpan,
  type SplitFindMatch,
  type SplitLineAnnotation,
} from '@shared/split-diff'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { isMod } from '@renderer/lib/platform'
import { useSplitDiffHighlights, type LineRangeWindow } from './split-diff-highlight'
import './split-diff.css'

const SVG_NS = 'http://www.w3.org/2000/svg'
const OVERSCAN_PX = 420
const RECENTER_MARGIN_PX = 160
const RIBBON_MARGIN_PX = 60

export interface SplitDiffCommitHeader {
  parent: string | null
  ref: string
  subject: string | null
}

export interface SplitDiffNoteSpec {
  key: string
  side: 'left' | 'right'
  lineNumber: number
  /** Initial height estimate before ResizeObserver measures the rendered block. */
  initialHeight: number
}

export interface SplitDiffHandle {
  scrollToChange: (index: number) => void
  scrollToLine: (side: 'left' | 'right', lineNumber: number) => void
  nextChangeFromScroll: (direction: 1 | -1) => number
  scrollToMatchIndex: (index: number) => void
  expandFold: (key: string) => void
}

interface MeasuredMetrics {
  rowHeight: number
  foldHeight: number
  padTop: number
  padBottom: number
  gutterWidth: number
  numberWidth: number
  charWidth: number
}

const DEFAULT_MEASURED: MeasuredMetrics = {
  rowHeight: DEFAULT_SPLIT_METRICS.rowHeight,
  foldHeight: DEFAULT_SPLIT_METRICS.foldHeight,
  padTop: DEFAULT_SPLIT_METRICS.padTop,
  padBottom: DEFAULT_SPLIT_METRICS.padBottom,
  gutterWidth: DEFAULT_SPLIT_METRICS.gutterWidth,
  numberWidth: DEFAULT_SPLIT_METRICS.numberWidth,
  charWidth: 7.25,
}

interface VirtualRowItem {
  kind: 'line' | 'fold' | 'note'
  key: string
  y: number
  /** 0-based index into oldLines or newLines (only when kind === 'line'). */
  lineIndex: number
  /** 1-based line number in the file (only when kind === 'line'). */
  lineNumber: number
  text: string
  changeKind: SplitChangeKind | null
  changeIndex: number | null
  /** Only when kind === 'fold'. */
  foldKey: string
  foldCount: number
  expandable: boolean
  /** Only when kind === 'note'. */
  noteKey: string
}

function measureMetrics(root: HTMLElement): MeasuredMetrics {
  const style = getComputedStyle(root)
  const uiScale = parseFloat(style.getPropertyValue('--ui-scale')) || 1
  const codeSize = parseFloat(style.getPropertyValue('--code-size')) || 12
  const rowHeight = Math.max(
    14,
    Math.round(parseFloat(style.getPropertyValue('--code-line-height')) || 20),
  )
  const foldHeight = Math.max(18, Math.round(24 * uiScale))
  const padTop = Math.round(8 * uiScale)
  const padBottom = Math.round(8 * uiScale)
  const gutterWidth = Math.round(112 * uiScale)
  const numberWidth = Math.round(36 * uiScale)
  // Monospace JetBrains Mono glyph advance is ~0.602em; add a small buffer for wide glyphs.
  const charWidth = codeSize * 0.62
  return { rowHeight, foldHeight, padTop, padBottom, gutterWidth, numberWidth, charWidth }
}

function sameMetrics(a: MeasuredMetrics, b: MeasuredMetrics): boolean {
  return (
    a.rowHeight === b.rowHeight &&
    a.foldHeight === b.foldHeight &&
    a.padTop === b.padTop &&
    a.padBottom === b.padBottom &&
    a.gutterWidth === b.gutterWidth &&
    a.numberWidth === b.numberWidth &&
    Math.abs(a.charWidth - b.charWidth) < 0.05
  )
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

function collectVisibleRows(
  layout: SplitDiffLayout,
  side: 'left' | 'right',
  lines: readonly string[],
  offset: number,
  viewportHeight: number,
): {
  items: VirtualRowItem[]
  markers: { y: number; changeKind: SplitChangeKind; key: string }[]
  range: LineRangeWindow
} {
  const bounds = visibleSegmentBounds(layout, side, offset, viewportHeight, OVERSCAN_PX)
  if (!bounds) {
    return { items: [], markers: [], range: { start: 0, end: 0 } }
  }
  const minY = offset - OVERSCAN_PX
  const maxY = offset + viewportHeight + OVERSCAN_PX
  const items: VirtualRowItem[] = []
  const markers: { y: number; changeKind: SplitChangeKind; key: string }[] = []
  let firstLine = Infinity
  let lastLine = -1

  for (let segIdx = bounds[0]; segIdx <= bounds[1]; segIdx++) {
    const seg = layout.segments[segIdx]!
    const segY = side === 'left' ? seg.yl : seg.yr

    if (seg.kind === 'note') {
      if (seg.side === side) {
        items.push({
          kind: 'note',
          key: `${side}:note:${seg.key}`,
          y: segY,
          lineIndex: -1,
          lineNumber: seg.lineNumber,
          text: '',
          changeKind: null,
          changeIndex: null,
          foldKey: '',
          foldCount: 0,
          expandable: false,
          noteKey: seg.key,
        })
      }
      continue
    }

    if (seg.kind === 'fold') {
      items.push({
        kind: 'fold',
        key: `${side}:fold:${seg.key}`,
        y: segY,
        lineIndex: -1,
        lineNumber: 0,
        text: '',
        changeKind: null,
        changeIndex: null,
        foldKey: seg.key,
        foldCount: seg.count,
        expandable: seg.expandable,
        noteKey: '',
      })
      continue
    }

    if (seg.kind === 'same') {
      const startK = Math.max(0, Math.floor((minY - segY) / layout.rowHeight))
      const endK = Math.min(seg.count - 1, Math.ceil((maxY - segY) / layout.rowHeight))
      const baseIndex = side === 'left' ? seg.oldIndex : seg.newIndex
      const baseLine = side === 'left' ? seg.oldLine : seg.newLine
      for (let k = startK; k <= endK; k++) {
        const lineIndex = baseIndex + k
        if (lineIndex < firstLine) firstLine = lineIndex
        if (lineIndex > lastLine) lastLine = lineIndex
        items.push({
          kind: 'line',
          key: `${side}:L${baseLine + k}`,
          y: segY + k * layout.rowHeight,
          lineIndex,
          lineNumber: baseLine + k,
          text: stripLineEol(lines[lineIndex] ?? ''),
          changeKind: null,
          changeIndex: null,
          foldKey: '',
          foldCount: 0,
          expandable: false,
          noteKey: '',
        })
      }
      continue
    }

    // Change segment
    const count = side === 'left' ? seg.oldCount : seg.newCount
    if (count === 0) {
      markers.push({
        y: segY,
        changeKind: seg.changeKind,
        key: `${side}:mk:${seg.changeIndex}`,
      })
      continue
    }
    const baseIndex = side === 'left' ? seg.oldIndex : seg.newIndex
    const baseLine = side === 'left' ? seg.oldLine : seg.newLine
    const sideNotes = seg.notes?.filter((note) => note.side === side)
    if (sideNotes && sideNotes.length > 0) {
      let extra = 0
      let noteIdx = 0
      for (let k = 0; k < count; k++) {
        const y = segY + k * layout.rowHeight + extra
        if (y + layout.rowHeight >= minY && y <= maxY) {
          const lineIndex = baseIndex + k
          if (lineIndex < firstLine) firstLine = lineIndex
          if (lineIndex > lastLine) lastLine = lineIndex
          items.push({
            kind: 'line',
            key: `${side}:L${baseLine + k}`,
            y,
            lineIndex,
            lineNumber: baseLine + k,
            text: stripLineEol(lines[lineIndex] ?? ''),
            changeKind: seg.changeKind,
            changeIndex: seg.changeIndex,
            foldKey: '',
            foldCount: 0,
            expandable: false,
            noteKey: '',
          })
        }
        while (noteIdx < sideNotes.length && sideNotes[noteIdx]!.afterOffset === k) {
          const note = sideNotes[noteIdx]!
          if (note.y + note.height >= minY && note.y <= maxY) {
            items.push({
              kind: 'note',
              key: `${side}:note:${note.key}`,
              y: note.y,
              lineIndex: -1,
              lineNumber: note.lineNumber,
              text: '',
              changeKind: null,
              changeIndex: null,
              foldKey: '',
              foldCount: 0,
              expandable: false,
              noteKey: note.key,
            })
          }
          extra += note.height
          noteIdx++
        }
      }
      continue
    }
    const startK = Math.max(0, Math.floor((minY - segY) / layout.rowHeight))
    const endK = Math.min(count - 1, Math.ceil((maxY - segY) / layout.rowHeight))
    for (let k = startK; k <= endK; k++) {
      const lineIndex = baseIndex + k
      if (lineIndex < firstLine) firstLine = lineIndex
      if (lineIndex > lastLine) lastLine = lineIndex
      items.push({
        kind: 'line',
        key: `${side}:L${baseLine + k}`,
        y: segY + k * layout.rowHeight,
        lineIndex,
        lineNumber: baseLine + k,
        text: stripLineEol(lines[lineIndex] ?? ''),
        changeKind: seg.changeKind,
        changeIndex: seg.changeIndex,
        foldKey: '',
        foldCount: 0,
        expandable: false,
        noteKey: '',
      })
    }
  }

  return {
    items,
    markers,
    range: firstLine <= lastLine ? { start: firstLine, end: lastLine } : { start: 0, end: 0 },
  }
}

/**
 * Redraws only the visible SVG ribbons directly on pooled `<path>` nodes so vertical scrolling
 * causes zero React re-renders and zero DOM layout work.
 */
function paintSvgRibbons(
  svg: SVGSVGElement | null,
  pool: SVGPathElement[],
  layout: SplitDiffLayout,
  offsetLeft: number,
  offsetRight: number,
  viewportHeight: number,
  gutterWidth: number,
  numberWidth: number,
  currentChange: number | null,
): void {
  if (!svg) return
  let used = 0
  const emit = (className: string, kind: string, d: string) => {
    let path = pool[used]
    if (!path) {
      path = document.createElementNS(SVG_NS, 'path')
      svg.appendChild(path)
      pool.push(path)
    }
    if (path.style.display === 'none') path.style.display = ''
    if (path.getAttribute('class') !== className) path.setAttribute('class', className)
    if (path.dataset.kind !== kind) path.dataset.kind = kind
    path.setAttribute('d', d)
    used++
  }

  const bounds = visibleRibbonBounds(
    layout,
    offsetLeft,
    offsetRight,
    viewportHeight,
    RIBBON_MARGIN_PX,
  )
  if (bounds) {
    // Draw fold & change fills first, then caps, then the active change's outline on top.
    let activeGeom: { kind: SplitChangeKind; top: string; bottom: string } | null = null
    for (let i = bounds[0]; i <= bounds[1]; i++) {
      const seg = layout.segments[i]!
      if (seg.kind === 'same' || seg.kind === 'note') continue
      const geom = buildRibbonGeometry(seg, offsetLeft, offsetRight, gutterWidth, numberWidth)
      if (seg.kind === 'fold') {
        emit('ksd__ribbon', 'fold', geom.fillPath)
        continue
      }
      emit('ksd__ribbon', seg.changeKind, geom.fillPath)
      if (geom.leftCapPath) emit('ksd__cap', seg.changeKind, geom.leftCapPath)
      if (geom.rightCapPath) emit('ksd__cap', seg.changeKind, geom.rightCapPath)
      if (seg.changeIndex === currentChange) {
        activeGeom = {
          kind: seg.changeKind,
          top: geom.topOutlinePath,
          bottom: geom.bottomOutlinePath,
        }
      }
    }
    if (activeGeom) {
      emit('ksd__outline', activeGeom.kind, activeGeom.top)
      emit('ksd__outline', activeGeom.kind, activeGeom.bottom)
    }
  }

  for (let i = used; i < pool.length; i++) {
    const path = pool[i]!
    if (path.style.display !== 'none') path.style.display = 'none'
  }
}

function renderCodeLine(
  text: string,
  tokens: readonly HighlightToken[] | null,
  wordRanges: readonly ColRange[] | undefined,
  findSpans: readonly SplitFindLineSpan[] | undefined,
  activeMatchIndex: number,
): ReactNode {
  if (text.length === 0) return null
  const baseTokens: readonly HighlightToken[] =
    tokens && tokens.length > 0 ? tokens : [{ content: text }]
  const spans = splitLineSpans(baseTokens, wordRanges, findSpans, activeMatchIndex)
  return spans.map((span, idx) => {
    const className =
      span.find === 'current'
        ? span.word
          ? 'ksd__word ksd__find ksd__find--cur'
          : 'ksd__find ksd__find--cur'
        : span.find === 'match'
          ? span.word
            ? 'ksd__word ksd__find'
            : 'ksd__find'
          : span.word
            ? 'ksd__word'
            : undefined
    const style =
      span.color || span.fontStyle || span.fontWeight
        ? {
            ...(span.color ? { color: span.color } : {}),
            ...(span.fontStyle ? { fontStyle: span.fontStyle } : {}),
            ...(span.fontWeight ? { fontWeight: span.fontWeight } : {}),
          }
        : undefined
    if (!className && !style) return span.text
    return (
      <span key={idx} className={className} style={style}>
        {span.text}
      </span>
    )
  })
}

/** Extracts selected plain text strictly from `pane`, skipping fold bars and opposite-side nodes. */
function extractOneSideCopyText(selection: Selection, pane: HTMLElement): string | null {
  if (selection.rangeCount === 0 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const rows = Array.from(pane.querySelectorAll<HTMLElement>('.ksd__row'))
  const lines: string[] = []

  for (const row of rows) {
    if (!range.intersectsNode(row)) continue
    const code = row.querySelector<HTMLElement>('.ksd__code')
    if (!code) {
      lines.push('')
      continue
    }
    const rowRange = document.createRange()
    rowRange.selectNodeContents(code)
    if (
      range.compareBoundaryPoints(Range.START_TO_END, rowRange) <= 0 ||
      range.compareBoundaryPoints(Range.END_TO_START, rowRange) >= 0
    ) {
      if (code.textContent !== '') continue
    }
    if (range.compareBoundaryPoints(Range.START_TO_START, rowRange) > 0) {
      rowRange.setStart(range.startContainer, range.startOffset)
    }
    if (range.compareBoundaryPoints(Range.END_TO_END, rowRange) < 0) {
      rowRange.setEnd(range.endContainer, range.endOffset)
    }
    lines.push(rowRange.toString())
  }
  return lines.length > 0 ? lines.join('\n') : null
}

const wordDiffCacheByFile = new WeakMap<
  FileDiffMetadata,
  Map<number, ChangeWordHighlights | null>
>()

function getCachedWordHighlights(
  fileDiff: FileDiffMetadata,
  oldLines: readonly string[],
  newLines: readonly string[],
  change: SplitChangeSegment,
): ChangeWordHighlights | null {
  if (change.changeKind !== 'mod') return null
  let cache = wordDiffCacheByFile.get(fileDiff)
  if (!cache) {
    cache = new Map()
    wordDiffCacheByFile.set(fileDiff, cache)
  }
  if (cache.has(change.changeIndex)) return cache.get(change.changeIndex) ?? null
  const result = computeChangeWordHighlights(oldLines, newLines, change)
  cache.set(change.changeIndex, result)
  return result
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
  findQuery,
  activeMatchIndex,
  onFindSummary,
  controllerRef,
  scrollerRef,
  overview,
  notes,
  renderNote,
  bottomPadding = 36,
}: {
  fileDiff: FileDiffMetadata
  path: string
  commitHeader: SplitDiffCommitHeader | null
  currentChange: number | null
  onSelectChange: (index: number) => void
  onScrollAway: (scrollTop: number) => void
  selected: SelectedLineRange | null
  onSelect: (range: SelectedLineRange | null) => void
  findQuery: string
  activeMatchIndex: number
  onFindSummary: (summary: { total: number; capped: boolean }) => void
  controllerRef: RefObject<SplitDiffHandle | null>
  scrollerRef: RefObject<HTMLDivElement | null>
  /** Overview distribution strip rendered beside the scroller. */
  overview: ReactNode
  /** Inline review discussions anchored beneath lines of either side. */
  notes?: readonly SplitDiffNoteSpec[]
  renderNote?: (key: string) => ReactNode
  /** Extra space below the last line so floating bars never cover it. */
  bottomPadding?: number
}) {
  const { t } = useTranslation('files')
  const rootRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef<HTMLDivElement>(null)
  const leftPaneRef = useRef<HTMLDivElement>(null)
  const rightPaneRef = useRef<HTMLDivElement>(null)
  const leftLayerRef = useRef<HTMLDivElement>(null)
  const rightLayerRef = useRef<HTMLDivElement>(null)
  const leftNumsRef = useRef<HTMLDivElement>(null)
  const rightNumsRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const pathPoolRef = useRef<SVGPathElement[]>([])
  const xbarRef = useRef<HTMLDivElement>(null)

  const [metrics, setMetrics] = useState<MeasuredMetrics>(DEFAULT_MEASURED)
  const [viewportSize, setViewportSize] = useState({ height: 600, paneWidth: 400 })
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
  const currentChangeRef = useRef(currentChange)
  const activeSideRef = useRef<'left' | 'right'>('right')
  const lineDragRef = useRef<{ side: 'left' | 'right'; anchor: number } | null>(null)
  const windowOffsetsRef = useRef(windowOffsets)
  const viewportHeightRef = useRef(viewportSize.height)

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

  // Estimate horizontal overflow width once per file load so shared horizontal scroll works
  // smoothly without reading layout during vertical scroll.
  const maxLineChars = useMemo(() => {
    let max = 0
    for (let i = 0; i < oldLines.length; i++) {
      const len = stripLineEol(oldLines[i]!).length
      if (len > max) max = len
    }
    for (let i = 0; i < newLines.length; i++) {
      const len = stripLineEol(newLines[i]!).length
      if (len > max) max = len
    }
    return max
  }, [oldLines, newLines])

  const contentWidthPx = Math.ceil(maxLineChars * metrics.charWidth + 32)
  const maxScrollX = Math.max(0, contentWidthPx - viewportSize.paneWidth)
  const maxScrollXRef = useRef(maxScrollX)

  const findResult = useMemo(
    () => (findQuery.length > 0 ? searchSplitDiff(layout, oldLines, newLines, findQuery) : null),
    [findQuery, layout, newLines, oldLines],
  )
  const findResultRef = useRef(findResult)

  // Keep latest values in refs inside layout effects so imperative scroll/wheel handlers read
  // fresh state without mutating refs during render.
  useLayoutEffect(() => {
    currentChangeRef.current = currentChange
    windowOffsetsRef.current = windowOffsets
    viewportHeightRef.current = viewportSize.height
    layoutRef.current = layout
    metricsRef.current = metrics
    maxScrollXRef.current = maxScrollX
    findResultRef.current = findResult
  })

  const paintScroll = useCallback((scrollTop: number, allowRecenter: boolean) => {
    const curLayout = layoutRef.current
    const curMetrics = metricsRef.current
    const vHeight = viewportHeightRef.current
    const { offsetLeft, offsetRight } = computeScrollOffsets(curLayout, scrollTop, vHeight)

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
    )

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
  }, [])

  // Measure viewport & CSS scale metrics via ResizeObserver (never inside scroll handler).
  useLayoutEffect(() => {
    const root = rootRef.current
    const viewport = scrollerRef.current
    if (!root || !viewport) return
    const updateSize = () => {
      const nextMetrics = measureMetrics(root)
      setMetrics((prev) => (sameMetrics(prev, nextMetrics) ? prev : nextMetrics))
      const height = Math.max(1, viewport.clientHeight)
      const paneWidth = Math.max(
        1,
        Math.floor((viewport.clientWidth - nextMetrics.gutterWidth) / 2),
      )
      setViewportSize((prev) =>
        prev.height === height && prev.paneWidth === paneWidth ? prev : { height, paneWidth },
      )
    }
    updateSize()
    const observer = new ResizeObserver(updateSize)
    observer.observe(viewport)
    return () => observer.disconnect()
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
  }, [layout, viewportSize.height, currentChange, metrics, paintScroll, scrollerRef])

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
        scrollXRef.current = next
        stickyRef.current?.style.setProperty('--ksd-sx', `${-next}px`)
        if (xbarRef.current) xbarRef.current.scrollLeft = next
      }
    }
    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', onWheel)
  }, [scrollerRef])

  // End line-number drag cleanly on pointerup anywhere in the window.
  useEffect(() => {
    const stopDrag = () => {
      lineDragRef.current = null
    }
    window.addEventListener('pointerup', stopDrag)
    return () => window.removeEventListener('pointerup', stopDrag)
  }, [])

  const expandFold = useCallback((key: string) => {
    setExpandedFolds((prev) => {
      if (prev.has(key)) return prev
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }, [])

  const scrollToMatch = useCallback(
    (match: SplitFindMatch) => {
      const viewport = scrollerRef.current
      if (!viewport) return
      if (match.foldKey) {
        expandFold(match.foldKey)
        requestAnimationFrame(() => {
          const curLayout = layoutRef.current
          const segIdx = curLayout.segments.findIndex(
            (seg) =>
              seg.kind === 'same' &&
              match.newIndex >= seg.newIndex &&
              match.newIndex < seg.newIndex + seg.count,
          )
          if (segIdx < 0) return
          const seg = curLayout.segments[segIdx]!
          const lineOff = seg.kind === 'same' ? match.newIndex - seg.newIndex : 0
          const target = scrollTopForSegmentLine(
            curLayout,
            segIdx,
            lineOff,
            viewportHeightRef.current,
          )
          viewport.scrollTop = target
          paintScroll(target, true)
        })
        return
      }
      const target = scrollTopForSegmentLine(
        layoutRef.current,
        match.segIndex,
        match.lineOffset,
        viewportHeightRef.current,
      )
      viewport.scrollTop = target
      paintScroll(target, true)
    },
    [expandFold, paintScroll, scrollerRef],
  )

  const prevQueryRef = useRef('')
  useEffect(() => {
    const total = findResult?.matches.length ?? 0
    const capped = findResult?.capped ?? false
    onFindSummary({ total, capped })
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
        const target = scrollTopForChange(layoutRef.current, index, viewportHeightRef.current)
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
          viewportHeightRef.current,
          direction,
        )
      },
      scrollToMatchIndex: (index: number) => {
        const match = findResultRef.current?.matches[index]
        if (match) scrollToMatch(match)
      },
      expandFold,
    }),
    [expandFold, paintScroll, scrollToMatch, scrollerRef],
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

  const onPanePointerDown = useCallback((side: 'left' | 'right') => {
    activeSideRef.current = side
    if (stickyRef.current) stickyRef.current.dataset.selecting = side
  }, [])

  const onNumberPointerDown = useCallback(
    (side: 'left' | 'right', lineNumber: number, event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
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
    [onSelect, scrollerRef, selected],
  )

  const onNumberPointerEnter = useCallback(
    (side: 'left' | 'right', lineNumber: number) => {
      const drag = lineDragRef.current
      if (!drag || drag.side !== side) return
      const lineSide = side === 'left' ? 'deletions' : 'additions'
      onSelect({ start: drag.anchor, end: lineNumber, side: lineSide, endSide: lineSide })
    },
    [onSelect],
  )

  const onCopy = useCallback((event: ClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed) return
    const anchor = selection.anchorNode
    const anchorEl = anchor instanceof Element ? anchor : anchor?.parentElement
    if (anchorEl?.closest('.ksd__note')) return
    const pane =
      anchorEl?.closest<HTMLElement>('.ksd__pane') ??
      (activeSideRef.current === 'left' ? leftPaneRef.current : rightPaneRef.current)
    if (!pane) return
    const text = extractOneSideCopyText(selection, pane)
    if (text === null) return
    event.preventDefault()
    event.clipboardData.setData('text/plain', text)
  }, [])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.target instanceof Element && event.target.closest('textarea, input, .ksd__note')) {
      return
    }
    if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a') {
      const layer = activeSideRef.current === 'left' ? leftLayerRef.current : rightLayerRef.current
      if (!layer) return
      event.preventDefault()
      if (stickyRef.current) stickyRef.current.dataset.selecting = activeSideRef.current
      const range = document.createRange()
      range.selectNodeContents(layer)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  }, [])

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
          data-line-type={lineType}
          data-change={item.changeKind ?? undefined}
          data-selected-line={rowSelected ? '' : undefined}
          onClick={() => {
            if (item.changeIndex === null) return
            const sel = window.getSelection()
            if (sel && !sel.isCollapsed) return
            onSelectChange(item.changeIndex)
          }}
        >
          <span className="ksd__code">
            {renderCodeLine(item.text, tokens, wordRanges, findSpans, activeMatchIndex)}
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
      {commitHeader && (
        <div className="ksd__head" data-split-commit-header="">
          <div className="ksd__head-side">
            <PaneIcon icon={SquareLock02Icon} size={13} />
            {commitHeader.parent && (
              <span className="ksd__head-hash">{commitHeader.parent.slice(0, 7)}</span>
            )}
            <span className="ksd__head-text">{t('diff.parentCommit')}</span>
          </div>
          <div className="ksd__head-mid" aria-hidden />
          <div className="ksd__head-side">
            <PaneIcon icon={SquareLock02Icon} size={13} />
            <span className="ksd__head-hash ksd__head-hash--new">
              {commitHeader.ref.slice(0, 7)}
            </span>
            {commitHeader.subject && (
              <span className="ksd__head-text" title={commitHeader.subject}>
                {commitHeader.subject}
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
        >
          <div className="ksd__spacer" style={{ height: spacerHeight }}>
            <div ref={stickyRef} className="ksd__sticky" style={{ height: viewportSize.height }}>
              <div
                ref={leftPaneRef}
                className="ksd__pane"
                data-side="left"
                onPointerDown={() => onPanePointerDown('left')}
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

              <div className="ksd__gutter" aria-hidden>
                <svg ref={svgRef} className="ksd__ribbons" />
                <div ref={leftNumsRef} className="ksd__nums" data-side="left">
                  {renderSideNumbers('left', leftVisible)}
                </div>
                <div ref={rightNumsRef} className="ksd__nums" data-side="right">
                  {renderSideNumbers('right', rightVisible)}
                </div>
                <div className="ksd__actions" data-split-gutter-actions="" />
              </div>

              <div
                ref={rightPaneRef}
                className="ksd__pane"
                data-side="right"
                onPointerDown={() => onPanePointerDown('right')}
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
        {overview}
      </div>

      {maxScrollX > 0 && (
        <div
          ref={xbarRef}
          aria-hidden
          className="ksd__xbar"
          onScroll={(event) => {
            const next = Math.max(0, Math.min(maxScrollX, event.currentTarget.scrollLeft))
            scrollXRef.current = next
            stickyRef.current?.style.setProperty('--ksd-sx', `${-next}px`)
          }}
        >
          <div className="ksd__xbar-inner" style={{ width: viewportSize.paneWidth + maxScrollX }} />
        </div>
      )}
    </div>
  )
}

export const SplitDiff = memo(SplitDiffImpl)
