// The calls about cards for replies: those from the Marketplace, and the user's own.

import type { CardPreview, CardProblem, InstalledCard } from './market-cards'

export interface SavedCardTable {
  head: readonly string[]
  rows: readonly (readonly string[])[]
}

export interface CardContract {
  /** `waiting` are the ones an agent wrote that the user has not kept; absent on older hosts. */
  'cards.list': { params: void; result: { cards: InstalledCard[]; waiting?: InstalledCard[] } }
  /**
   * The page that draws a card, its files in it; null when this host does not have it. `waiting`
   * asks for what an agent wrote rather than for what the user kept.
   */
  'cards.page': {
    params: { ref: string; waiting?: boolean }
    result: { page: string; version: string } | null
  }
  /** Keeps a waiting card, over an earlier version of it, with the words the user changed. */
  'cards.keep': {
    params: { ref: string; name?: string; description?: string }
    result: { ok: true; card: InstalledCard } | { ok: false; problems: CardProblem[] }
  }
  /** Lets a waiting card go. */
  'cards.drop': { params: { ref: string }; result: void }
  /** The page and the sample of a listing, to show it before it is installed. */
  'cards.preview': { params: { id: string }; result: CardPreview }
  'cards.installFolder': {
    params: { path: string }
    result: { ok: true; card: InstalledCard } | { ok: false; problems: CardProblem[] }
  }
  'cards.installMarketplace': { params: { id: string }; result: { card: InstalledCard } }
  'cards.setEnabled': { params: { ref: string; enabled: boolean }; result: void }
  'cards.remove': { params: { ref: string }; result: void }
  /** Saves a finished reply card as a project Artifact in `sessionId`'s project. */
  'cards.saveArtifact': {
    params: {
      sessionId: string
      name: string
      source?: string
      table?: SavedCardTable
      title?: string
    }
    result: { id: string; version: number }
  }
}

export const CARD_METHODS = [
  'cards.list',
  'cards.page',
  'cards.keep',
  'cards.drop',
  'cards.preview',
  'cards.installFolder',
  'cards.installMarketplace',
  'cards.setEnabled',
  'cards.remove',
  'cards.saveArtifact',
] as const satisfies readonly (keyof CardContract)[]
