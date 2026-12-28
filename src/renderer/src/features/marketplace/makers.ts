// Who made a thing of the Marketplace: a publisher, Kettu itself, or the company of a server.

import type { CommunityItem } from '@shared/market-community'
import { HANDLE } from '@shared/market-publish'
import { formatCatalogPublisher } from '@shared/marketplace-discover'
import type { MarketPerson } from '@shared/market-people'
import { makerItem, publisherItem } from './published-keys'
import { serverSubject, tileArt, type TileSubject } from './tile-art'
import type { DiscoverEntry } from './discover-model'

/** Kettu's own publisher, which every built-in and official thing belongs to. */
export const KETTU_HANDLE = 'kettu-labs'

export interface Maker {
  name: string
  /** Their page in the Marketplace; null for someone who has none, such as the user. */
  page: string | null
  shape: 'person' | 'org'
  verified?: boolean
  /** A picture's path at the service. */
  avatar?: string | null
  /** The mark of a company, drawn from one of its own things. */
  mark?: TileSubject | null
  kettu?: boolean
  /** What fixes the color of the first letter; the name when absent. */
  key?: string
}

export const KETTU_MAKER: Maker = {
  name: 'Kettu',
  page: publisherItem(KETTU_HANDLE),
  shape: 'org',
  verified: true,
  kettu: true,
}

/** The service path of a publisher's picture when only their handle is known. */
export function publisherAvatarPath(handle: string): string | null {
  return HANDLE.test(handle) ? `/api/v1/marketplace/authors/${handle}/avatar` : null
}

/** The publisher of a listing of the Kettu Marketplace. */
export function listingMaker(
  item: Pick<CommunityItem, 'handle' | 'official' | 'publisher'>,
): Maker {
  if (item.official) return KETTU_MAKER
  return {
    name: item.publisher?.name || item.handle,
    page: publisherItem(item.handle),
    shape: 'person',
    avatar: item.publisher !== undefined ? item.publisher.avatar : publisherAvatarPath(item.handle),
    key: item.handle,
  }
}

export function personMaker(person: MarketPerson, someone: string): Maker {
  if (person.handle === KETTU_HANDLE) return KETTU_MAKER
  return {
    name: person.name || person.handle || someone,
    page: person.handle ? publisherItem(person.handle) : null,
    shape: 'person',
    avatar: person.avatar,
    key: person.handle ?? person.name,
  }
}

/** The company behind a server of the catalog, by its mark where it has one. */
export function serverMaker(server: {
  id: string
  name?: string | null
  brand: string | null
  publisher: string | null
  official: boolean
}): Maker | null {
  const name = formatCatalogPublisher(server.publisher ?? '', server.id)
  if (!name) return null
  if (name === 'Kettu') return KETTU_MAKER
  const subject = serverSubject(server)
  return {
    name,
    page: makerItem(name),
    shape: 'org',
    verified: server.official,
    mark: tileArt(subject).type === 'mark' ? subject : null,
  }
}

/** The publisher of a skill that Kettu's catalog lists from GitHub. */
export function catalogMaker(publisher: string | null, verified: boolean): Maker | null {
  const name = formatCatalogPublisher(publisher ?? '')
  if (!name) return null
  if (name === 'Kettu') return KETTU_MAKER
  const subject = serverSubject({ id: name, name, brand: name.toLowerCase(), official: true })
  return {
    name,
    page: makerItem(name),
    shape: 'org',
    verified,
    mark: tileArt(subject).type === 'mark' ? subject : null,
  }
}

/** Who made something of the directory; null when nothing of it says. */
export function entryMaker(entry: DiscoverEntry): Maker | null {
  if (entry.kind === 'mcp') return serverMaker(entry.server)
  if (entry.kind === 'community') return listingMaker(entry.item)
  if (entry.kind === 'native') return KETTU_MAKER
  if (entry.kind !== 'skill') return null
  const { publisher, official, trust } = entry.skill
  return catalogMaker(publisher, official || trust === 'official' || trust === 'verified')
}
