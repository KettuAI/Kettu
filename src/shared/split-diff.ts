// Pure layout, scroll-synchronization, ribbon-geometry, word-diff, and find-in-file logic for the
// side-by-side diff view. Kept free of DOM and external diff dependencies so it runs cleanly in
// any runtime and can be verified with fast unit tests.

import { fold, foldText, matchSpans, MAX_MATCH_SPANS } from './search-fold'

export type SplitChangeKind = 'mod' | 'add' | 'gone'

export interface SplitDiffInputContext {
  type: 'context'
  lines: number
  deletionLineIndex: number
  additionLineIndex: number
}

export interface SplitDiffInputChange {
  type: 'change'
  deletions: number
  deletionLineIndex: number
  additions: number
  additionLineIndex: number
}

export interface SplitDiffInputHunk {
  collapsedBefore: number
  deletionStart: number
  deletionCount: number
  deletionLineIndex: number
  additionStart: number
  additionCount: number
  additionLineIndex: number
  hunkContent: readonly (SplitDiffInputContext | SplitDiffInputChange)[]
}

export interface SplitDiffInput {
  oldLines: readonly string[]
  newLines: readonly string[]
  hunks: readonly SplitDiffInputHunk[]
  isPartial: boolean
}

export interface SplitDiffMetrics {
  rowHeight: number
  foldHeight: number
  padTop: number
  padBottom: number
  contextLines?: number
  minFoldLines?: number
}

export const DEFAULT_SPLIT_METRICS = {
  rowHeight: 20,
  foldHeight: 24,
  padTop: 8,
  padBottom: 8,
  gutterWidth: 112,
  numberWidth: 36,
  contextLines: 4,
  minFoldLines: 6,
} as const

export interface SplitSameSegment {
  kind: 'same'
  oldIndex: number
  newIndex: number
  oldLine: number
  newLine: number
  count: number
  yl: number
  hl: number
  yr: number
  hr: number
  u: number
  hu: number
}

export interface SplitFoldSegment {
  kind: 'fold'
  key: string
  oldIndex: number
  newIndex: number
  oldLine: number
  newLine: number
  /** Number of folded lines; 0 denotes an unknown trailing run in a partial patch. */
  count: number
  expandable: boolean
  yl: number
  hl: number
  yr: number
  hr: number
  u: number
  hu: number
}

export interface SplitLineAnnotation {
  key: string
  side: 'left' | 'right'
  /** 1-based line number after which the annotation appears. */
  lineNumber: number
  /** Measured height in px. */
  height: number
}

export interface SplitNoteSegment {
  kind: 'note'
  key: string
  side: 'left' | 'right'
  lineNumber: number
  yl: number
  hl: number
  yr: number
  hr: number
  u: number
  hu: number
}

export interface SplitChangeNote {
  key: string
  side: 'left' | 'right'
  lineNumber: number
  /** 0-based line offset within the change segment after which this note renders. */
  afterOffset: number
  /** Top pixel Y on `side` in full-pane coordinates. */
  y: number
  height: number
}

export interface SplitChangeSegment {
  kind: 'change'
  /** 0-based index matching diffChanges(fileDiff).list[changeIndex]. */
  changeIndex: number
  changeKind: SplitChangeKind
  oldIndex: number
  oldLine: number
  oldCount: number
  newIndex: number
  newLine: number
  newCount: number
  yl: number
  hl: number
  yr: number
  hr: number
  u: number
  hu: number
  notes?: readonly SplitChangeNote[]
}

export type SplitSegment =
  SplitSameSegment | SplitFoldSegment | SplitChangeSegment | SplitNoteSegment

export interface SplitDiffLayout {
  segments: readonly SplitSegment[]
  changes: readonly SplitChangeSegment[]
  padTop: number
  padBottom: number
  rowHeight: number
  foldHeight: number
  totalLeft: number
  totalRight: number
  totalScroll: number
}

export interface SplitScrollOffsets {
  offsetLeft: number
  offsetRight: number
  anchorY: number
  unifiedY: number
}

export interface RibbonGeometry {
  fillPath: string
  leftCapPath: string | null
  rightCapPath: string | null
  topOutlinePath: string
  bottomOutlinePath: string
}

export type ColRange = readonly [start: number, end: number]

export interface ChangeWordHighlights {
  left: ReadonlyMap<number, readonly ColRange[]>
  right: ReadonlyMap<number, readonly ColRange[]>
}

export interface HighlightToken {
  content: string
  color?: string
  fontStyle?: string
  fontWeight?: string
}

export interface RenderedTextSpan {
  text: string
  color?: string
  fontStyle?: string
  fontWeight?: string
  word: boolean
  find: 'match' | 'current' | null
}

export interface SplitFindMatch {
  index: number
  side: 'left' | 'right' | 'both'
  segIndex: number
  lineOffset: number
  oldIndex: number
  newIndex: number
  start: number
  end: number
  foldKey: string | null
}

export interface SplitFindLineSpan {
  start: number
  end: number
  matchIndex: number
}

export interface SplitFindResult {
  matches: readonly SplitFindMatch[]
  capped: boolean
  leftByLine: ReadonlyMap<number, readonly SplitFindLineSpan[]>
  rightByLine: ReadonlyMap<number, readonly SplitFindLineSpan[]>
}

export function stripLineEol(line: string): string {
  if (line.endsWith('\r\n')) return line.slice(0, -2)
  if (line.endsWith('\n') || line.endsWith('\r')) return line.slice(0, -1)
  return line
}

/**
 * Builds the ordered list of unchanged, folded, and changed segments with exact pixel geometry for
 * both sides and the shared scroll timeline.
 */
