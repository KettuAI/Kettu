// The cards for replies each host has beside the built-in ones, and the pages that draw them.

import { create } from 'zustand'
import type { CardPreview, CardProblem, InstalledCard } from '@shared/market-cards'
import { hostAt } from '@renderer/lib/host'

export interface CardPage {
  page: string
  version: string
}

interface HostCards {
  cards: readonly InstalledCard[]
  /** When they were read; the start of time for a host that has not answered. */
  at: number
}

interface MarketCardsStore {
  byHost: Readonly<Record<string, HostCards>>
}

export const NO_CARDS: readonly InstalledCard[] = []

const MAX_PAGES = 24
const keyOf = (hostId: string | null): string => hostId ?? 'local'

export const useMarketCardsStore = create<MarketCardsStore>()(() => ({ byHost: {} }))

const reading = new Map<string, Promise<void>>()

/** Reads the host's cards; `maxAge` keeps a list read less than this many milliseconds ago. */
export function loadCards(hostId: string | null, maxAge = 0): Promise<void> {
  const key = keyOf(hostId)
  const known = useMarketCardsStore.getState().byHost[key]
  if (known && Date.now() - known.at < maxAge) return Promise.resolve()
  const running = reading.get(key)
  if (running) return running
  const read = hostAt(hostId, 'cards.list', undefined)
    .then(
      ({ cards }) => cards,
      // An older host has none, and one that is away keeps what it had.
      () => known?.cards ?? NO_CARDS,
    )
    .then((cards) => {
      useMarketCardsStore.setState(({ byHost }) => ({
        byHost: { ...byHost, [key]: { cards, at: Date.now() } },
      }))
    })
    .finally(() => reading.delete(key))
  reading.set(key, read)
  return read
}

/** The host's cards; null until they were read once. */
export function useCards(hostId: string | null): readonly InstalledCard[] | null {
  return useMarketCardsStore((s) => s.byHost[keyOf(hostId)]?.cards ?? null)
}

/** A change was made: whoever read the list before it reads it again. */
async function changed(hostId: string | null): Promise<void> {
  await reading.get(keyOf(hostId))
  await loadCards(hostId)
}

export async function installCard(
  hostId: string | null,
  listingId: string,
): Promise<InstalledCard> {
  const { card } = await hostAt(hostId, 'cards.installMarketplace', { id: listingId })
  await changed(hostId)
  return card
}

export async function installCardFolder(
  hostId: string | null,
  path: string,
): Promise<{ ok: true; card: InstalledCard } | { ok: false; problems: CardProblem[] }> {
  const outcome = await hostAt(hostId, 'cards.installFolder', { path })
  if (outcome.ok) await changed(hostId)
  return outcome
}

export async function removeCard(hostId: string | null, ref: string): Promise<void> {
  await hostAt(hostId, 'cards.remove', { ref })
  await changed(hostId)
}

export async function setCardEnabled(
  hostId: string | null,
  ref: string,
  enabled: boolean,
): Promise<void> {
  await hostAt(hostId, 'cards.setEnabled', { ref, enabled })
  await changed(hostId)
}

/** Pages by what they are the page of, the ones asked for last at the end. */
const pages = new Map<string, Promise<CardPage | null>>()

function kept<T extends CardPage>(key: string, read: () => Promise<T | null>): Promise<T | null> {
  const known = pages.get(key) as Promise<T | null> | undefined
  pages.delete(key)
  const page =
    known ??
    read().catch((error: unknown) => {
      pages.delete(key)
      throw error
    })
  pages.set(key, page)
  for (const old of [...pages.keys()].slice(0, -MAX_PAGES)) pages.delete(old)
  return page
}

/** The page that draws an installed card; null when the host no longer has it. */
export function cardPage(hostId: string | null, card: InstalledCard): Promise<CardPage | null> {
  return kept(`${keyOf(hostId)}\0${card.ref}\0${card.version}\0${card.installedAt}`, () =>
    hostAt(hostId, 'cards.page', { ref: card.ref }),
  )
}

/** The page and the sample of a listing, to show it before it is installed. */
export function cardPreview(
  hostId: string | null,
  listingId: string,
  version: string,
): Promise<CardPreview | null> {
  return kept(`${keyOf(hostId)}\0listing\0${listingId}\0${version}`, () =>
    hostAt(hostId, 'cards.preview', { id: listingId }),
  )
}
