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

function findHunkForRange(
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

function sliceFullLines(lines: readonly string[], start: number, end: number): string[] {
  const out: string[] = []
  const lo = Math.max(1, start)
  const hi = Math.min(lines.length, end)
  for (let line = lo; line <= hi; line++) {
    out.push(stripLineEnd(lines[line - 1] ?? ''))
  }
  return out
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
  const flat = flattenHunkLines(fileDiff)

  // Mixed selection spanning deletions and additions (e.g. starting on a deleted line and ending on an added line).
  if (startSide !== endSide) {
    const startIdx = flat.findIndex((row) =>
      startSide === 'deletions' ? row.oldLine === range.start : row.newLine === range.start,
    )
    const endIdx = flat.findIndex((row) =>
      endSide === 'deletions' ? row.oldLine === range.end : row.newLine === range.end,
    )
    if (startIdx >= 0 && endIdx >= 0) {
      const loIdx = Math.min(startIdx, endIdx)
      const hiIdx = Math.max(startIdx, endIdx)
      const slice = flat.slice(loIdx, hiIdx + 1)
      const formatted = slice
        .map((row) => {
          const prefix = row.kind === 'addition' ? '+' : row.kind === 'deletion' ? '-' : ' '
          return `${prefix}${row.text}`
        })
        .join('\n')
      const newNums = slice.map((r) => r.newLine).filter((n): n is number => n !== null)
      const oldNums = slice.map((r) => r.oldLine).filter((n): n is number => n !== null)
      const lineRange: [number, number] =
        newNums.length > 0
          ? [Math.min(...newNums), Math.max(...newNums)]
          : [Math.min(...oldNums), Math.max(...oldNums)]
      return {
        path: displayPath,
        name: nameOf(displayPath),
        kind: 'diff',
        lines: lineRange,
        diffSide: 'mixed',
        hunkHeader: slice[0] ? hunkHeader(slice[0].hunk) : null,
        text: formatted,
      }
    }
  }

  const lo = Math.min(range.start, range.end)
  const hi = Math.max(range.start, range.end)
  const side: PreviewChatDiffSide = startSide === 'deletions' ? 'deletions' : 'additions'
  const hunk = findHunkForRange(fileDiff, lo, hi, side)

  // Prefer hunk lines when available so diff +/- prefixes are preserved cleanly.
  const matched = flat.filter((row) => {
    const num = side === 'deletions' ? row.oldLine : row.newLine
    return num !== null && num >= lo && num <= hi
  })

  if (matched.length > 0) {
    const hasDeletion = matched.some((row) => row.kind === 'deletion')
    const hasAddition = matched.some((row) => row.kind === 'addition')
    const effectiveSide: PreviewChatDiffSide =
      side === 'deletions'
        ? hasAddition
          ? 'mixed'
          : 'deletions'
        : hasDeletion
          ? 'mixed'
          : 'additions'
    const formatted =
      hasDeletion || hasAddition
        ? matched
            .map((row) => {
              const prefix = row.kind === 'addition' ? '+' : row.kind === 'deletion' ? '-' : ' '
              return `${prefix}${row.text}`
            })
            .join('\n')
        : matched.map((row) => row.text).join('\n')

    return {
      path: displayPath,
      name: nameOf(displayPath),
      kind: 'diff',
      lines: [lo, hi],
      diffSide: effectiveSide,
      hunkHeader: hunk ? hunkHeader(hunk) : null,
      text: formatted,
    }
  }

  // Fallback for expanded/unmodified lines outside parsed hunks when full file contents are present.
  const source = side === 'deletions' ? fileDiff.deletionLines : fileDiff.additionLines
  const lines = !fileDiff.isPartial ? sliceFullLines(source, lo, hi) : []
  const text = side === 'deletions' ? lines.map((line) => `-${line}`).join('\n') : lines.join('\n')

  return {
    path: displayPath,
    name: nameOf(displayPath),
    kind: 'diff',
    lines: [lo, hi],
    diffSide: side,
    hunkHeader: hunk ? hunkHeader(hunk) : null,
    text,
  }
}

/**
 * Measures the bounding rectangle of the currently selected `[data-selected-line]` elements inside
 * `@pierre/diffs`'s shadow root, clamped to the scroll container's visible bounds.
 */
export function measureSelectedDiffLinesRect(scroller: HTMLElement | null): AnchorRect | null {
  if (!scroller) return null
  const shadowRoot = scroller.querySelector(DIFFS_TAG_NAME)?.shadowRoot
  if (!shadowRoot) return null
  const rows = shadowRoot.querySelectorAll<HTMLElement>('[data-line][data-selected-line]')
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
 * Reads a user's mouse/keyboard text selection inside `@pierre/diffs`'s shadow DOM and maps it
 * back to line numbers, diff side, hunk header, and a clamped viewport anchor rect.
 */
export function readDiffDomSelection(
  scroller: HTMLElement | null,
  fileDiff: FileDiffMetadata,
  displayPath: string,
): DiffDomSelection | null {
  if (!scroller) return null
  const host = scroller.querySelector(DIFFS_TAG_NAME)
  const shadowRoot = host?.shadowRoot as ShadowSelectableRoot | null | undefined
  if (!shadowRoot) return null

  const winSelection = window.getSelection()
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
