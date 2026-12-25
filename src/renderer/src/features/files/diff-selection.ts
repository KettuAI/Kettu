// Extracts structured code/diff context and viewport anchor rectangles from selections inside
// `@pierre/diffs` (both gutter line-number selections and mouse text selections inside shadow DOM).

import {
  DIFFS_TAG_NAME,
  type FileDiffMetadata,
  type Hunk,
  type SelectedLineRange,
} from '@pierre/diffs'
import type { PreviewChatContextInput, PreviewChatDiffSide } from '@renderer/stores/preview-chat'
import { clampRectToBounds, type AnchorRect } from './file-note-model'
import { hunkHeader } from './hunk-header'
import { nameOf } from './paths'

interface AnnotatedDiffLine {
  kind: 'context' | 'addition' | 'deletion'
  oldLine: number | null
  newLine: number | null
  text: string
  hunk: Hunk
}

function stripLineEnd(line: string): string {
  return line.replace(/\r?\n$/, '')
}

/** Flattens a parsed `FileDiffMetadata`'s hunks into ordered lines with old/new line numbers. */
function flattenHunkLines(fileDiff: FileDiffMetadata): AnnotatedDiffLine[] {
  const out: AnnotatedDiffLine[] = []
  for (const hunk of fileDiff.hunks) {
    let oldLine = hunk.deletionStart
    let newLine = hunk.additionStart
    for (const block of hunk.hunkContent) {
      if (block.type === 'context') {
        for (let i = 0; i < block.lines; i++) {
          const raw =
            fileDiff.additionLines[block.additionLineIndex + i] ??
            fileDiff.deletionLines[block.deletionLineIndex + i] ??
            ''
          out.push({
            kind: 'context',
            oldLine,
            newLine,
            text: stripLineEnd(raw),
            hunk,
          })
          oldLine++
          newLine++
        }
      } else {
        for (let i = 0; i < block.deletions; i++) {
          const raw = fileDiff.deletionLines[block.deletionLineIndex + i] ?? ''
          out.push({
            kind: 'deletion',
            oldLine,
            newLine: null,
            text: stripLineEnd(raw),
            hunk,
          })
          oldLine++
        }
        for (let i = 0; i < block.additions; i++) {
          const raw = fileDiff.additionLines[block.additionLineIndex + i] ?? ''
          out.push({
            kind: 'addition',
            oldLine: null,
            newLine,
            text: stripLineEnd(raw),
            hunk,
          })
          newLine++
        }
      }
    }
  }
  return out
}

export function findHunkForRange(
  fileDiff: FileDiffMetadata,
  start: number,
  end: number,
  side: 'additions' | 'deletions',
): Hunk | null {
  for (const hunk of fileDiff.hunks) {
    const hunkStart = side === 'deletions' ? hunk.deletionStart : hunk.additionStart
    const hunkCount = side === 'deletions' ? hunk.deletionCount : hunk.additionCount
    const hunkEnd = hunkStart + Math.max(0, hunkCount - 1)
    if (start <= hunkEnd && end >= hunkStart) return hunk
  }
  return null
}

type SelectionSide = 'additions' | 'deletions'

/** Unchanged lines outside every hunk, from these numbers on; the last run of a patch has no end. */
interface UnchangedRun {
  oldStart: number
  newStart: number
  count: number
}

type DiffPart = { rows: AnnotatedDiffLine[] } | UnchangedRun

/** One selected line, or the lines of a run whose text the diff does not have. */
type SelectedRow =
  | (Omit<AnnotatedDiffLine, 'hunk'> & { hunk: Hunk | null })
  | { kind: 'missing'; oldLine: number; newLine: number; count: number }

/** The whole file in order: its hunks and the unchanged lines around them. */
function diffParts(fileDiff: FileDiffMetadata): DiffPart[] {
  const byHunk = new Map<Hunk, AnnotatedDiffLine[]>()
  for (const row of flattenHunkLines(fileDiff)) {
    const rows = byHunk.get(row.hunk)
    if (rows) rows.push(row)
    else byHunk.set(row.hunk, [row])
  }
  const parts: DiffPart[] = []
  let oldStart = 1
  let newStart = 1
  const unchanged = (count: number): void => {
    if (count > 0) parts.push({ oldStart, newStart, count })
  }
  for (const hunk of fileDiff.hunks) {
    // A side without lines in the hunk is named by the line before it.
    const oldAt = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0)
    const newAt = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0)
    unchanged(newAt - newStart)
    parts.push({ rows: byHunk.get(hunk) ?? [] })
    oldStart = oldAt + hunk.deletionCount
    newStart = newAt + hunk.additionCount
  }
  unchanged(fileDiff.isPartial ? Infinity : fileDiff.additionLines.length - newStart + 1)
  return parts
}

