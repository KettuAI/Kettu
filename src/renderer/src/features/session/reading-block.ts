import { drawChunk } from './markdown/chunk-window'

/**
 * The block of a reply's markdown at the top of the viewport: a paragraph, a list item, a table's
 * row, a picture. It is named by the nearest text at or above it, since a list may be split anew
 * once a reply settles and a picture has no text of its own until it loads.
 */
export interface BlockPlace {
  /** Which of the item's chunks the block is in: only those near the view are drawn. */
  chunk: number
  /** How that text starts; null when the chunk has none above the block. */
  text: string | null
  /** Where that text was among the chunk's blocks, which tells repeated texts apart. */
  index: number
  /** How many blocks below that text the block is. */
  step: number
  /** The block's top below the viewport's, and its height. */
  offset: number
  height: number
  /** What the block was laid out at: its width, and the scale of the page and its text. */
  layout: string
}

const CHUNK = '.markdown-chunk'
const BLOCKS = '.markdown-chunk > :not(ul, ol), .markdown-chunk :is(li, tr)'
const TEXT_TAG = /^(?:H[1-6]|P|LI|TR)$/
const MEDIA = 'img, video, audio, iframe'
const TEXT_LENGTH = 120

const textOf = (block: Element): string => (block.textContent ?? '').trim().slice(0, TEXT_LENGTH)

function chunksOf(item: HTMLElement): HTMLElement[] {
  return [...item.querySelectorAll<HTMLElement>(CHUNK)]
}

function blocksOf(chunk: HTMLElement): HTMLElement[] {
  return [...chunk.querySelectorAll<HTMLElement>(BLOCKS)]
}

/** The innermost block across `top`, else the first one below it. */
function blockAcross(item: HTMLElement, top: number): HTMLElement | null {
  // By chunk first: measuring a block in a chunk skipped off-screen would lay that chunk out.
  for (const chunk of chunksOf(item)) {
    if (chunk.getBoundingClientRect().bottom <= top) continue
    let across: HTMLElement | null = null
    for (const block of chunk.querySelectorAll<HTMLElement>(BLOCKS)) {
      const box = block.getBoundingClientRect()
      if (box.height <= 0 || box.bottom <= top) continue
      if (box.top > top) return across ?? block
      across = block
    }
    if (across) return across
  }
  return null
}

/** Null for an item without markdown, or one whose own top is in view, which places it already. */
export function blockAtTop(
  viewport: HTMLElement,
  item: HTMLElement,
  scale: string,
): BlockPlace | null {
  const { top } = viewport.getBoundingClientRect()
  if (item.getBoundingClientRect().top >= top) return null
  const block = blockAcross(item, top)
  return block && placeOf(viewport, item, block, scale)
}

/** The block of a reply's markdown that `node` is in, or null outside of one. */
export function blockAround(item: HTMLElement, node: Node): HTMLElement | null {
  const block = node.parentElement?.closest<HTMLElement>(BLOCKS) ?? null
  return block && item.contains(block) ? block : null
}

export function placeOf(
  viewport: HTMLElement,
  item: HTMLElement,
  block: HTMLElement,
  scale: string,
): BlockPlace {
  const { top } = viewport.getBoundingClientRect()
  const box = block.getBoundingClientRect()
  const chunks = chunksOf(item)
  const chunk = chunks.findIndex((one) => one.contains(block))
  const blocks = blocksOf(chunks[chunk]!)
  const at = blocks.indexOf(block)
  let index = at
  let text: string | null = null
  for (; index >= 0; index--) {
    const above = blocks[index]!
    if (!TEXT_TAG.test(above.tagName) || above.querySelector(MEDIA)) continue
    text = textOf(above) || null
    if (text !== null) break
  }
  const from = Math.max(0, index)
  return {
    chunk,
    text,
    index: from,
    step: at - from,
    offset: box.top - top,
    height: box.height,
    layout: layoutOf(item, scale),
  }
}

export function layoutOf(item: HTMLElement, scale: string): string {
  return `${item.clientWidth}|${scale}`
}

/**
 * Where the block is now, or null when it is gone or not rendered yet. In a chunk that is not drawn
 * it is the chunk, until that is.
 */
export function findBlock(item: HTMLElement, place: BlockPlace): HTMLElement | null {
  const chunks = chunksOf(item)
  const was = chunks[place.chunk]
  if (was && drawChunk(was)) return was
  const found = was && findIn(was, place)
  if (found || place.text === null) return found ?? null
  // The reply may have been split anew, which moves its text to a chunk nearby.
  const nearest = chunks
    .map((chunk, i) => ({ chunk, away: Math.abs(i - place.chunk) }))
    .sort((a, b) => a.away - b.away)
  for (const { chunk, away } of nearest) {
    const block = away > 0 ? findIn(chunk, place) : null
    if (block) return block
  }
  return null
}

function findIn(chunk: HTMLElement, place: BlockPlace): HTMLElement | null {
  const blocks = blocksOf(chunk)
  const { text, index, step } = place
  if (text === null) return blocks[index + step] ?? null
  const here = blocks[index]
  // The text may have been streaming still, and have grown since.
  if (here && textOf(here).startsWith(text)) return blocks[index + step] ?? null
  let same = -1
  let grown = -1
  const nearer = (i: number, than: number): boolean =>
    than < 0 || Math.abs(i - index) < Math.abs(than - index)
  blocks.forEach((block, i) => {
    const now = textOf(block)
    if (now === text && nearer(i, same)) same = i
    if (now.startsWith(text) && nearer(i, grown)) grown = i
  })
  const found = same >= 0 ? same : grown
  return found < 0 ? null : (blocks[found + step] ?? null)
}

/** How many characters of the block's text come before the start of `range`. */
export function charactersBefore(block: HTMLElement, range: Range): number {
  const before = document.createRange()
  before.setStart(block, 0)
  before.setEnd(range.startContainer, range.startOffset)
  return before.toString().length
}

/** The character after the first `count` of the block's text, or null when it has no more. */
export function characterAt(block: HTMLElement, count: number): Range | null {
  const texts = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  let left = count
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const { length } = node as Text
    if (left < length) {
      const range = document.createRange()
      range.setStart(node, left)
      range.setEnd(node, left + 1)
      return range
    }
    left -= length
  }
  return null
}
