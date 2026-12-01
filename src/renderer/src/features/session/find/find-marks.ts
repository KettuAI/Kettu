// Marks the words of a find in the text of a thread with the CSS Custom Highlight API, which
// paints a background behind ranges without touching the nodes, so selecting and copying are
// unaffected and a re-render of Markdown leaves nothing behind.

import { fold, matchSpans, MAX_MATCH_SPANS } from '@shared/search-fold'

const MATCH = 'find-match'
const CURRENT = 'find-current'

/**
 * What marks searchable text inside a thread entry: agent replies, user bubbles, and explicit
 * content regions of plan, tool, question, elicitation, workflow, thought, and GenUI cards.
 */
export const MESSAGE_BODY = '[data-agent-message], .ks-user__bubble, [data-search-body]'

export const marksSupported = (): boolean =>
  typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'

/**
 * Returns the outermost searchable body elements inside `root` (including `root` itself when it
 * matches `MESSAGE_BODY`), avoiding duplicate ranges from nested markers.
 */
export function searchBodiesOf(root: Element): Element[] {
  const out: Element[] = []
  if (root.matches(MESSAGE_BODY)) return [root]
  for (const el of root.querySelectorAll(MESSAGE_BODY)) {
    if (!out.some((parent) => parent.contains(el))) out.push(el)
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

/** Whether `node` sits inside an inert, hidden, aria-hidden, or screen-reader-only subtree. */
function isSkippedText(node: Text, root: Element): boolean {
  let cur: Node | null = node.parentNode
  while (cur && cur !== root) {
    if (cur instanceof Element) {
      if (
        cur.hasAttribute('inert') ||
        cur.hasAttribute('hidden') ||
        cur.getAttribute('aria-hidden') === 'true' ||
        cur.classList.contains('sr-only')
      ) {
        return true
      }
    }
    cur = cur.parentNode
  }
  return false
}

/** Ranges over each place the folded `words` occur in the text of `root`, in document order. */
export function rangesOf(
  root: Element,
  words: readonly string[],
  limit = MAX_MATCH_SPANS,
): Range[] {
  if (limit <= 0) return []
  const nodes: Text[] = []
  const starts: number[] = []
  let text = ''
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text
    if (isSkippedText(textNode, root)) continue
    nodes.push(textNode)
    starts.push(text.length)
    text += textNode.data
  }
  if (nodes.length === 0) return []
  const folded = fold(text)

  // The node an offset of the joined text is in; one that ends a range belongs to the node before.
  const place = (offset: number, ends: boolean): [Text, number] => {
    let low = 0
    let high = nodes.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (ends ? starts[mid]! < offset : starts[mid]! <= offset) low = mid
      else high = mid - 1
    }
    const node = nodes[low]!
    return [node, Math.min(offset - starts[low]!, node.length)]
  }

  const out: Range[] = []
  for (const { start, end } of matchSpans(folded.text, words, limit)) {
    const range = new Range()
    range.setStart(...place(folded.from[start]!, false))
    range.setEnd(...place(folded.from[end]!, true))
    out.push(range)
  }
  return out
}

/**
 * Ranges over each occurrence of `words` across all searchable bodies inside `entry`,
 * ordered in document order and capped at `limit`.
 */
export function entryRangesOf(
  entry: Element,
  words: readonly string[],
  limit = MAX_MATCH_SPANS,
): Range[] {
  const out: Range[] = []
  for (const body of searchBodiesOf(entry)) {
    const remaining = limit - out.length
    if (remaining <= 0) break
    out.push(...rangesOf(body, words, remaining))
  }
  return out
}

/** Whoever set the marks last, so a find that closes clears only its own. */
let owner: object | null = null

/** Paints `others` as found and `current` as the match stepped to. */
export function setMarks(by: object, others: readonly Range[], current: readonly Range[]): void {
  if (!marksSupported()) return
  owner = by
  CSS.highlights.set(MATCH, new Highlight(...others))
  CSS.highlights.set(CURRENT, new Highlight(...current))
}

export function clearMarks(by: object): void {
  if (!marksSupported() || owner !== by) return
  owner = null
  CSS.highlights.delete(MATCH)
  CSS.highlights.delete(CURRENT)
}
