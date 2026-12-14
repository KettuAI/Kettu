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

const FILE_FIND_MATCH = 'file-find-match'
const FILE_FIND_CURRENT = 'file-find-current'

const BLOCK_SELECTOR =
  'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, tr, td, th, dt, dd, summary, figcaption, div, section, article, aside, header, footer'

export interface DomMarkdownFindIndex {
  nodes: Text[]
  index: MarkdownFindIndex
}

export interface DomMarkdownFindMatches {
  ranges: Range[]
  capped: boolean
}

export const fileFindMarksSupported = (): boolean =>
  typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'

function isSkippedText(node: Text, root: Element): boolean {
  let cur: Node | null = node.parentNode
  while (cur && cur !== root) {
    if (cur instanceof Element) {
      if (
        cur.hasAttribute('inert') ||
        cur.hasAttribute('hidden') ||
        cur.getAttribute('aria-hidden') === 'true' ||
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

/** Whoever painted file-find highlights last, so closing/unmounting clears only its own. */
let owner: object | null = null

/** Paints all matched ranges under `file-find-match` and the active range under `file-find-current`. */
export function setFileFindMarks(by: object, ranges: readonly Range[], activeIndex: number): void {
  if (!fileFindMarksSupported()) return
  owner = by
  if (ranges.length === 0) {
    CSS.highlights.delete(FILE_FIND_MATCH)
    CSS.highlights.delete(FILE_FIND_CURRENT)
    return
  }
  const others: Range[] = []
  const current: Range[] = []
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!
    if (i === activeIndex) current.push(range)
    else others.push(range)
  }
  if (others.length > 0) CSS.highlights.set(FILE_FIND_MATCH, new Highlight(...others))
  else CSS.highlights.delete(FILE_FIND_MATCH)
  if (current.length > 0) CSS.highlights.set(FILE_FIND_CURRENT, new Highlight(...current))
  else CSS.highlights.delete(FILE_FIND_CURRENT)
}

export function clearFileFindMarks(by: object): void {
  if (!fileFindMarksSupported() || owner !== by) return
  owner = null
  CSS.highlights.delete(FILE_FIND_MATCH)
  CSS.highlights.delete(FILE_FIND_CURRENT)
}
