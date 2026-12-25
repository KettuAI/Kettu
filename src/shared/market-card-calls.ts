// The calls about cards for replies: those from the Marketplace, and the user's own.

import type { CardPreview, CardProblem, InstalledCard } from './market-cards'

export interface CardContract {
  'cards.list': { params: void; result: { cards: InstalledCard[] } }
  /** The page that draws a card, its files in it; null when this host does not have it. */
  'cards.page': { params: { ref: string }; result: { page: string; version: string } | null }
  /** The page and the sample of a listing, to show it before it is installed. */
  'cards.preview': { params: { id: string }; result: CardPreview }
  'cards.installFolder': {
    params: { path: string }
    result: { ok: true; card: InstalledCard } | { ok: false; problems: CardProblem[] }
  }
  'cards.installMarketplace': { params: { id: string }; result: { card: InstalledCard } }
  'cards.setEnabled': { params: { ref: string; enabled: boolean }; result: void }
  'cards.remove': { params: { ref: string }; result: void }
}

export const CARD_METHODS = [
  'cards.list',
  'cards.page',
  'cards.preview',
  'cards.installFolder',
  'cards.installMarketplace',
  'cards.setEnabled',
  'cards.remove',
] as const satisfies readonly (keyof CardContract)[]
