import { untilHalfBeat } from '@renderer/lib/beat'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'

/** How long a character takes to appear once its turn has come. */
export const REVEAL_FADE_MS = 180

/** A step due within this time is left to the next half beat: a timer may fire a little early. */
const EARLY_MS = 4

/** Where a line of text is read from right to left, the reveal runs that way too. */
const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/
const INLINE = new Set(['A', 'CODE', 'DEL', 'EM', 'KBD', 'MARK', 'S', 'SPAN', 'STRONG', 'SUP'])

/** New text: its characters start to appear one by one from `start` on, the last after `over`. */
interface Reveal {
  start: number
  over: number
  /** Which way the mask slides; a formula or a rule fades in as a whole. */
  way: 'right' | 'left' | 'whole'
}

/** The caret of a reply, which waits for the text it stands behind to appear. */
interface Caret {
  block: HTMLElement
  /** In reading order: when each piece of the text appears and where its lines are. */
  text: { start: number; over: number; lines: DOMRectList; width: number }[]
}

const playing = new Map<HTMLElement, Reveal>()
const carets = new Map<Element, Caret>()
/** What each element was last played for: it is drawn again without having to appear again. */
const played = new WeakMap<HTMLElement, string>()
let timer = 0
let unsubscribe: (() => void) | null = null

/** The outermost element that holds nothing but this new text, so a chip appears with its label. */
function shownWith(mark: HTMLElement): HTMLElement {
  let shown = mark
  for (
    let parent = mark.parentElement;
    parent && INLINE.has(parent.tagName) && parent.textContent === mark.textContent;
    parent = parent.parentElement
  ) {
    shown = parent
  }
  return shown
}

function place(element: HTMLElement, { start, over, way }: Reveal, now: number): boolean {
  const done = Math.max(0, (now - start) / (over + REVEAL_FADE_MS))
  if (done >= 1) return false
  if (way === 'whole') element.style.opacity = `${1 - (1 - done) ** 4}`
  else element.style.maskPosition = `${(way === 'left' ? done : 1 - done) * 100}% 0`
  return true
}

function settle(element: HTMLElement): void {
  delete element.dataset.revealing
  for (const name of ['mask-position', '--reveal-edge', 'opacity']) {
    element.style.removeProperty(name)
  }
}

/** The block at the end of a reply that draws the caret, unless that has a line of its own. */
function caretBlock(root: Element): HTMLElement | null {
  let block = root.lastElementChild
  if (block?.tagName === 'UL' || block?.tagName === 'OL') block = block.lastElementChild
  if (!(block instanceof HTMLElement) || !/^(P|H\d|LI)$/.test(block.tagName)) return null
  return block.querySelector('ul, ol') ? null : block
}

function holdCaret(root: Element, now: number): void {
  releaseCaret(root)
  const block = caretBlock(root)
  if (!block) return
  const text: Caret['text'] = []
  for (const [element, { start, over, way }] of playing) {
    if (start + over <= now || !block.contains(element)) continue
    const lines = element.getClientRects()
    if (way === 'left' || lines.length === 0) return
    text.push({ start, over, lines, width: [...lines].reduce((sum, line) => sum + line.width, 0) })
  }
  if (text.length === 0) return
  const caret = { block, text }
  carets.set(root, caret)
  placeCaret(caret, now)
}

/** Moves the caret to the edge of what has appeared; false once that is the end of the text. */
function placeCaret({ block, text }: Caret, now: number): boolean {
  const last = text.at(-1)!
  const end = last.lines[last.lines.length - 1]!
  const at = text.findLast((piece) => piece.start <= now) ?? text[0]!
  let ahead = Math.max(0, (now - at.start) / at.over) * at.width
  if (at === last && ahead >= at.width) return false
  let line = at.lines[0]!
  for (line of at.lines) {
    if (ahead <= line.width) break
    ahead -= line.width
  }
  const x = line.left + Math.min(ahead, line.width) - end.right
  // Code is a little taller than the words beside it, which is no other line.
  const y = Math.abs(line.bottom - end.bottom) < end.height / 2 ? 0 : line.bottom - end.bottom
  block.style.setProperty('--reveal-caret', `${x.toFixed(1)}px ${y.toFixed(1)}px`)
  return true
}

function releaseCaret(root: Element): void {
  carets.get(root)?.block.style.removeProperty('--reveal-caret')
  carets.delete(root)
}

function rest(): void {
  for (const element of playing.keys()) settle(element)
  playing.clear()
  for (const root of carets.keys()) releaseCaret(root)
  clearTimeout(timer)
  timer = 0
  unsubscribe?.()
  unsubscribe = null
}

function tick(): void {
  timer = 0
  const now = performance.now()
  for (const [element, reveal] of playing) {
    if (element.isConnected && place(element, reveal, now)) continue
    settle(element)
    playing.delete(element)
  }
  for (const [root, caret] of carets) if (!placeCaret(caret, now)) releaseCaret(root)
  if (playing.size === 0) rest()
  else run()
}

/**
 * Every step draws the end of the reply again. On the half beat, that is about 33 times a second,
 * at which the soft edge still reads as one movement, in the frames the running marks are drawn in.
 */
function run(): void {
  unsubscribe ??= subscribePageVisibility((hidden) => {
    if (hidden) rest()
  })
  const now = performance.now()
  if (timer === 0) timer = window.setTimeout(tick, untilHalfBeat(now, now + EARLY_MS))
}

/**
 * Lets the text `reveal-marks.ts` marked in `root` appear from its start to its end, behind a mask
 * with a soft edge that slides over it. One element holds what was handed over at once, so the cost
 * is the same for one character and for a hundred, and no text gets a layer of its own.
 *
 * Call it in a layout effect: marked text that is new is hidden before it is painted.
 */
export function playReveals(root: Element | null | undefined): void {
  if (!root || isPageHidden()) return
  const now = performance.now()
  for (const mark of root.querySelectorAll<HTMLElement>('[data-reveal]')) {
    const times = mark.dataset.reveal!
    if (played.get(mark) === times) continue
    played.set(mark, times)
    const [start = 0, over] = times.split(' ').map(Number)
    const reveal: Reveal = {
      start,
      over: over ?? 1,
      way: over === undefined ? 'whole' : RIGHT_TO_LEFT.test(mark.textContent) ? 'left' : 'right',
    }
    const element = shownWith(mark)
    if (!place(element, reveal, now)) continue
    element.style.setProperty('--reveal-edge', (REVEAL_FADE_MS / reveal.over).toFixed(3))
    element.dataset.revealing = reveal.way
    playing.set(element, reveal)
  }
  holdCaret(root, now)
  if (playing.size > 0) run()
}
