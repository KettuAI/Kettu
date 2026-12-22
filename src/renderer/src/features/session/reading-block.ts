/**
 * The block of a reply's markdown at the top of the viewport: a paragraph, a list item, a table's
 * row, a picture. It is named by the nearest text at or above it, since a list may be split anew
 * once a reply settles and a picture has no text of its own until it loads.
 */
export interface BlockPlace {
  /** How that text starts; null when the reply has none above the block. */
  text: string | null
  /** Where that text was among the reply's blocks, which tells repeated texts apart. */
  index: number
  /** How many blocks below that text the block is. */
  step: number
  /** The block's top below the viewport's, and its height. */
  offset: number
  height: number
  /** What the block was laid out at: its width, and the scale of the page and its text. */
  layout: string
}

const BLOCKS = '.markdown-chunk > :not(ul, ol), .markdown-chunk :is(li, tr)'
const TEXT_TAG = /^(?:H[1-6]|P|LI|TR)$/
const MEDIA = 'img, video, audio, iframe'
const TEXT_LENGTH = 120

const textOf = (block: Element): string => (block.textContent ?? '').trim().slice(0, TEXT_LENGTH)

function blocksOf(item: HTMLElement): HTMLElement[] {
  return [...item.querySelectorAll<HTMLElement>(BLOCKS)]
}

/** The innermost block across `top`, else the first one below it. */
function blockAcross(item: HTMLElement, top: number): HTMLElement | null {
  // By chunk first: measuring a block in a chunk skipped off-screen would lay that chunk out.
  for (const chunk of item.querySelectorAll<HTMLElement>('.markdown-chunk')) {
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
  if (!block) return null
  const box = block.getBoundingClientRect()
  const blocks = blocksOf(item)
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

/** Where the block is now, or null when it is gone or not rendered yet. */
export function findBlock(item: HTMLElement, place: BlockPlace): HTMLElement | null {
  const blocks = blocksOf(item)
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
