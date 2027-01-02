import { create } from 'zustand'
import { startsWithCommand } from '@shared/prompt-blocks'
import {
  clearRestoredUnsentStates,
  formatCardValuesPrompt,
  patchCardCarryState,
  restoreTakenUnsentStates,
  takeSessionUnsentStates,
  transitionKeptCardState,
  type CardPrimitiveValue,
  type CarriedCardValues,
  type TakenCardSnapshot,
  type UnsentCardSnapshot,
} from '@shared/reply-cards'

// What the user did on the cards of replies, in this window's memory: a card that scrolled away and
// back is as they left it.

export type CardValue = CardPrimitiveValue
export type UnsentCardValues = UnsentCardSnapshot
export type TakenCardValues = TakenCardSnapshot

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
  /** Form values most recently delivered to the agent, used as baseline for subsequent edits. */
  deliveredValues?: Readonly<Record<string, CardValue>>
  /** A draft's text once the user changed it. */
  body?: string
  /** What went to the agent from the card. */
  sent?: string
  /** A folded card the user opened again. */
  open?: boolean
  /** What a card from the Marketplace asked to have kept. */
  kept?: unknown
  /** Changed values not yet sent with a message; cleared on send or reset. */
  unsent?: UnsentCardValues
  /** Monotonic revision incremented whenever values, kept state, or unsent state changes. */
  rev?: number
  /** Revision from which `unsent` was restored on send rollback; cleared on any user edit. */
  restoredFromRev?: number
  /** Project Artifact id created from this card's enlarged view. */
  artifactId?: string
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
    const kept = Object.entries(others).slice(-(MAX_KEPT - 1))
    return {
      byKey: {
        ...Object.fromEntries(kept),
        [key]: patchCardCarryState<CardMemory>(before, change),
      },
    }
  })
}

export function rememberKeptCard(
  key: string,
  options: {
    value: unknown
    sessionId: string | null
    title: string
    done: boolean
    userInitiated: boolean
  },
): void {
  useReplyCardsStore.setState((state) => {
    const { [key]: before, ...others } = state.byKey
    const updated = transitionKeptCardState<CardMemory>(before, options)
    if (!updated) return state
    const kept = Object.entries(others).slice(-(MAX_KEPT - 1))
    return {
      byKey: {
        ...Object.fromEntries(kept),
        [key]: updated,
      },
    }
  })
}

/** Collects and clears unsent changed card values for `sessionId` so the next message carries them once. */
export function takeUnsentCardValues(sessionId: string): TakenCardValues[] {
  let taken: TakenCardValues[] = []
  useReplyCardsStore.setState((state) => {
    const result = takeSessionUnsentStates(state.byKey, sessionId)
    taken = result.taken
    return result.byKey === state.byKey ? state : { byKey: result.byKey }
  })
  return taken
}

/** Restores previously taken card values when a message send fails, unless changed, reset, or sent since. */
export function restoreUnsentCardValues(items: readonly TakenCardValues[]): void {
  if (items.length === 0) return
  useReplyCardsStore.setState((state) => {
    const next = restoreTakenUnsentStates(state.byKey, items)
    return next === state.byKey ? state : { byKey: next }
  })
}

/** Clears previously restored card values when a timed-out send later confirms arrival unchanged. */
export function clearRestoredCardValues(items: readonly TakenCardValues[]): void {
  if (items.length === 0) return
  useReplyCardsStore.setState((state) => {
    const next = clearRestoredUnsentStates(state.byKey, items)
    return next === state.byKey ? state : { byKey: next }
  })
}

/** Appends any unsent changed card values for `sessionId` to `text` and returns rollback/arrival hooks. */
export function carryUnsentCardValues(
  sessionId: string,
  prompt: string,
  text: string,
): {
  text: string
  carried: CarriedCardValues[]
  restore: () => void
  clearRestored: () => void
} {
  const taken = startsWithCommand(prompt) ? [] : takeUnsentCardValues(sessionId)
  return {
    text: formatCardValuesPrompt(text, taken),
    carried: taken.map(({ title, values }) => ({ title, values })),
    restore: () => restoreUnsentCardValues(taken),
    clearRestored: () => clearRestoredCardValues(taken),
  }
}