export function buildSplitLayout(
  input: SplitDiffInput,
  expandedFolds: ReadonlySet<string>,
  metrics: SplitDiffMetrics = DEFAULT_SPLIT_METRICS,
  annotations: readonly SplitLineAnnotation[] = [],
): SplitDiffLayout {
  const { rowHeight, foldHeight, padTop, padBottom } = metrics
  const contextLines = metrics.contextLines ?? DEFAULT_SPLIT_METRICS.contextLines
  const minFoldLines = metrics.minFoldLines ?? DEFAULT_SPLIT_METRICS.minFoldLines

  const leftNotes = new Map<number, SplitLineAnnotation[]>()
  const rightNotes = new Map<number, SplitLineAnnotation[]>()
  for (const ann of annotations) {
    if (ann.height <= 0 || ann.lineNumber < 1) continue
    const map = ann.side === 'left' ? leftNotes : rightNotes
    const list = map.get(ann.lineNumber)
    if (list) list.push(ann)
    else map.set(ann.lineNumber, [ann])
  }
  const hasNotes = leftNotes.size > 0 || rightNotes.size > 0

  const segments: SplitSegment[] = []
  const changes: SplitChangeSegment[] = []
  let yl = padTop
  let yr = padTop
  let u = padTop

  const pushNote = (ann: SplitLineAnnotation) => {
    const h = ann.height
    segments.push({
      kind: 'note',
      key: ann.key,
      side: ann.side,
      lineNumber: ann.lineNumber,
      yl,
      hl: h,
      yr,
      hr: h,
      u,
      hu: h,
    })
    yl += h
    yr += h
    u += h
  }

  const pushSamePlain = (
    oldIndex: number,
    newIndex: number,
    oldLine: number,
    newLine: number,
    count: number,
  ) => {
    if (count <= 0) return
    const h = count * rowHeight
    segments.push({
      kind: 'same',
      oldIndex,
      newIndex,
      oldLine,
      newLine,
      count,
      yl,
      hl: h,
      yr,
      hr: h,
      u,
      hu: h,
    })
    yl += h
    yr += h
    u += h
  }

  const pushSame = (
    oldIndex: number,
    newIndex: number,
    oldLine: number,
    newLine: number,
    count: number,
  ) => {
    if (count <= 0) return
    if (!hasNotes) {
      pushSamePlain(oldIndex, newIndex, oldLine, newLine, count)
      return
    }
    let runStart = 0
    for (let k = 0; k < count; k++) {
      const lAnns = leftNotes.get(oldLine + k)
      const rAnns = rightNotes.get(newLine + k)
      if (!lAnns && !rAnns) continue
      pushSamePlain(
        oldIndex + runStart,
        newIndex + runStart,
        oldLine + runStart,
        newLine + runStart,
        k - runStart + 1,
      )
      if (lAnns) for (const ann of lAnns) pushNote(ann)
      if (rAnns) for (const ann of rAnns) pushNote(ann)
      runStart = k + 1
    }
    if (runStart < count) {
      pushSamePlain(
        oldIndex + runStart,
        newIndex + runStart,
        oldLine + runStart,
        newLine + runStart,
        count - runStart,
      )
    }
  }

  const pushFold = (
    key: string,
    oldIndex: number,
    newIndex: number,
    oldLine: number,
    newLine: number,
    count: number,
    expandable: boolean,
  ) => {
    segments.push({
      kind: 'fold',
      key,
      oldIndex,
      newIndex,
      oldLine,
      newLine,
      count,
      expandable,
      yl,
      hl: foldHeight,
      yr,
      hr: foldHeight,
      u,
      hu: foldHeight,
    })
    yl += foldHeight
    yr += foldHeight
    u += foldHeight
  }

  const pushChange = (
    changeIndex: number,
    oldIndex: number,
    oldLine: number,
    oldCount: number,
    newIndex: number,
    newLine: number,
    newCount: number,
  ) => {
    const changeKind: SplitChangeKind = oldCount === 0 ? 'add' : newCount === 0 ? 'gone' : 'mod'
    let extraLeft = 0
    let extraRight = 0
    const notes: SplitChangeNote[] = []
    if (hasNotes) {
      for (let k = 0; k < oldCount; k++) {
        const lAnns = leftNotes.get(oldLine + k)
        if (!lAnns) continue
        for (const ann of lAnns) {
          notes.push({
            key: ann.key,
            side: 'left',
            lineNumber: oldLine + k,
            afterOffset: k,
            y: yl + (k + 1) * rowHeight + extraLeft,
            height: ann.height,
          })
          extraLeft += ann.height
        }
      }
      for (let k = 0; k < newCount; k++) {
        const rAnns = rightNotes.get(newLine + k)
        if (!rAnns) continue
        for (const ann of rAnns) {
          notes.push({
            key: ann.key,
            side: 'right',
            lineNumber: newLine + k,
            afterOffset: k,
            y: yr + (k + 1) * rowHeight + extraRight,
            height: ann.height,
          })
          extraRight += ann.height
        }
      }
    }
    const hl = oldCount * rowHeight + extraLeft
    const hr = newCount * rowHeight + extraRight
    const hu = Math.max(hl, hr)
    const seg: SplitChangeSegment = {
      kind: 'change',
      changeIndex,
      changeKind,
      oldIndex,
      oldLine,
      oldCount,
      newIndex,
      newLine,
      newCount,
      yl,
      hl,
      yr,
      hr,
      u,
      hu,
      ...(notes.length > 0 ? { notes } : {}),
    }
    segments.push(seg)
    changes.push(seg)
    yl += hl
    yr += hr
    u += hu
  }

  if (input.isPartial) {
    let changeIndex = 0
    for (const [hunkIdx, hunk] of input.hunks.entries()) {
      const firstDel = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0)
      const firstAdd = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0)
      if (hunk.collapsedBefore > 0) {
        const foldOldLine = Math.max(1, firstDel - hunk.collapsedBefore)
        const foldNewLine = Math.max(1, firstAdd - hunk.collapsedBefore)
        pushFold(
          `gap:${hunkIdx}:${foldOldLine}:${foldNewLine}`,
          -1,
          -1,
          foldOldLine,
          foldNewLine,
          hunk.collapsedBefore,
          false,
        )
      }
      for (const block of hunk.hunkContent) {
        if (block.type === 'context') {
          const oldLine = firstDel + (block.deletionLineIndex - hunk.deletionLineIndex)
          const newLine = firstAdd + (block.additionLineIndex - hunk.additionLineIndex)
          pushSame(block.deletionLineIndex, block.additionLineIndex, oldLine, newLine, block.lines)
        } else {
          const oldLine = firstDel + (block.deletionLineIndex - hunk.deletionLineIndex)
          const newLine = firstAdd + (block.additionLineIndex - hunk.additionLineIndex)
          pushChange(
            changeIndex++,
            block.deletionLineIndex,
            oldLine,
            block.deletions,
            block.additionLineIndex,
            newLine,
            block.additions,
          )
        }
      }
    }
    const lastHunk = input.hunks.at(-1)
    if (lastHunk) {
      const nextOld = lastHunk.deletionStart + Math.max(1, lastHunk.deletionCount)
      const nextNew = lastHunk.additionStart + Math.max(1, lastHunk.additionCount)
      pushFold(`gap:tail:${nextOld}:${nextNew}`, -1, -1, nextOld, nextNew, 0, false)
    }
  } else {
    const rawChanges: {
      oldIndex: number
      oldCount: number
      newIndex: number
      newCount: number
    }[] = []
    for (const hunk of input.hunks) {
      for (const block of hunk.hunkContent) {
        if (block.type !== 'change') continue
        rawChanges.push({
          oldIndex: Math.max(0, block.deletionLineIndex),
          oldCount: block.deletions,
          newIndex: Math.max(0, block.additionLineIndex),
          newCount: block.additions,
        })
      }
    }

    const foldHasNotes = (oldStart: number, newStart: number, len: number): boolean => {
      if (!hasNotes) return false
      for (let k = 0; k < len; k++) {
        if (leftNotes.has(oldStart + k) || rightNotes.has(newStart + k)) return true
      }
      return false
    }

    const emitUnchanged = (
      oldIndex: number,
      newIndex: number,
      count: number,
      isFirst: boolean,
      isLast: boolean,
    ) => {
      if (count <= 0) return
      const keepBefore = isFirst ? 0 : contextLines
      const keepAfter = isLast ? 0 : contextLines
      const hidden = count - keepBefore - keepAfter
      const key = `fold:${oldIndex + keepBefore + 1}:${newIndex + keepBefore + 1}`
      if (
        hidden >= minFoldLines &&
        !expandedFolds.has(key) &&
        !foldHasNotes(oldIndex + keepBefore + 1, newIndex + keepBefore + 1, hidden)
      ) {
        pushSame(oldIndex, newIndex, oldIndex + 1, newIndex + 1, keepBefore)
        pushFold(
          key,
          oldIndex + keepBefore,
          newIndex + keepBefore,
          oldIndex + keepBefore + 1,
          newIndex + keepBefore + 1,
          hidden,
          true,
        )
        pushSame(
          oldIndex + count - keepAfter,
          newIndex + count - keepAfter,
          oldIndex + count - keepAfter + 1,
          newIndex + count - keepAfter + 1,
          keepAfter,
        )
      } else {
        pushSame(oldIndex, newIndex, oldIndex + 1, newIndex + 1, count)
      }
    }

    let curOld = 0
    let curNew = 0
    for (let i = 0; i < rawChanges.length; i++) {
      const ch = rawChanges[i]!
      const unchanged = Math.max(0, Math.min(ch.oldIndex - curOld, ch.newIndex - curNew))
      emitUnchanged(curOld, curNew, unchanged, i === 0, false)
      pushChange(
        i,
        ch.oldIndex,
        ch.oldIndex + 1,
        ch.oldCount,
        ch.newIndex,
        ch.newIndex + 1,
        ch.newCount,
      )
      curOld = ch.oldIndex + ch.oldCount
      curNew = ch.newIndex + ch.newCount
    }
    const tail = Math.max(
      0,
      Math.min(input.oldLines.length - curOld, input.newLines.length - curNew),
    )
    emitUnchanged(curOld, curNew, tail, rawChanges.length === 0, true)
  }

  return {
    segments,
    changes,
    padTop,
    padBottom,
    rowHeight,
    foldHeight,
    totalLeft: yl + padBottom,
    totalRight: yr + padBottom,
    totalScroll: u + padBottom,
  }
}

