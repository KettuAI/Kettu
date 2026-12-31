import type { RefObject } from 'react'
import type { BlockProps } from 'streamdown'

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

type AnimatePlugin = NonNullable<BlockProps['animatePlugin']>

export interface RevealMarks extends AnimatePlugin {
  /** Counts the text of the next pass as shown before. */
  seed: () => void
}

/** The text that went to the renderer last: when, and for how long, the reveal plays it out. */
export interface Handover {
  /** Counts up, so a block that is rendered twice for the same text takes its turn once. */
  pass: number
  start: number
  over: number
  chars: number
  /** How many of the characters belong to the blocks drawn so far, which come first. */
  taken: number
}

/** Notes that `chars` characters went over at `now` and that more follow after `step` ms. */
export function handOver(handover: Handover, now: number, step: number, chars: number): void {
  // What is still being played out comes first, but never holds the new text up for long.
  const start = Math.max(now, Math.min(handover.start + handover.over, now + step / 2))
  handover.pass += 1
  handover.start = start
  handover.over = now + step - start
  handover.chars = chars
  handover.taken = 0
}

/** The text one hand-over added: from this character on, played out from `start` for `over` ms. */
interface Batch {
  from: number
  start: number
  over: number
}

interface Shown {
  length: number
  batches: readonly Batch[]
}

// Their text is no prose: code has its own rendering, and a picture is drawn.
const APART = new Set(['pre', 'svg'])

const isFormula = ({ tagName, properties }: HastNode): boolean =>
  tagName === 'code' &&
  Array.isArray(properties?.className) &&
  properties.className.includes('language-math')

/** Whether the node appears as a whole, as one character of the text. */
const isPiece = (node: HastNode): boolean =>
  node.tagName === 'hr' || node.tagName === 'img' || isFormula(node)

function textLength(node: HastNode): number {
  if (node.type === 'text') return node.value?.length ?? 0
  if (node.type === 'element') {
    if (isPiece(node)) return 1
    if (APART.has(node.tagName ?? '')) return 0
  }
  let length = 0
  for (const child of node.children ?? []) length += textLength(child)
  return length
}

/**
 * Wraps the text each hand-over added in an element of its own and says when it is played out, for
 * `reveal-motion.ts`. An element keeps its text for as long as the block is written, so what is
 * selected stays selected and nothing already shown is drawn again.
 *
 * The characters of a block are counted in reading order, which survives an unfinished emphasis or
 * link turning into a finished one. What a pass works out counts only once it was committed, since
 * React may render a block again or drop the result.
 */
export function createRevealMarks(handover: RefObject<Handover>): RevealMarks {
  let committed: Shown = { length: 0, batches: [] }
  let pending = committed
  let turn = { pass: -1, before: 0 }

  /** The batch of the `added` characters after the first `from`, in the turn of this block. */
  const nextBatch = (from: number, added: number): Batch => {
    const text = handover.current
    if (turn.pass !== text.pass) {
      turn = { pass: text.pass, before: text.taken }
      text.taken += added
    }
    const share = text.over / Math.max(1, text.chars, turn.before + added)
    return { from, start: text.start + turn.before * share, over: added * share }
  }

  const transform = (tree: HastNode): void => {
    const length = textLength(tree)
    const kept = committed.batches.filter((batch) => batch.from < length)
    const batches =
      length > committed.length
        ? [...kept, nextBatch(committed.length, length - committed.length)]
        : kept
    pending = { length, batches }
    if (batches.length === 0) return

    let at = 0
    let current = 0
    const endOf = (index: number): number => batches[index + 1]?.from ?? length
    /** When the characters from `from` to `to` of the batch being read appear. */
    const timesOf = (from: number, to: number): { start: number; over: number } => {
      const batch = batches[current]!
      const share = batch.over / Math.max(1, endOf(current) - batch.from)
      return {
        start: Math.round(batch.start + (from - batch.from) * share),
        over: Math.max(1, Math.round((to - from) * share)),
      }
    }
    const advance = (): void => {
      while (current < batches.length - 1 && endOf(current) <= at) current++
    }
    const isNew = (): boolean => at >= batches[0]!.from

    const splitText = (node: HastNode, into: HastNode[]): void => {
      const value = node.value ?? ''
      const end = at + value.length
      let taken = 0
      if (!isNew()) {
        const old = Math.min(value.length, batches[0]!.from - at)
        into.push({ ...node, value: value.slice(0, old) })
        taken = old
        at += old
      }
      while (at < end) {
        advance()
        const to = Math.min(end, endOf(current))
        const text = value.slice(taken, taken + to - at)
        if (text.trim() === '') {
          into.push({ type: 'text', value: text })
        } else {
          const { start, over } = timesOf(at, to)
          into.push({
            type: 'element',
            tagName: 'span',
            properties: { dataReveal: `${start} ${over}` },
            children: [{ type: 'text', value: text }],
          })
        }
        taken += to - at
        at = to
      }
    }

    const visit = (node: HastNode): void => {
      const children: HastNode[] = []
      for (const child of node.children ?? []) {
        if (child.type === 'text') {
          if (child.value) splitText(child, children)
          continue
        }
        children.push(child)
        if (child.type !== 'element') continue
        if (isPiece(child)) {
          if (isNew()) {
            advance()
            child.properties = { ...child.properties, dataReveal: `${timesOf(at, at + 1).start}` }
          }
          at += 1
          continue
        }
        if (APART.has(child.tagName ?? '')) continue
        if (child.tagName === 'li' && isNew()) {
          advance()
          const delay = timesOf(at, at + 1).start - Math.round(batches[current]!.start)
          child.properties = {
            ...child.properties,
            dataRevealMarker: '',
            style: `--reveal-marker-delay:${Math.max(0, delay)}ms`,
          }
        }
        visit(child)
      }
      if (node.children) node.children = children
    }
    visit(tree)
  }

  return {
    name: 'animate',
    type: 'animate',
    rehypePlugin: () => transform,
    commit: () => {
      committed = pending
    },
    getLastRenderCharCount: () => pending.length,
    setPrevContentLength: (length) => {
      committed = { length, batches: [] }
    },
    seed: () => {
      committed = { length: Number.POSITIVE_INFINITY, batches: [] }
    },
  }
}
