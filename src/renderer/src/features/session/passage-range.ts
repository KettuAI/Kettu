// A passage of an agent message as offsets in the message's text, which find it again after the
// message renders anew, as after switching sessions or a restart.

import { sourceOfDrawn } from './markdown/formula-copy'

/** The range's start and end as offsets in the text of `message`, which contains it. */
export function passageOffsets(message: HTMLElement, range: Range): { start: number; end: number } {
  const before = document.createRange()
  before.selectNodeContents(message)
  before.setEnd(range.startContainer, range.startOffset)
  const start = before.toString().length
  return { start, end: start + range.toString().length }
}

/** The range at the offsets in the text of `message`, or null where the text ends sooner. */
export function passageRange(message: HTMLElement, start: number, end: number): Range | null {
  const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let seen = 0
  let started = false
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = (node as Text).data.length
    if (!started && start <= seen + length) {
      range.setStart(node, start - seen)
      started = true
    }
    if (started && end <= seen + length) {
      range.setEnd(node, end - seen)
      return range
    }
    seen += length
  }
  return null
}

const bare = (text: string): string => text.replace(/\s+/g, '')

/** A text node, or a formula taken as one, with its text as a passage has it. */
interface Piece {
  node: Text | Element
  /** Without white space. */
  text: string
  /** Where `text` starts in the pieces' joined text. */
  from: number
  /** Where the node starts in the message's text. */
  at: number
}

function piecesOf(message: HTMLElement): Piece[] {
  const pieces: Piece[] = []
  let from = 0
  let at = 0
  const add = (node: Text | Element, text: string, length: number): void => {
    if (text !== '') pieces.push({ node, text, from, at })
    from += text.length
    at += length
  }
  const walk = (parent: Element): void => {
    for (const node of parent.childNodes) {
      if (node instanceof Text) add(node, bare(node.data), node.data.length)
      else if (!(node instanceof Element)) continue
      else if (node.hasAttribute('data-tex')) {
        add(node, bare(sourceOfDrawn(node)), node.textContent.length)
      } else walk(node)
    }
  }
  walk(message)
  return pieces
}

/** Where the character `index` of `data`, white space not counted, is in it. */
function offsetOf(data: string, index: number): number {
  let seen = 0
  for (let i = 0; i < data.length; i++) {
    if (/\s/.test(data[i]!)) continue
    if (seen === index) return i
    seen++
  }
  return data.length
}

/**
 * The place nearest to `start` where the message, its formulas read as their sources, says
 * `wanted`. A formula drawn or finished since then moved the offsets of what follows it.
 */
function searchPassage(message: HTMLElement, wanted: string, start: number): Range | null {
  if (wanted === '') return null
  const pieces = piecesOf(message)
  const text = pieces.map((piece) => piece.text).join('')
  let best: { range: Range; away: number } | null = null
  let first = 0
  for (let hit = text.indexOf(wanted); hit !== -1; hit = text.indexOf(wanted, hit + 1)) {
    while (pieces[first]!.from + pieces[first]!.text.length <= hit) first++
    const end = hit + wanted.length
    let last = first
    while (pieces[last]!.from + pieces[last]!.text.length < end) last++
    const head = pieces[first]!
    const tail = pieces[last]!
    const range = document.createRange()
    let at = head.at
    if (head.node instanceof Text) {
      const offset = offsetOf(head.node.data, hit - head.from)
      range.setStart(head.node, offset)
      at += offset
    } else if (hit === head.from) range.setStartBefore(head.node)
    // Inside a formula's source there is nothing drawn to point at.
    else continue
    if (tail.node instanceof Text) {
      range.setEnd(tail.node, offsetOf(tail.node.data, end - tail.from - 1) + 1)
    } else if (end === tail.from + tail.text.length) range.setEndAfter(tail.node)
    else continue
    const away = Math.abs(at - start)
    if (best && away >= best.away) break
    best = { range, away }
  }
  return best?.range ?? null
}

/**
 * Whether the range is a passage quoted while formulas were still taken as the browser's text of
 * their drawing: without KaTeX's hidden source, and with MathML's letters in mathematical italics.
 */
function isDrawnText(range: Range, wanted: string): boolean {
  const content = range.cloneContents()
  for (const hidden of content.querySelectorAll('annotation, .math-copy')) hidden.remove()
  return bare(content.textContent ?? '').normalize('NFKC') === wanted.normalize('NFKC')
}

/**
 * The passage's range in `message`, when the text there is still the passage; a selection's text
 * spaces its blocks differently from the range's, so only what is not white space is compared.
 */
export function findPassage(
  message: HTMLElement,
  passage: { passage: string; start: number; end: number },
): Range | null {
  const range = passageRange(message, passage.start, passage.end)
  const wanted = bare(passage.passage)
  if (range && bare(range.toString()) === wanted) return range
  if (!message.querySelector('[data-tex]')) return null
  const found = searchPassage(message, wanted, passage.start)
  if (found) return found
  return range && isDrawnText(range, wanted) ? range : null
}