/**
 * Maps a unified timeline position `unifiedY` to the corresponding pixel Y coordinate on `side`
 * using binary search in O(log S). Through unchanged and folded segments both sides advance 1:1;
 * through an asymmetric change the shorter side pauses once its rows pass while the longer side
 * catches up, so both sides exit every change aligned.
 */
export function mapUnifiedToSide(
  layout: SplitDiffLayout,
  unifiedY: number,
  side: 'left' | 'right',
): number {
  if (unifiedY <= layout.padTop) return Math.max(0, unifiedY)
  const contentEnd = layout.totalScroll - layout.padBottom
  if (unifiedY >= contentEnd || layout.segments.length === 0) {
    const sideEnd = (side === 'left' ? layout.totalLeft : layout.totalRight) - layout.padBottom
    return sideEnd + Math.min(layout.padBottom, Math.max(0, unifiedY - contentEnd))
  }

  // Find the last segment whose `u <= unifiedY`.
  let low = 0
  let high = layout.segments.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (layout.segments[mid]!.u <= unifiedY) low = mid
    else high = mid - 1
  }
  const seg = layout.segments[low]!
  const delta = Math.max(0, unifiedY - seg.u)
  return side === 'left' ? seg.yl + Math.min(delta, seg.hl) : seg.yr + Math.min(delta, seg.hr)
}

/**
 * Computes the vertical translation offsets for the left and right panes from a single `scrollTop`.
 * At every unchanged line (unless clamped at a file boundary on a shorter side), left and right
 * land at the exact same viewport Y.
 */
export function computeScrollOffsets(
  layout: SplitDiffLayout,
  scrollTop: number,
  viewportHeight: number,
): SplitScrollOffsets {
  const maxScroll = Math.max(0, layout.totalScroll - viewportHeight)
  if (maxScroll <= 0 || viewportHeight <= 0) {
    return { offsetLeft: 0, offsetRight: 0, anchorY: 0, unifiedY: 0 }
  }
  const t = Math.max(0, Math.min(scrollTop, maxScroll))
  const anchorY = (t / maxScroll) * viewportHeight
  const unifiedY = t + anchorY
  const rawLeft = mapUnifiedToSide(layout, unifiedY, 'left') - anchorY
  const rawRight = mapUnifiedToSide(layout, unifiedY, 'right') - anchorY
  const maxLeft = Math.max(0, layout.totalLeft - viewportHeight)
  const maxRight = Math.max(0, layout.totalRight - viewportHeight)
  return {
    offsetLeft: Math.max(0, Math.min(rawLeft, maxLeft)),
    offsetRight: Math.max(0, Math.min(rawRight, maxRight)),
    anchorY,
    unifiedY,
  }
}