interface DiffPosition {
  part: number
  offset: number
}

/** Where a side's line is, or the file's last place when it is past the end. */
function positionOf(parts: readonly DiffPart[], line: number, side: SelectionSide): DiffPosition {
  let last: DiffPosition = { part: 0, offset: 0 }
  for (const [part, lines] of parts.entries()) {
    if ('rows' in lines) {
      const offset = lines.rows.findIndex(
        (row) => (side === 'deletions' ? row.oldLine : row.newLine) === line,
      )
      if (offset >= 0) return { part, offset }
      last = { part, offset: Math.max(0, lines.rows.length - 1) }
    } else {
      const offset = line - (side === 'deletions' ? lines.oldStart : lines.newStart)
      if (offset < lines.count && offset >= 0) return { part, offset }
      last = { part, offset: lines.count - 1 }
    }
  }
  return last
}

/** The lines from one place to another, in either direction, in the order of the file. */
function rowsBetween(
  fileDiff: FileDiffMetadata,
  start: { line: number; side: SelectionSide },
  end: { line: number; side: SelectionSide },
): SelectedRow[] {
  const parts = diffParts(fileDiff)
  if (parts.length === 0) return []
  let from = positionOf(parts, start.line, start.side)
  let to = positionOf(parts, end.line, end.side)
  if (from.part > to.part || (from.part === to.part && from.offset > to.offset)) {
    ;[from, to] = [to, from]
  }
  const out: SelectedRow[] = []
  for (let index = from.part; index <= to.part; index++) {
    const part = parts[index]!
    const first = index === from.part ? from.offset : 0
    if ('rows' in part) {
      const end = index === to.part ? to.offset + 1 : part.rows.length
      for (let i = first; i < end; i++) out.push(part.rows[i]!)
      continue
    }
    const count = (index === to.part ? to.offset + 1 : part.count) - first
    const oldLine = part.oldStart + first
    const newLine = part.newStart + first
    if (fileDiff.isPartial) {
      out.push({ kind: 'missing', oldLine, newLine, count })
      continue
    }
    for (let i = 0; i < count; i++) {
      out.push({
        kind: 'context',
        oldLine: oldLine + i,
        newLine: newLine + i,
        text: stripLineEnd(fileDiff.additionLines[newLine + i - 1] ?? ''),
        hunk: null,
      })
    }
  }
  return out
}

/** The rows as text, with the marks of a diff when any of them changed. */
function formatRows(rows: readonly SelectedRow[], side: SelectionSide): string {
  const changed = rows.some((row) => row.kind === 'addition' || row.kind === 'deletion')
  return rows
    .map((row) => {
      if (row.kind === 'missing') {
        const first = side === 'deletions' ? row.oldLine : row.newLine
        const last = first + row.count - 1
        const version = side === 'deletions' ? ' of the old version' : ''
        return first === last
          ? `[Line ${first}${version} is missing: the full file could not be read]`
          : `[Lines ${first}-${last}${version} are missing: the full file could not be read]`
      }
      const prefix = row.kind === 'addition' ? '+' : row.kind === 'deletion' ? '-' : ' '
      return changed ? `${prefix}${row.text}` : row.text
    })
    .join('\n')
}

/** The first and last line number the rows have on one side, or null without any. */
function lineSpan(rows: readonly SelectedRow[], side: SelectionSide): [number, number] | null {
  let span: [number, number] | null = null
  for (const row of rows) {
    const first = side === 'deletions' ? row.oldLine : row.newLine
    if (first === null) continue
    const last = row.kind === 'missing' ? first + row.count - 1 : first
    span = span ? [span[0], last] : [first, last]
  }
  return span
}

/**
 * Extracts a structured `PreviewChatContextInput` for the `changeIndex`-th change run of
 * `fileDiff` (matching `diffChanges(fileDiff).list[changeIndex]`), carrying both removed and added
 * lines and exact line numbers even for partial patches.
 */
