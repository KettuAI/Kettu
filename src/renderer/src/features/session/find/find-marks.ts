// Marks the words of a find in the text of a thread with the CSS Custom Highlight API, which
// paints a background behind ranges without touching the nodes, so selecting and copying are
// unaffected and a re-render of Markdown leaves nothing behind.

import {
  buildMarkdownFindIndex,
  resolveMarkdownMatchRange,
  type MarkdownFindChunk,
} from '@shared/markdown-find'
import { matchSpans, MAX_MATCH_SPANS } from '@shared/search-fold'
import { BLOCK_SELECTOR, FindHighlights } from '@renderer/lib/find-highlights'
import { DIFF_SELECTOR, diffMatchesOf } from './find-diffs'

/**
 * What marks searchable text inside a thread entry: agent replies, user bubbles, and explicit
 * content regions of plan, tool, question, elicitation, workflow, thought, and GenUI cards.
 */
export const MESSAGE_BODY = '[data-agent-message], .ks-user__bubble, [data-search-body]'

/**
 * The outermost searchable body elements inside `root` (including `root` itself when it matches
 * `MESSAGE_BODY`), which nested markers are part of, and every diff, which no body's text holds.
 */
function searchPartsOf(root: Element): Element[] {
  const out: Element[] = root.matches(MESSAGE_BODY) ? [root] : []
  let body = out[0]
  for (const el of root.querySelectorAll(`${MESSAGE_BODY}, ${DIFF_SELECTOR}`)) {
    if (!el.matches(DIFF_SELECTOR)) {
      if (body?.contains(el)) continue
      body = el
    }
    out.push(el)
  }
  return out
}

/**
 * Finds the rendered DOM element for `entryId` inside the thread column: either a standalone
 * non-placeholder item matching `data-message-id`, or a nested entry matching `data-entry-id`
 * inside an expanded run or lookup group.
 */
export function findEntryElement(column: HTMLElement, entryId: string): HTMLElement | null {
  for (const child of column.children) {
    if (child instanceof HTMLElement && child.dataset.messageId === entryId) {
      return child.childElementCount > 0 ? child : null
    }
  }
  const nested = column.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(entryId)}"]`)
  return nested instanceof HTMLElement ? nested : null
}

/** Whether `node` sits inside an inert, hidden, aria-hidden, screen-reader-only, or MathML subtree. */
function isSkippedText(node: Text, root: Element): boolean {
  let cur: Node | null = node.parentNode
  while (cur && cur !== root) {
    if (cur instanceof Element) {
      if (
        cur.hasAttribute('inert') ||
        cur.hasAttribute('hidden') ||
        (cur.getAttribute('aria-hidden') === 'true' && !cur.classList.contains('katex-html')) ||
        cur.classList.contains('sr-only') ||
        cur.classList.contains('katex-mathml')
      ) {
        return true
      }
    }
    cur = cur.parentNode
  }
  return false
}

/** A line of a code block is an element of its own too, with no line break in its text. */
const LINE_SELECTOR = `${BLOCK_SELECTOR}, code > .block`

/**
 * Ranges over each place the folded `words` occur in the text of `root`, in document order. Text
 * runs on through inline formatting and breaks between blocks, as in a file's find.
 */
function rangesOf(root: Element, words: readonly string[], limit = MAX_MATCH_SPANS): Range[] {
  if (limit <= 0) return []
  const nodes: Text[] = []
  const chunks: MarkdownFindChunk[] = []
  let parent: Element | null = null
  let block: Element | null = null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text
    if (textNode.length === 0 || isSkippedText(textNode, root)) continue
    const before = block
    if (textNode.parentElement !== parent) {
      parent = textNode.parentElement
      block = parent?.closest(LINE_SELECTOR) ?? root
    }
    nodes.push(textNode)
    chunks.push({ text: textNode.data, blockBreakBefore: block !== before })
  }
  if (nodes.length === 0) return []

  const index = buildMarkdownFindIndex(chunks)
  const out: Range[] = []
  for (const span of matchSpans(index.folded.text, words, limit)) {
    const place = resolveMarkdownMatchRange(index, span)
    if (!place) continue
    const range = new Range()
    range.setStart(nodes[place.startChunk]!, place.startOffset)
    range.setEnd(nodes[place.endChunk]!, place.endOffset)
    out.push(range)
  }
  return out
}

/**
 * Each occurrence of `words` in the text and the diffs inside `entry`, in document order and capped
 * at `limit`. One is a single range, or two where a side by side diff shows its line in both columns.
 */
export function entryMatchesOf(
  entry: Element,
  words: readonly string[],
  limit = MAX_MATCH_SPANS,
): Range[][] {
  const out: Range[][] = []
  for (const part of searchPartsOf(entry)) {
    const remaining = limit - out.length
    if (remaining <= 0) break
    const matches = part.matches(DIFF_SELECTOR)
      ? diffMatchesOf(part, (column) => rangesOf(column, words, remaining))
      : rangesOf(part, words, remaining).map((range) => [range])
    out.push(...matches.slice(0, remaining))
  }
  return out
}

const marks = new FindHighlights('find-match', 'find-current')

/** Paints `others` as found and `current` as the match stepped to. */
export function setMarks(by: object, others: readonly Range[], current: readonly Range[]): void {
  marks.set(by, others, current)
}

export function clearMarks(by: object): void {
  marks.clear(by)
}