/** Exact inverse of `unifiedY = t + (t / maxScroll) * viewportHeight = t * (totalScroll / maxScroll)`. */
export function scrollTopForUnifiedY(
  layout: SplitDiffLayout,
  unifiedY: number,
  viewportHeight: number,
): number {
  const maxScroll = Math.max(0, layout.totalScroll - viewportHeight)
  if (maxScroll <= 0 || layout.totalScroll <= 0) return 0
  const clamped = Math.max(0, Math.min(unifiedY, layout.totalScroll))
  return Math.max(0, Math.min(maxScroll, (clamped / layout.totalScroll) * maxScroll))
}

/** Computes a `scrollTop` that frames change `changeIndex` cleanly within the viewport. */
export function scrollTopForChange(
  layout: SplitDiffLayout,
  changeIndex: number,
  viewportHeight: number,
): number {
  const seg = layout.changes[changeIndex]
  if (!seg) return 0
  const maxScroll = Math.max(0, layout.totalScroll - viewportHeight)
  if (maxScroll <= 0 || viewportHeight <= 0) return 0

  // Place the change near the anchor band; for tall changes anchor near their upper portion.
  const targetU = seg.u + Math.min(seg.hu, viewportHeight * 0.35) / 2
  const candidate = scrollTopForUnifiedY(layout, targetU, viewportHeight)
  const { offsetLeft, offsetRight } = computeScrollOffsets(layout, candidate, viewportHeight)
  const topY = Math.min(seg.yl - offsetLeft, seg.yr - offsetRight)
  if (
    topY >= 0 &&
    topY <= viewportHeight - Math.min(Math.max(seg.hl, seg.hr, layout.rowHeight), 48)
  ) {
    return candidate
  }
  // Near the very bottom of a long file, ensure the change is pulled comfortably into view.
  if (seg.u + seg.hu >= layout.totalScroll - viewportHeight * 0.5) {
    return maxScroll
  }
  return scrollTopForUnifiedY(layout, seg.u, viewportHeight)
}

/**
 * Finds the next (+1) or previous (-1) change relative to the current scroll position when no
 * specific change is currently active. Returns `-1` when none lies in that direction.
 */
export function findNextChangeFromScroll(
  layout: SplitDiffLayout,
  scrollTop: number,
  viewportHeight: number,
  direction: 1 | -1,
): number {
  const { changes } = layout
  if (changes.length === 0) return -1
  const maxScroll = Math.max(0, layout.totalScroll - viewportHeight)
  if (maxScroll <= 0) return direction === 1 ? 0 : changes.length - 1
  if (direction === 1 && scrollTop <= 1) return 0
  if (direction === -1 && scrollTop <= 1) return -1

  const { unifiedY } = computeScrollOffsets(layout, scrollTop, viewportHeight)

  if (direction === 1) {
    // First change starting strictly after the current unified anchor.
    let low = 0
    let high = changes.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (changes[mid]!.u > unifiedY + 1) high = mid
      else low = mid + 1
    }
    return low < changes.length ? low : -1
  }

  // Last change ending strictly before the current unified anchor.
  let low = 0
  let high = changes.length
  while (low < high) {
    const mid = (low + high) >> 1
    const seg = changes[mid]!
    if (seg.u + seg.hu < unifiedY - 1) low = mid + 1
    else high = mid
  }
  return low - 1 >= 0 ? low - 1 : -1
}

/** Computes a `scrollTop` that places `(segIndex, lineOffset)` cleanly inside the viewport. */
export function scrollTopForSegmentLine(
  layout: SplitDiffLayout,
  segIndex: number,
  lineOffset: number,
  viewportHeight: number,
): number {
  const seg = layout.segments[segIndex]
  if (!seg) return 0
  const localY =
    seg.kind === 'fold' || seg.kind === 'note'
      ? seg.hu / 2
      : Math.min(seg.hu, lineOffset * layout.rowHeight + layout.rowHeight / 2)
  return scrollTopForUnifiedY(layout, seg.u + localY, viewportHeight)
}

/** Computes a `scrollTop` that scrolls `(side, lineNumber)` (and any note under it) into view. */
export function scrollTopForSideLine(
  layout: SplitDiffLayout,
  side: 'left' | 'right',
  lineNumber: number,
  viewportHeight: number,
): number {
  for (let i = 0; i < layout.segments.length; i++) {
    const seg = layout.segments[i]!
    if (seg.kind === 'note') {
      if (seg.side === side && seg.lineNumber === lineNumber) {
        return scrollTopForUnifiedY(layout, seg.u, viewportHeight)
      }
      continue
    }
    if (seg.kind === 'same') {
      const start = side === 'left' ? seg.oldLine : seg.newLine
      if (lineNumber >= start && lineNumber < start + seg.count) {
        return scrollTopForSegmentLine(layout, i, lineNumber - start, viewportHeight)
      }
      continue
    }
    if (seg.kind === 'change') {
      const start = side === 'left' ? seg.oldLine : seg.newLine
      const count = side === 'left' ? seg.oldCount : seg.newCount
      if (count > 0 && lineNumber >= start && lineNumber < start + count) {
        const offset = lineNumber - start
        let localY = offset * layout.rowHeight + layout.rowHeight / 2
        if (seg.notes) {
          for (const note of seg.notes) {
            if (note.side === side && note.afterOffset < offset) localY += note.height
          }
        }
        return scrollTopForUnifiedY(layout, seg.u + Math.min(seg.hu, localY), viewportHeight)
      }
      continue
    }
    if (seg.kind === 'fold') {
      const start = side === 'left' ? seg.oldLine : seg.newLine
      if (seg.count > 0 && lineNumber >= start && lineNumber < start + seg.count) {
        return scrollTopForUnifiedY(layout, seg.u + seg.hu / 2, viewportHeight)
      }
    }
  }
  return 0
}

/**
 * Returns the inclusive `[start, end]` range of segment indices whose pixel span on `side`
 * intersects `[offset - overscan, offset + viewportHeight + overscan]`, or `null` if empty.
 */
