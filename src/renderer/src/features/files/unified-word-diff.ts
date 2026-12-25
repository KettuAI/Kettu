// Applies the shared split-diff word-highlight ranges (`computeUnifiedWordHighlights`) onto
// `@pierre/diffs` unified diff rows so unified and side-by-side views highlight the exact same
// changed tokens without marking leading indentation or unrelated phrases.

import {
  computeUnifiedWordHighlights,
  type ColRange,
  type UnifiedWordHighlights,
} from '@shared/split-diff'

export { computeUnifiedWordHighlights, type UnifiedWordHighlights }

const WORD_ATTR = 'data-kettu-word-hl'
const SIG_ATTR = 'data-kettu-word-sig'

function rangeSignature(ranges: readonly ColRange[] | undefined): string {
  if (!ranges || ranges.length === 0) return 'k:'
  return 'k:' + ranges.map(([start, end]) => `${start}:${end}`).join(',')
}

function unwrapWordHighlights(row: HTMLElement): void {
  // Strip both our own highlight wrappers and any worker-pool `[data-diff-span]` elements emitted
  // by `@pierre/diffs`, preserving inner Shiki syntax-colored spans intact.
  let existing = row.querySelectorAll<HTMLElement>(`[${WORD_ATTR}], [data-diff-span]`)
  while (existing.length > 0) {
    for (const span of existing) {
      const parent = span.parentNode
      if (!parent) continue
      while (span.firstChild) parent.insertBefore(span.firstChild, span)
      parent.removeChild(span)
    }
    existing = row.querySelectorAll<HTMLElement>(`[${WORD_ATTR}], [data-diff-span]`)
  }
  row.normalize()
}

function wrapLineRanges(row: HTMLElement, ranges: readonly ColRange[]): void {
  const doc = row.ownerDocument
  const walker = doc.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    if (text.length === 0) continue
    if (text.parentElement?.closest('[data-line-annotation]')) continue
    textNodes.push(text)
  }

  let col = 0
  let rIdx = 0
  for (const textNode of textNodes) {
    const content = textNode.data
    const nodeStart = col
    const nodeEnd = col + content.length
    col = nodeEnd

    while (rIdx < ranges.length && ranges[rIdx]![1] <= nodeStart) rIdx++
    if (rIdx >= ranges.length || ranges[rIdx]![0] >= nodeEnd) continue

    const fragment = doc.createDocumentFragment()
    let pos = 0
    let k = rIdx
    while (pos < content.length && k < ranges.length) {
      const [rStart, rEnd] = ranges[k]!
      if (rStart >= nodeEnd) break
      const segStart = Math.max(pos, rStart - nodeStart)
      const segEnd = Math.min(content.length, rEnd - nodeStart)
      if (segStart > pos) {
        fragment.appendChild(doc.createTextNode(content.slice(pos, segStart)))
      }
      if (segEnd > segStart) {
        const mark = doc.createElement('span')
        mark.setAttribute('data-diff-span', '')
        mark.setAttribute(WORD_ATTR, '')
        mark.textContent = content.slice(segStart, segEnd)
        fragment.appendChild(mark)
        pos = segEnd
      }
      if (rEnd <= nodeEnd) k++
      else break
    }
    if (pos < content.length) {
      fragment.appendChild(doc.createTextNode(content.slice(pos)))
    }
    textNode.parentNode?.replaceChild(fragment, textNode)
  }
}

/**
 * Applies `highlights` to rendered unified diff rows inside `@pierre/diffs`'s shadow root while
 * preserving Shiki syntax token spans and skipping rows whose highlight signature is unchanged.
 */
export function applyUnifiedWordHighlights(
  root: ParentNode,
  highlights: UnifiedWordHighlights,
): void {
  const rows = root.querySelectorAll<HTMLElement>(
    '[data-line][data-line-type="change-deletion"], [data-line][data-line-type="change-addition"]',
  )
  for (const row of rows) {
    const lineNum = Number(row.dataset.line)
    const map =
      row.dataset.lineType === 'change-deletion' ? highlights.deletions : highlights.additions
    const ranges = Number.isFinite(lineNum) ? map.get(lineNum) : undefined
    const sig = rangeSignature(ranges)
    const hasForeignSpan = row.querySelector(`[data-diff-span]:not([${WORD_ATTR}])`) !== null
    const hasOwnSpan = row.querySelector(`[${WORD_ATTR}]`) !== null
    const wantOwnSpan = Boolean(ranges && ranges.length > 0)
    if (!hasForeignSpan && hasOwnSpan === wantOwnSpan && row.getAttribute(SIG_ATTR) === sig) {
      continue
    }
    unwrapWordHighlights(row)
    if (ranges && ranges.length > 0) {
      wrapLineRanges(row, ranges)
    }
    row.setAttribute(SIG_ATTR, sig)
  }
}
