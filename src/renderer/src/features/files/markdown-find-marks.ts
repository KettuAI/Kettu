// Paints find highlights inside the Files pane's MarkdownReader using the CSS Custom Highlight API
// with dedicated registry names so it never clobbers FindInSession highlights in the main thread.

import {
  buildMarkdownFindIndex,
  findMarkdownMatches,
  resolveMarkdownMatchRange,
  type MarkdownFindChunk,
  type MarkdownFindIndex,
} from '@shared/markdown-find'
import { MAX_MATCH_SPANS } from '@shared/search-fold'
import { BLOCK_SELECTOR, FindHighlights } from '@renderer/lib/find-highlights'

export interface DomMarkdownFindIndex {
  nodes: Text[]
  index: MarkdownFindIndex
}

export interface DomMarkdownFindMatches {
  ranges: Range[]
  capped: boolean
}

function isSkippedText(node: Text, root: Element): boolean {
  let cur: Node | null = node.parentNode
  while (cur && cur !== root) {
    if (cur instanceof Element) {
      if (
        cur.hasAttribute('inert') ||
        cur.hasAttribute('hidden') ||
        (cur.getAttribute('aria-hidden') === 'true' && !cur.classList.contains('katex-html')) ||
        cur.classList.contains('sr-only') ||
        cur.classList.contains('kd-code-head') ||
        cur.classList.contains('katex-mathml')
      ) {
        return true
      }
    }
    cur = cur.parentNode
  }
  return false
}

/**
 * Walks visible document text nodes under `root` once and produces a folded search index cached
 * across keystrokes and match navigation so long documents avoid repeated DOM walks and reflows.
 */
export function buildDomMarkdownFindIndex(root: Element): DomMarkdownFindIndex {
  const nodes: Text[] = []
  const chunks: MarkdownFindChunk[] = []
  let prevBlock: Element | null = null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text
    if (textNode.data.length === 0 || isSkippedText(textNode, root)) continue
    const block = textNode.parentElement?.closest(BLOCK_SELECTOR) ?? root
    const blockBreakBefore = prevBlock !== null && block !== prevBlock
    prevBlock = block
    nodes.push(textNode)
    chunks.push({ text: textNode.data, blockBreakBefore })
  }
  return {
    nodes,
    index: buildMarkdownFindIndex(chunks),
  }
}

/** Computes live DOM Ranges for `query` against a cached `DomMarkdownFindIndex`. */
export function buildDomMarkdownFindMatches(
  domIndex: DomMarkdownFindIndex,
  query: string,
  limit = MAX_MATCH_SPANS,
): DomMarkdownFindMatches {
  const { spans, capped } = findMarkdownMatches(domIndex.index, query, limit)
  if (spans.length === 0) return { ranges: [], capped: false }
  const ranges: Range[] = []
  for (const span of spans) {
    const placement = resolveMarkdownMatchRange(domIndex.index, span)
    if (!placement) continue
    const startNode = domIndex.nodes[placement.startChunk]
    const endNode = domIndex.nodes[placement.endChunk]
    if (!startNode?.isConnected || !endNode?.isConnected) continue
    try {
      const range = new Range()
      range.setStart(startNode, Math.min(placement.startOffset, startNode.length))
      range.setEnd(endNode, Math.min(placement.endOffset, endNode.length))
      ranges.push(range)
    } catch {
      // Skip a range if a concurrent DOM mutation invalidated the node before the observer fired.
    }
  }
  return { ranges, capped }
}

const marks = new FindHighlights('file-find-match', 'file-find-current')

/** Paints all matched ranges under `file-find-match` and the active range under `file-find-current`. */
export function setFileFindMarks(by: object, ranges: readonly Range[], activeIndex: number): void {
  marks.set(
    by,
    ranges.filter((_, index) => index !== activeIndex),
    ranges.slice(activeIndex, activeIndex + 1),
  )
}

export function clearFileFindMarks(by: object): void {
  marks.clear(by)
}