export function visibleSegmentBounds(
  layout: SplitDiffLayout,
  side: 'left' | 'right',
  offset: number,
  viewportHeight: number,
  overscan = 0,
): [start: number, end: number] | null {
  const { segments } = layout
  if (segments.length === 0) return null
  const minY = offset - overscan
  const maxY = offset + viewportHeight + overscan

  const endOf = (seg: SplitSegment) => (side === 'left' ? seg.yl + seg.hl : seg.yr + seg.hr)
  const startOf = (seg: SplitSegment) => (side === 'left' ? seg.yl : seg.yr)

  // First segment with endOf(seg) >= minY
  let low = 0
  let high = segments.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (endOf(segments[mid]!) < minY) low = mid + 1
    else high = mid
  }
  const start = low
  if (start >= segments.length) return null

  // Last segment with startOf(seg) <= maxY
  low = start
  high = segments.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (startOf(segments[mid]!) <= maxY) low = mid
    else high = mid - 1
  }
  const end = low
  return start <= end && startOf(segments[start]!) <= maxY ? [start, end] : null
}

/**
 * Returns the inclusive segment index range covering every change or fold ribbon visible on either
 * side (within `margin` px of the viewport).
 */
export function visibleRibbonBounds(
  layout: SplitDiffLayout,
  offsetLeft: number,
  offsetRight: number,
  viewportHeight: number,
  margin = 60,
): [start: number, end: number] | null {
  const left = visibleSegmentBounds(layout, 'left', offsetLeft, viewportHeight, margin)
  const right = visibleSegmentBounds(layout, 'right', offsetRight, viewportHeight, margin)
  if (!left && !right) return null
  if (!left) return right
  if (!right) return left
  return [Math.min(left[0], right[0]), Math.max(left[1], right[1])]
}

/** Builds the SVG path strings connecting a change or fold segment across the middle gutter. */
export function buildRibbonGeometry(
  seg: SplitChangeSegment | SplitFoldSegment,
  offsetLeft: number,
  offsetRight: number,
  gutterWidth: number,
  numberWidth: number,
): RibbonGeometry {
  const x0 = numberWidth
  const x1 = gutterWidth - numberWidth
  const mid = (x0 + x1) / 2
  const a = seg.yl - offsetLeft
  const b = a + seg.hl
  const c = seg.yr - offsetRight
  const d = c + seg.hr

  const a2 = seg.hl > 0 ? a : a - 0.75
  const b2 = seg.hl > 0 ? b : a + 0.75
  const c2 = seg.hr > 0 ? c : c - 0.75
  const d2 = seg.hr > 0 ? d : c + 0.75

  return {
    fillPath: `M${x0} ${a2}C${mid} ${a2} ${mid} ${c2} ${x1} ${c2}V${d2}C${mid} ${d2} ${mid} ${b2} ${x0} ${b2}Z`,
    leftCapPath: seg.kind === 'change' && seg.hl === 0 ? `M0 ${a}H${x0}` : null,
    rightCapPath: seg.kind === 'change' && seg.hr === 0 ? `M${x1} ${c}H${gutterWidth}` : null,
    topOutlinePath: `M0 ${a}H${x0}C${mid} ${a} ${mid} ${c} ${x1} ${c}H${gutterWidth}`,
    bottomOutlinePath: `M0 ${b}H${x0}C${mid} ${b} ${mid} ${d} ${x1} ${d}H${gutterWidth}`,
  }
}

