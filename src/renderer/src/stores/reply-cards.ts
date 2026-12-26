import { create } from 'zustand'

// What the user did on the cards of replies, in this window's memory: a card that scrolled away and
// back is as they left it.

export type CardValue = string | number | boolean

export interface CardMemory {
  /** Chart and table of the same data: the one the user switched to. */
  view?: 'chart' | 'table'
  /** All rows of a list that shows its first ones. */
  all?: boolean
  sort?: { column: number; descending: boolean } | null
  /** Options picked, rows ticked or questions answered, by their position. */
  picked?: Readonly<Record<string, readonly string[]>>
  /** An answer typed in place of the ones offered, by question. */
  typed?: Readonly<Record<string, string>>
  /** A form's values, by key; only the ones the user changed. */
  values?: Readonly<Record<string, CardValue>>
  /** A draft's text once the user changed it. */
  body?: string
  /** What went to the agent from the card. */
  sent?: string
  /** A folded card the user opened again. */
  open?: boolean
  /** What a card from the Marketplace asked to have kept. */
  kept?: unknown
  /** The agent was asked to save the page as a card. */
  saving?: boolean
  /** How tall such a card was drawn, in pixels. */
  height?: number
}

interface ReplyCardsStore {
  byKey: Readonly<Record<string, CardMemory>>
}

const MAX_KEPT = 400

export const useReplyCardsStore = create<ReplyCardsStore>()(() => ({ byKey: {} }))

export function rememberCard(key: string, change: Partial<CardMemory>): void {
  useReplyCardsStore.setState(({ byKey }) => {
    const { [key]: before, ...others } = byKey
    // The one changed last goes to the end, so the ones untouched longest are let go.
    const kept = Object.entries(others).slice(-(MAX_KEPT - 1))
    return { byKey: { ...Object.fromEntries(kept), [key]: { ...before, ...change } } }
  })
}
