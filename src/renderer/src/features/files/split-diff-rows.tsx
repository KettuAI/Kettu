// Virtualized row collection, SVG ribbon painting, syntax/selection line rendering, and inline
// note measurement for the side-by-side diff view.

import type { ReactNode } from 'react'
import type { FileDiffMetadata } from '@pierre/diffs'
import {
  buildRibbonGeometry,
  computeChangeWordHighlights,
  splitLineSpans,
  stripLineEol,
  visibleRibbonBounds,
  visibleSegmentBounds,
  type ChangeWordHighlights,
  type ColRange,
  type HighlightToken,
  type SplitChangeKind,
  type SplitChangeSegment,
  type SplitDiffLayout,
  type SplitFindLineSpan,
} from '@shared/split-diff'
import {
  applySplitSelectionSpans,
  type SplitLineSelectionRange,
} from '@shared/split-diff-selection'
import type { LineRangeWindow } from './split-diff-highlight'

const SVG_NS = 'http://www.w3.org/2000/svg'
export const OVERSCAN_PX = 420
export const RIBBON_MARGIN_PX = 60

export interface SplitDiffNoteSpec {
  key: string
  side: 'left' | 'right'
  lineNumber: number
  /** Initial height estimate before ResizeObserver measures the rendered block. */
  initialHeight: number
}

export interface VirtualRowItem {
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

export function collectVisibleRows(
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
export function paintSvgRibbons(
  svg: SVGSVGElement | null,
  pool: SVGPathElement[],
  layout: SplitDiffLayout,
  offsetLeft: number,
  offsetRight: number,
  viewportHeight: number,
  gutterWidth: number,
  numberWidth: number,
  currentChange: number | null,
  excluded: ReadonlySet<number> | null = null,
): void {
  if (!svg) return
  let used = 0
  const emit = (className: string, kind: string, d: string, isExcluded = false) => {
    let path = pool[used]
    if (!path) {
      path = document.createElementNS(SVG_NS, 'path')
      svg.appendChild(path)
      pool.push(path)
    }
    if (path.style.display === 'none') path.style.display = ''
    if (path.getAttribute('class') !== className) path.setAttribute('class', className)
    if (path.dataset.kind !== kind) path.dataset.kind = kind
    path.toggleAttribute('data-excluded', isExcluded)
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
    let activeGeom: { kind: SplitChangeKind; top: string; bottom: string } | null = null
    for (let i = bounds[0]; i <= bounds[1]; i++) {
      const seg = layout.segments[i]!
      if (seg.kind === 'same' || seg.kind === 'note') continue
      const geom = buildRibbonGeometry(seg, offsetLeft, offsetRight, gutterWidth, numberWidth)
      if (seg.kind === 'fold') {
        emit('ksd__ribbon', 'fold', geom.fillPath)
        continue
      }
      const isExcluded = excluded?.has(seg.changeIndex) ?? false
      emit('ksd__ribbon', seg.changeKind, geom.fillPath, isExcluded)
      if (geom.leftCapPath) emit('ksd__cap', seg.changeKind, geom.leftCapPath, isExcluded)
      if (geom.rightCapPath) emit('ksd__cap', seg.changeKind, geom.rightCapPath, isExcluded)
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

export function renderCodeLine(
  text: string,
  tokens: readonly HighlightToken[] | null,
  wordRanges: readonly ColRange[] | undefined,
  findSpans: readonly SplitFindLineSpan[] | undefined,
  activeMatchIndex: number,
  selectionRange: SplitLineSelectionRange | null,
): ReactNode {
  const eolMark = selectionRange?.includesLineBreak ? (
    <span className="ksd__sel-eol" aria-hidden />
  ) : null
  if (text.length === 0) return eolMark
  const baseTokens: readonly HighlightToken[] =
    tokens && tokens.length > 0 ? tokens : [{ content: text }]
  const merged = splitLineSpans(baseTokens, wordRanges, findSpans, activeMatchIndex)
  const spans = applySplitSelectionSpans(
    merged,
    selectionRange ? [selectionRange.start, selectionRange.end] : null,
  )
  const nodes = spans.map((span, idx) => {
    const parts: string[] = []
    if (span.word) parts.push('ksd__word')
    if (span.find === 'current') parts.push('ksd__find', 'ksd__find--cur')
    else if (span.find === 'match') parts.push('ksd__find')
    if (span.selected) parts.push('ksd__sel')
    const className = parts.length > 0 ? parts.join(' ') : undefined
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
  return eolMark ? (
    <>
      {nodes}
      {eolMark}
    </>
  ) : (
    nodes
  )
}

const wordDiffCacheByFile = new WeakMap<
  FileDiffMetadata,
  Map<number, ChangeWordHighlights | null>
>()

export function getCachedWordHighlights(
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
