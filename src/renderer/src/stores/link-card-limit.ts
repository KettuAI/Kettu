import type { PluginLinkCard } from '@shared/plugin-refs'

/** About 16 MB: a picture is held as a data URL, a byte for each of its characters. */
const MAX_CHARS = 16 * 1024 * 1024

type CardState = { status: 'loading' | 'failed' } | { status: 'ready'; card: PluginLinkCard }

function charsIn(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (typeof value !== 'object' || value === null) return 0
  let chars = 0
  for (const part of Object.values(value)) chars += charsIn(part)
  return chars
}

const sizes = new WeakMap<PluginLinkCard, number>()

function sizeOf(state: CardState): number {
  if (state.status !== 'ready') return 0
  let size = sizes.get(state.card)
  if (size === undefined) sizes.set(state.card, (size = charsIn(state.card)))
  return size
}

const charsOf = (states: readonly CardState[]): number =>
  states.reduce((sum, state) => sum + sizeOf(state), 0)

/**
 * Holds a store's link cards to a total size, and to `maxCount` of them, by letting go of those no
 * link has shown for longest. One that a link shows stays, since the link would ask for it again.
 */
export function limitLinkCards<State extends CardState>(
  read: () => Readonly<Record<string, State>>,
  write: (cards: Record<string, State>) => void,
  maxCount = Infinity,
): {
  /** Says that a link shows the card of `key`, until the function it returns is called. */
  hold: (key: string) => () => void
  /** Lets go of what is over the limit, after the update at hand. */
  check: () => void
  /** What the cards take. */
  sizeKb: () => number
} {
  // How many links show each card, ordered by when a link last began or stopped to.
  const links = new Map<string, number>()
  let queued = false

  const trim = (): void => {
    queued = false
    const cards = { ...read() }
    const states = Object.values(cards)
    let count = states.length
    let chars = charsOf(states)
    for (const [key, shown] of links) {
      if (count <= maxCount && chars <= MAX_CHARS) break
      const state = cards[key]
      if (shown > 0 || state?.status === 'loading') continue
      links.delete(key)
      if (!state) continue
      delete cards[key]
      count--
      chars -= sizeOf(state)
    }
    if (count < states.length) write(cards)
  }

  const check = (): void => {
    if (queued) return
    queued = true
    queueMicrotask(trim)
  }

  const change = (key: string, by: 1 | -1): void => {
    const shown = (links.get(key) ?? 0) + by
    links.delete(key)
    if (shown > 0 || read()[key]) links.set(key, shown)
  }

  return {
    hold: (key) => {
      change(key, 1)
      return () => {
        change(key, -1)
        check()
      }
    },
    check,
    sizeKb: () => Math.round(charsOf(Object.values(read())) / 1024),
  }
}