export function extractDiffChangeContext(
  fileDiff: FileDiffMetadata,
  changeIndex: number,
  displayPath: string,
): PreviewChatContextInput | null {
  if (changeIndex < 0) return null
  let index = 0
  for (const hunk of fileDiff.hunks) {
    const firstDeletion = hunk.deletionStart + (hunk.deletionCount === 0 ? 1 : 0)
    const firstAddition = hunk.additionStart + (hunk.additionCount === 0 ? 1 : 0)
    for (const block of hunk.hunkContent) {
      if (block.type !== 'change') continue
      if (index !== changeIndex) {
        index++
        continue
      }
      const deletionStart = firstDeletion + block.deletionLineIndex - hunk.deletionLineIndex
      const additionStart = firstAddition + block.additionLineIndex - hunk.additionLineIndex
      const rows: string[] = []
      for (let i = 0; i < block.deletions; i++) {
        rows.push(`-${stripLineEnd(fileDiff.deletionLines[block.deletionLineIndex + i] ?? '')}`)
      }
      for (let i = 0; i < block.additions; i++) {
        rows.push(`+${stripLineEnd(fileDiff.additionLines[block.additionLineIndex + i] ?? '')}`)
      }
      const lines: [number, number] | null =
        block.additions > 0
          ? [additionStart, additionStart + block.additions - 1]
          : block.deletions > 0
            ? [deletionStart, deletionStart + block.deletions - 1]
            : null
      const diffSide: PreviewChatDiffSide =
        block.additions > 0 && block.deletions > 0
          ? 'mixed'
          : block.additions > 0
            ? 'additions'
            : 'deletions'
      return {
        path: displayPath,
        name: nameOf(displayPath),
        kind: 'diff',
        lines,
        diffSide,
        hunkHeader: hunkHeader(hunk),
        text: rows.join('\n'),
      }
    }
  }
  return null
}

/**
 * Extracts a structured `PreviewChatContextInput` from a `@pierre/diffs` gutter line selection,
 * supporting addition/context ranges, deletion-only ranges, and mixed ranges spanning a hunk.
 */
export function extractDiffSelectionContext(
  fileDiff: FileDiffMetadata,
  range: SelectedLineRange | null,
  displayPath: string,
): PreviewChatContextInput | null {
  if (!range) return null
  const startSide = range.side ?? 'additions'
  const endSide = range.endSide ?? startSide
  const rows = rowsBetween(
    fileDiff,
    { line: range.start, side: startSide },
    { line: range.end, side: endSide },
  )

  // Mixed selection spanning deletions and additions (e.g. starting on a deleted line and ending on an added line).
  if (startSide !== endSide) {
    const first = rows.find((row) => row.kind !== 'missing' && row.hunk !== null)
    return {
      path: displayPath,
      name: nameOf(displayPath),
      kind: 'diff',
      lines: lineSpan(rows, 'additions') ?? lineSpan(rows, 'deletions'),
      diffSide: 'mixed',
      hunkHeader: first && first.kind !== 'missing' && first.hunk ? hunkHeader(first.hunk) : null,
      text: formatRows(rows, 'additions'),
    }
  }

  const lo = Math.min(range.start, range.end)
  const hi = Math.max(range.start, range.end)
  const hunk = findHunkForRange(fileDiff, lo, hi, startSide)
  // The other side's changed lines have no number on this one, so they were not selected.
  const own = rows.filter((row) => (startSide === 'deletions' ? row.oldLine : row.newLine) !== null)
  return {
    path: displayPath,
    name: nameOf(displayPath),
    kind: 'diff',
    lines: [lo, hi],
    diffSide: startSide,
    hunkHeader: hunk ? hunkHeader(hunk) : null,
    text: formatRows(own, startSide),
  }
}

/**
 * Measures the bounding rectangle of the currently selected `[data-selected-line]` elements inside
 * either the custom side-by-side split view or `@pierre/diffs`'s shadow root, clamped to the scroll
 * container's visible bounds.
 */
export function measureSelectedDiffLinesRect(scroller: HTMLElement | null): AnchorRect | null {
  if (!scroller) return null
  const splitRows = scroller.querySelectorAll<HTMLElement>('[data-split-row][data-selected-line]')
  const shadowRoot =
    splitRows.length === 0 ? scroller.querySelector(DIFFS_TAG_NAME)?.shadowRoot : null
  const rows =
    splitRows.length > 0
      ? splitRows
      : (shadowRoot?.querySelectorAll<HTMLElement>('[data-line][data-selected-line]') ?? [])
  if (rows.length === 0) return null

  const bounds = scroller.getBoundingClientRect()
  if (bounds.width <= 0 || bounds.height <= 0) return null

  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const row of rows) {
    const rect = row.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue
    left = Math.min(left, rect.left)
    top = Math.min(top, rect.top)
    right = Math.max(right, rect.right)
    bottom = Math.max(bottom, rect.bottom)
  }
  if (!Number.isFinite(top)) return null
  if (bottom <= bounds.top || top >= bounds.bottom) return null

  return clampRectToBounds({ left, top, right, bottom }, bounds)
}