const CODE_TOKEN_RE =
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\\n])*`|[\p{L}\p{N}_$]+|[^\s\p{L}\p{N}_$]/gu
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u
const MIN_WORD_OVERLAP = 0.34
const MAX_WORD_DIFF_CHARS = 12_000
const MAX_LCS_PAIRS = 250_000

interface PositionedToken {
  text: string
  lineIndex: number
  start: number
  end: number
}

function tokenizeLines(lines: readonly string[], baseLineIndex: number): PositionedToken[] {
  const tokens: PositionedToken[] = []
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!
    const lineIndex = baseLineIndex + i
    CODE_TOKEN_RE.lastIndex = 0
    for (let match = CODE_TOKEN_RE.exec(text); match; match = CODE_TOKEN_RE.exec(text)) {
      tokens.push({
        text: match[0],
        lineIndex,
        start: match.index,
        end: match.index + match[0].length,
      })
    }
  }
  return tokens
}

function appendChangedToken(
  map: Map<number, [number, number][]>,
  lineText: string,
  tok: PositionedToken,
) {
  let list = map.get(tok.lineIndex)
  if (!list) {
    list = [[tok.start, tok.end]]
    map.set(tok.lineIndex, list)
    return
  }
  const prev = list[list.length - 1]!
  // Merge neighbouring changed tokens on the same line when only whitespace separates them.
  const between = lineText.slice(prev[1], tok.start)
  if (/^\s*$/.test(between)) {
    prev[1] = Math.max(prev[1], tok.end)
  } else {
    list.push([tok.start, tok.end])
  }
}

/**
 * Computes per-line word-diff highlight ranges for a modified (`'mod'`) change block via a
 * lossless token LCS across the block. Matching non-whitespace tokens across line breaks keeps
 * exact `(line, col)` ranges even when code is re-indented or wrapped onto multiple lines, and
 * returns `null` when the two sides share too few word tokens (< 34%).
 */
export function computeChangeWordHighlights(
  oldLines: readonly string[],
  newLines: readonly string[],
  change: Pick<
    SplitChangeSegment,
    'changeKind' | 'oldIndex' | 'oldCount' | 'newIndex' | 'newCount'
  >,
): ChangeWordHighlights | null {
  if (change.changeKind !== 'mod' || change.oldCount === 0 || change.newCount === 0) return null

  const oldSlice: string[] = []
  const newSlice: string[] = []
  let totalChars = 0
  for (let i = 0; i < change.oldCount; i++) {
    const line = stripLineEol(oldLines[change.oldIndex + i] ?? '')
    oldSlice.push(line)
    totalChars += line.length + 1
  }
  for (let i = 0; i < change.newCount; i++) {
    const line = stripLineEol(newLines[change.newIndex + i] ?? '')
    newSlice.push(line)
    totalChars += line.length + 1
  }
  if (totalChars > MAX_WORD_DIFF_CHARS) return null

  const a = tokenizeLines(oldSlice, change.oldIndex)
  const b = tokenizeLines(newSlice, change.newIndex)
  if (a.length === 0 || b.length === 0) return null

  // Trim identical prefix and suffix tokens before running DP.
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix]!.text === b[prefix]!.text) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix]!.text === b[b.length - 1 - suffix]!.text
  ) {
    suffix++
  }

  const aMidLen = a.length - prefix - suffix
  const bMidLen = b.length - prefix - suffix
  if (aMidLen === 0 && bMidLen === 0) return null
  if (aMidLen * bMidLen > MAX_LCS_PAIRS) return null

  const aMatched = new Uint8Array(a.length)
  const bMatched = new Uint8Array(b.length)
  for (let k = 0; k < prefix; k++) {
    aMatched[k] = 1
    bMatched[k] = 1
  }
  for (let k = 0; k < suffix; k++) {
    aMatched[a.length - 1 - k] = 1
    bMatched[b.length - 1 - k] = 1
  }

  if (aMidLen > 0 && bMidLen > 0) {
    const stride = bMidLen + 1
    const dp = new Uint32Array((aMidLen + 1) * stride)
    for (let i = aMidLen - 1; i >= 0; i--) {
      const aText = a[prefix + i]!.text
      const row = i * stride
      const nextRow = (i + 1) * stride
      for (let j = bMidLen - 1; j >= 0; j--) {
        dp[row + j] =
          aText === b[prefix + j]!.text
            ? dp[nextRow + j + 1]! + 1
            : Math.max(dp[nextRow + j]!, dp[row + j + 1]!)
      }
    }

    let i = 0
    let j = 0
    while (i < aMidLen && j < bMidLen) {
      if (a[prefix + i]!.text === b[prefix + j]!.text) {
        aMatched[prefix + i] = 1
        bMatched[prefix + j] = 1
        i++
        j++
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        i++
      } else {
        j++
      }
    }
  }

  // Measure word overlap ratio to avoid noisy emphasis on completely rewritten blocks.
  let sameWords = 0
  let oldWords = 0
  let newWords = 0
  for (let i = 0; i < a.length; i++) {
    if (!WORD_CHAR_RE.test(a[i]!.text)) continue
    oldWords++
    if (aMatched[i]) sameWords++
  }
  for (let j = 0; j < b.length; j++) {
    if (!WORD_CHAR_RE.test(b[j]!.text)) continue
    newWords++
  }
  const denom = Math.max(1, Math.min(oldWords, newWords))
  if (sameWords / denom < MIN_WORD_OVERLAP) return null

  const left = new Map<number, [number, number][]>()
  const right = new Map<number, [number, number][]>()
  for (let i = 0; i < a.length; i++) {
    if (aMatched[i]) continue
    const tok = a[i]!
    appendChangedToken(left, oldSlice[tok.lineIndex - change.oldIndex]!, tok)
  }
  for (let j = 0; j < b.length; j++) {
    if (bMatched[j]) continue
    const tok = b[j]!
    appendChangedToken(right, newSlice[tok.lineIndex - change.newIndex]!, tok)
  }
  if (left.size === 0 && right.size === 0) return null
  return { left, right }
}

export interface UnifiedWordHighlights {
  /** 1-based old file line number -> highlighted character column ranges. */
  deletions: ReadonlyMap<number, readonly ColRange[]>
  /** 1-based new file line number -> highlighted character column ranges. */
  additions: ReadonlyMap<number, readonly ColRange[]>
}

/**
 * Computes per-line 1-based word-diff highlight ranges across every modified block of a diff using
 * `computeChangeWordHighlights`, so unified and split views highlight the exact same tokens.
 */
export function computeUnifiedWordHighlights(input: {
  type?: string
  deletionLines: readonly string[]
  additionLines: readonly string[]
  hunks: readonly SplitDiffInputHunk[]
}): UnifiedWordHighlights {
  const deletions = new Map<number, readonly ColRange[]>()
  const additions = new Map<number, readonly ColRange[]>()
  if (input.type === 'new' || input.type === 'deleted') {
    return { deletions, additions }
  }

  for (const hunk of input.hunks) {
    const firstDel = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0)
    const firstAdd = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0)
    for (const block of hunk.hunkContent) {
      if (block.type !== 'change' || block.deletions === 0 || block.additions === 0) continue
      const result = computeChangeWordHighlights(input.deletionLines, input.additionLines, {
        changeKind: 'mod',
        oldIndex: block.deletionLineIndex,
        oldCount: block.deletions,
        newIndex: block.additionLineIndex,
        newCount: block.additions,
      })
      if (!result) continue
      for (const [oldIdx, ranges] of result.left) {
        if (ranges.length === 0) continue
        deletions.set(firstDel + (oldIdx - hunk.deletionLineIndex), ranges)
      }
      for (const [newIdx, ranges] of result.right) {
        if (ranges.length === 0) continue
        additions.set(firstAdd + (newIdx - hunk.additionLineIndex), ranges)
      }
    }
  }

  return { deletions, additions }
}

/**
 * Intersects syntax-highlighted tokens with optional word-diff ranges and find-in-file match spans
 * in linear time, preserving every token's syntax color and style across highlight boundaries.
 */
export function splitLineSpans(
  tokens: readonly HighlightToken[],
  wordRanges: readonly ColRange[] | undefined,
  findSpans: readonly SplitFindLineSpan[] | undefined,
  activeMatchIndex: number,
): RenderedTextSpan[] {
  const hasWord = Boolean(wordRanges && wordRanges.length > 0)
  const hasFind = Boolean(findSpans && findSpans.length > 0)
  if (!hasWord && !hasFind) {
    return tokens.map((token) => ({
      text: token.content,
      color: token.color,
      fontStyle: token.fontStyle,
      fontWeight: token.fontWeight,
      word: false,
      find: null,
    }))
  }

  const out: RenderedTextSpan[] = []
  let wIdx = 0
  let fIdx = 0
  let col = 0

  for (const token of tokens) {
    const content = token.content
    let pos = 0
    while (pos < content.length) {
      const c = col + pos
      while (wordRanges && wIdx < wordRanges.length && wordRanges[wIdx]![1] <= c) wIdx++
      while (findSpans && fIdx < findSpans.length && findSpans[fIdx]!.end <= c) fIdx++

      const activeWord =
        wordRanges && wIdx < wordRanges.length && wordRanges[wIdx]![0] <= c
          ? wordRanges[wIdx]!
          : null
      const activeFind =
        findSpans && fIdx < findSpans.length && findSpans[fIdx]!.start <= c
          ? findSpans[fIdx]!
          : null

      let nextCol = col + content.length
      if (activeWord) {
        nextCol = Math.min(nextCol, activeWord[1])
      } else if (wordRanges && wIdx < wordRanges.length) {
        nextCol = Math.min(nextCol, wordRanges[wIdx]![0])
      }
      if (activeFind) {
        nextCol = Math.min(nextCol, activeFind.end)
      } else if (findSpans && fIdx < findSpans.length) {
        nextCol = Math.min(nextCol, findSpans[fIdx]!.start)
      }

      const endPos = Math.max(pos + 1, Math.min(content.length, nextCol - col))
      out.push({
        text: content.slice(pos, endPos),
        color: token.color,
        fontStyle: token.fontStyle,
        fontWeight: token.fontWeight,
        word: activeWord !== null,
        find:
          activeFind === null
            ? null
            : activeFind.matchIndex === activeMatchIndex
              ? 'current'
              : 'match',
      })
      pos = endPos
    }
    col += content.length
  }

  return out
}

const EMPTY_FIND: SplitFindResult = {
  matches: [],
  capped: false,
  leftByLine: new Map(),
  rightByLine: new Map(),
}

/**
 * Searches both sides of a split diff in document order (including lines currently hidden inside
 * expandable folds) using the shared case- and accent-folded matcher.
 */
export function searchSplitDiff(
  layout: SplitDiffLayout,
  oldLines: readonly string[],
  newLines: readonly string[],
  query: string,
  limit = MAX_MATCH_SPANS,
): SplitFindResult {
  if (limit <= 0 || query.length === 0) return EMPTY_FIND
  const needle = foldText(query)
  if (needle.length === 0) return EMPTY_FIND

  const matches: SplitFindMatch[] = []
  const leftByLine = new Map<number, SplitFindLineSpan[]>()
  const rightByLine = new Map<number, SplitFindLineSpan[]>()
  let capped = false

  const addSpan = (
    map: Map<number, SplitFindLineSpan[]>,
    lineIdx: number,
    span: SplitFindLineSpan,
  ) => {
    const list = map.get(lineIdx)
    if (list) list.push(span)
    else map.set(lineIdx, [span])
  }

  const scanLine = (
    raw: string,
    side: 'left' | 'right' | 'both',
    segIndex: number,
    lineOffset: number,
    oldIndex: number,
    newIndex: number,
    foldKey: string | null,
  ): boolean => {
    const line = stripLineEol(raw)
    if (line.length === 0) return true
    const folded = fold(line)
    const remaining = limit - matches.length + 1
    const spans = matchSpans(folded.text, [needle], remaining)
    for (const span of spans) {
      if (matches.length >= limit) {
        capped = true
        return false
      }
      const start = folded.from[span.start] ?? span.start
      const end = folded.from[span.end] ?? span.end
      if (end <= start) continue
      const matchIndex = matches.length
      matches.push({
        index: matchIndex,
        side,
        segIndex,
        lineOffset,
        oldIndex,
        newIndex,
        start,
        end,
        foldKey,
      })
      if (side === 'left' || side === 'both') {
        addSpan(leftByLine, oldIndex, { start, end, matchIndex })
      }
      if (side === 'right' || side === 'both') {
        addSpan(rightByLine, newIndex, { start, end, matchIndex })
      }
    }
    return true
  }

  outer: for (let segIndex = 0; segIndex < layout.segments.length; segIndex++) {
    const seg = layout.segments[segIndex]!
    if (seg.kind === 'same') {
      for (let k = 0; k < seg.count; k++) {
        const raw = newLines[seg.newIndex + k] ?? oldLines[seg.oldIndex + k] ?? ''
        if (!scanLine(raw, 'both', segIndex, k, seg.oldIndex + k, seg.newIndex + k, null)) {
          break outer
        }
      }
    } else if (seg.kind === 'note') {
      continue
    } else if (seg.kind === 'fold') {
      if (!seg.expandable || seg.oldIndex < 0 || seg.newIndex < 0) continue
      for (let k = 0; k < seg.count; k++) {
        const raw = newLines[seg.newIndex + k] ?? oldLines[seg.oldIndex + k] ?? ''
        if (!scanLine(raw, 'both', segIndex, k, seg.oldIndex + k, seg.newIndex + k, seg.key)) {
          break outer
        }
      }
    } else {
      for (let k = 0; k < seg.oldCount; k++) {
        const raw = oldLines[seg.oldIndex + k] ?? ''
        if (!scanLine(raw, 'left', segIndex, k, seg.oldIndex + k, -1, null)) {
          break outer
        }
      }
      for (let k = 0; k < seg.newCount; k++) {
        const raw = newLines[seg.newIndex + k] ?? ''
        if (!scanLine(raw, 'right', segIndex, k, -1, seg.newIndex + k, null)) {
          break outer
        }
      }
    }
  }

  return { matches, capped, leftByLine, rightByLine }
}

const ZERO_WIDTH_RE = /\p{Mn}|\p{Me}|\p{Cf}/u
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u

function isFullwidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    cp === 0x25fd ||
    cp === 0x25fe ||
    cp === 0x2614 ||
    cp === 0x2615 ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    cp === 0x26aa ||
    cp === 0x26ab ||
    cp === 0x26bd ||
    cp === 0x26be ||
    cp === 0x26c4 ||
    cp === 0x26c5 ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    cp === 0x26f2 ||
    cp === 0x26f3 ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    cp === 0x270a ||
    cp === 0x270b ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    cp === 0x2b1b ||
    cp === 0x2b1c ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97c) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x16fe0 && cp <= 0x16fe4) ||
    cp === 0x16ff0 ||
    cp === 0x16ff1 ||
    (cp >= 0x17000 && cp <= 0x187f7) ||
    (cp >= 0x18800 && cp <= 0x18cd5) ||
    (cp >= 0x18d00 && cp <= 0x18d08) ||
    (cp >= 0x1aff0 && cp <= 0x1b2fb) ||
    cp === 0x1f004 ||
    cp === 0x1f0cf ||
    cp === 0x1f18e ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f7e0 && cp <= 0x1f7eb) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

function isZeroWidthCodePoint(cp: number, ch: string): boolean {
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1160 && cp <= 0x11ff) ||
    (cp >= 0xd7b0 && cp <= 0xd7ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return true
  }
  return ZERO_WIDTH_RE.test(ch)
}

const isRegionalIndicator = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff
const isSkinToneModifier = (cp: number): boolean => cp >= 0x1f3fb && cp <= 0x1f3ff

/**
 * Computes the monospace display column width of a single line (after stripping any trailing EOL):
 * ASCII printable characters count as 1, CJK/fullwidth/emoji count as 2, combining and format
 * characters count as 0 (handling ZWJ sequences, variation selectors, skin-tone modifiers, and
 * regional indicator flag pairs), and tabs advance to the next `tabSize` tab stop.
 */
export function lineDisplayWidth(rawLine: string, tabSize = 8): number {
  const line = stripLineEol(rawLine)
  const step = tabSize > 0 ? tabSize : 8
  let col = 0
  let afterZwj = false
  let pendingFlag = false
  let prevWidth = 0

  for (let i = 0; i < line.length;) {
    const code = line.charCodeAt(i)
    // Fast path for printable ASCII (the common case in source code).
    if (code >= 0x20 && code <= 0x7e) {
      col += 1
      prevWidth = 1
      afterZwj = false
      pendingFlag = false
      i += 1
      continue
    }
    if (code === 0x09) {
      const advance = step - (col % step)
      col += advance
      prevWidth = 0
      afterZwj = false
      pendingFlag = false
      i += 1
      continue
    }

    const cp = line.codePointAt(i)!
    const len = cp > 0xffff ? 2 : 1
    const ch = line.slice(i, i + len)
    i += len

    if (cp === 0x200d) {
      afterZwj = true
      pendingFlag = false
      continue
    }
    if (cp === 0xfe0f) {
      // Emoji presentation selector widens a 1-cell base symbol (e.g. U+2764 heart) to 2 cells.
      if (prevWidth === 1) {
        col += 1
        prevWidth = 2
      }
      continue
    }
    if (cp === 0x20e3) {
      // Combining enclosing keycap turns a preceding 1-cell digit/#/* into a 2-cell keycap glyph.
      if (prevWidth === 1) {
        col += 1
        prevWidth = 2
      }
      continue
    }
    if (isSkinToneModifier(cp) && prevWidth > 0) {
      afterZwj = false
      pendingFlag = false
      continue
    }
    if (isZeroWidthCodePoint(cp, ch)) {
      continue
    }

    if (isRegionalIndicator(cp)) {
      if (pendingFlag) {
        pendingFlag = false
      } else {
        col += 2
        prevWidth = 2
        pendingFlag = true
      }
      afterZwj = false
      continue
    }
    pendingFlag = false

    const wide = isFullwidthCodePoint(cp) || (cp >= 0x80 && EXTENDED_PICTOGRAPHIC_RE.test(ch))
    if (afterZwj) {
      // A ZWJ-joined emoji combines into the preceding glyph cell without adding width.
      afterZwj = false
      if (wide) continue
    }
    const w = wide ? 2 : 1
    col += w
    prevWidth = w
  }
  return col
}

export interface WidestDiffLine {
  width: number
  line: string
  /** Candidate with the most UTF-16 code units, in case a long ASCII line is wider in pixels than a CJK line of slightly larger column count. */
  longestCharLine: string
}

/**
 * Finds the maximum monospace display width (and candidate widest line) across both sides of a
 * split diff without touching the DOM.
 */
export function maxDiffLineDisplayWidth(
  oldLines: readonly string[],
  newLines: readonly string[],
  tabSize = 8,
): WidestDiffLine {
  let width = 0
  let line = ''
  let longestCharLine = ''
  const scan = (lines: readonly string[]) => {
    for (let i = 0; i < lines.length; i++) {
      const stripped = stripLineEol(lines[i]!)
      if (stripped.length > longestCharLine.length) longestCharLine = stripped
      const w = lineDisplayWidth(stripped, tabSize)
      if (w > width) {
        width = w
        line = stripped
      }
    }
  }
  scan(oldLines)
  scan(newLines)
  return { width, line, longestCharLine }
}

export const SPLIT_FIND_HORIZONTAL_MARGIN_PX = 32

/**
 * Computes the horizontal scroll offset needed to bring a match span `[hitStartX, hitEndX]`
 * (in content coordinates from the pane's left edge) into view inside a pane of `paneWidth`.
 * Leaves `currentScrollX` untouched when the match is already fully visible or when horizontal
 * scrolling is disabled (`maxScrollX <= 0`, such as short or wrapped lines).
 */
export function scrollLeftForHorizontalSpan(
  currentScrollX: number,
  maxScrollX: number,
  paneWidth: number,
  hitStartX: number,
  hitEndX: number,
  margin = SPLIT_FIND_HORIZONTAL_MARGIN_PX,
): number {
  if (maxScrollX <= 0 || paneWidth <= 0 || hitEndX <= hitStartX) return currentScrollX
  const clampedCurrent = Math.max(0, Math.min(maxScrollX, currentScrollX))
  const visibleLeft = clampedCurrent
  const visibleRight = clampedCurrent + paneWidth
  const hitWidth = hitEndX - hitStartX
  if (hitWidth <= paneWidth) {
    if (hitStartX >= visibleLeft && hitEndX <= visibleRight) return clampedCurrent
    const pad = Math.min(margin, Math.max(0, Math.floor((paneWidth - hitWidth) / 2)))
    const target =
      hitStartX < visibleLeft ? Math.floor(hitStartX - pad) : Math.ceil(hitEndX + pad - paneWidth)
    return Math.max(0, Math.min(maxScrollX, target))
  }
  if (hitStartX >= visibleLeft && hitStartX < visibleRight) return clampedCurrent
  const pad = Math.min(margin, Math.max(0, Math.floor(paneWidth / 6)))
  return Math.max(0, Math.min(maxScrollX, Math.floor(hitStartX - pad)))
}