interface ShadowSelectableRoot extends ShadowRoot {
  getSelection?: () => Selection | null
}

function lineElementOf(node: Node | null): HTMLElement | null {
  if (!node) return null
  const el = node instanceof HTMLElement ? node : node.parentElement
  return el?.closest<HTMLElement>('[data-line]') ?? null
}

export interface DiffDomSelection {
  key: string
  context: PreviewChatContextInput
  rect: AnchorRect
}

/**
 * Reads a user's mouse/keyboard text selection inside either the side-by-side split view or
 * `@pierre/diffs`'s shadow DOM and maps it back to line numbers, diff side, hunk header, and a
 * clamped viewport anchor rect.
 */
export function readDiffDomSelection(
  scroller: HTMLElement | null,
  fileDiff: FileDiffMetadata,
  displayPath: string,
): DiffDomSelection | null {
  if (!scroller) return null
  const winSelection = window.getSelection()
  const isSplit =
    scroller.closest('[data-split-diff]') !== null ||
    scroller.querySelector('[data-split-row]') !== null

  if (isSplit) {
    if (!winSelection || winSelection.isCollapsed || winSelection.rangeCount === 0) return null
    const range = winSelection.getRangeAt(0)
    if (!scroller.contains(range.startContainer) || !scroller.contains(range.endContainer)) {
      return null
    }
    const text = winSelection.toString().trim()
    if (!text) return null
    const bounds = scroller.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0) return null
    const rawRect = range.getBoundingClientRect()
    if (rawRect.width === 0 && rawRect.height === 0) return null
    if (rawRect.bottom <= bounds.top || rawRect.top >= bounds.bottom) return null

    const startLineEl = lineElementOf(range.startContainer)
    const endLineEl = lineElementOf(range.endContainer)
    const pane = startLineEl?.closest<HTMLElement>('[data-side]')
    const paneSide = pane?.dataset.side === 'left' ? 'deletions' : 'additions'
    const allRows = Array.from((pane ?? scroller).querySelectorAll<HTMLElement>('[data-split-row]'))
    const matchedRows: HTMLElement[] = []
    const lineTypes = new Set<string>()
    for (const row of allRows) {
      if (range.intersectsNode(row)) {
        matchedRows.push(row)
        const type = row.getAttribute('data-line-type')
        if (type) lineTypes.add(type)
      }
    }
    const startNum = startLineEl ? Number(startLineEl.getAttribute('data-line')) : NaN
    const endNum = endLineEl ? Number(endLineEl.getAttribute('data-line')) : NaN
    let lines: [number, number] | null = null
    if (Number.isFinite(startNum) && startNum > 0 && Number.isFinite(endNum) && endNum > 0) {
      lines = [Math.min(startNum, endNum), Math.max(startNum, endNum)]
    } else if (matchedRows.length > 0) {
      const nums = matchedRows
        .map((row) => Number(row.getAttribute('data-line')))
        .filter((n) => Number.isFinite(n) && n > 0)
      if (nums.length > 0) lines = [Math.min(...nums), Math.max(...nums)]
    }
    const diffSide: PreviewChatDiffSide = paneSide
    const hunk = lines ? findHunkForRange(fileDiff, lines[0], lines[1], paneSide) : null
    const hasDel = lineTypes.has('change-deletion')
    const hasAdd = lineTypes.has('change-addition')
    let excerpt = text
    if ((hasDel || hasAdd) && matchedRows.length > 1) {
      excerpt = matchedRows
        .map((row) => {
          const type = row.getAttribute('data-line-type')
          const prefix = type === 'change-addition' ? '+' : type === 'change-deletion' ? '-' : ' '
          return `${prefix}${stripLineEnd(row.textContent ?? '')}`
        })
        .join('\n')
    }
    const rect = clampRectToBounds(
      { left: rawRect.left, top: rawRect.top, right: rawRect.right, bottom: rawRect.bottom },
      bounds,
    )
    return {
      key: `${lines?.join('-') ?? 'text'}:${diffSide}:${excerpt}`,
      context: {
        path: displayPath,
        name: nameOf(displayPath),
        kind: 'diff',
        lines,
        diffSide,
        hunkHeader: hunk ? hunkHeader(hunk) : null,
        text: excerpt,
      },
      rect,
    }
  }

  const host = scroller.querySelector(DIFFS_TAG_NAME)
  const shadowRoot = host?.shadowRoot as ShadowSelectableRoot | null | undefined
  if (!shadowRoot) return null

  let range: Range | null = null
  let text = ''

  if (winSelection && typeof winSelection.getComposedRanges === 'function') {
    const composed = winSelection.getComposedRanges({ shadowRoots: [shadowRoot] })?.[0]
    if (
      composed &&
      !composed.collapsed &&
      shadowRoot.contains(composed.startContainer) &&
      shadowRoot.contains(composed.endContainer)
    ) {
      const liveRange = document.createRange()
      try {
        liveRange.setStart(composed.startContainer, composed.startOffset)
        liveRange.setEnd(composed.endContainer, composed.endOffset)
        range = liveRange
        text = liveRange.toString().trim()
      } catch {
        range = null
      }
    }
  }

  if (!range) {
    const shadowSelection = shadowRoot.getSelection?.()
    if (shadowSelection && !shadowSelection.isCollapsed && shadowSelection.rangeCount > 0) {
      const candidate = shadowSelection.getRangeAt(0)
      if (shadowRoot.contains(candidate.commonAncestorContainer)) {
        range = candidate
        text = shadowSelection.toString().trim()
      }
    }
  }

  if (!range || !text) return null

  const bounds = scroller.getBoundingClientRect()
  if (bounds.width <= 0 || bounds.height <= 0) return null
  const rawRect = range.getBoundingClientRect()
  if (rawRect.width === 0 && rawRect.height === 0) return null
  if (rawRect.bottom <= bounds.top || rawRect.top >= bounds.bottom) return null

  const startLineEl = lineElementOf(range.startContainer)
  const endLineEl = lineElementOf(range.endContainer)
  const startNum = startLineEl ? Number(startLineEl.getAttribute('data-line')) : NaN
  const endNum = endLineEl ? Number(endLineEl.getAttribute('data-line')) : NaN

  const lineTypes = new Set<string>()
  const allRows = Array.from(shadowRoot.querySelectorAll<HTMLElement>('[data-line]'))
  const matchedRows: HTMLElement[] = []
  for (const row of allRows) {
    if (range.intersectsNode(row)) {
      matchedRows.push(row)
      const type = row.getAttribute('data-line-type')
      if (type) lineTypes.add(type)
    }
  }

  const hasDel = lineTypes.has('change-deletion')
  const hasAdd = lineTypes.has('change-addition')
  const diffSide: PreviewChatDiffSide =
    hasDel && hasAdd ? 'mixed' : hasDel ? 'deletions' : 'additions'

  let lines: [number, number] | null = null
  if (Number.isFinite(startNum) && startNum > 0 && Number.isFinite(endNum) && endNum > 0) {
    lines = [Math.min(startNum, endNum), Math.max(startNum, endNum)]
  } else if (matchedRows.length > 0) {
    const nums = matchedRows
      .map((row) => Number(row.getAttribute('data-line')))
      .filter((n) => Number.isFinite(n) && n > 0)
    if (nums.length > 0) lines = [Math.min(...nums), Math.max(...nums)]
  }

  const hunk = lines
    ? findHunkForRange(
        fileDiff,
        lines[0],
        lines[1],
        diffSide === 'deletions' ? 'deletions' : 'additions',
      )
    : null

  // For multi-line diff selections containing changes, annotate each line with +/-/space.
  let excerpt = text
  if ((hasDel || hasAdd) && matchedRows.length > 1) {
    excerpt = matchedRows
      .map((row) => {
        const type = row.getAttribute('data-line-type')
        const prefix = type === 'change-addition' ? '+' : type === 'change-deletion' ? '-' : ' '
        return `${prefix}${stripLineEnd(row.textContent ?? '')}`
      })
      .join('\n')
  }

  const rect = clampRectToBounds(
    {
      left: rawRect.left,
      top: rawRect.top,
      right: rawRect.right,
      bottom: rawRect.bottom,
    },
    bounds,
  )

  return {
    key: `${lines?.join('-') ?? 'text'}:${diffSide}:${excerpt}`,
    context: {
      path: displayPath,
      name: nameOf(displayPath),
      kind: 'diff',
      lines,
      diffSide,
      hunkHeader: hunk ? hunkHeader(hunk) : null,
      text: excerpt,
    },
    rect,
  }
}
