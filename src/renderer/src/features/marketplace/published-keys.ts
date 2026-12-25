// The `item` keys of the Marketplace pages Published adds, and their names for the history.

import type { MarketPublished } from '@shared/market-publish'
import { marketplaceAddress, type MarketplaceAddress } from '@shared/marketplace-links'

const PUBLISHED_PREFIX = 'published:'
const PREVIEW_PREFIX = 'preview:'
const PUBLISHER_PREFIX = 'publisher:'
const PUBLISH_PREFIX = 'publish:'
const SHARED_PREFIX = 'share:'
const MAKER_PREFIX = 'maker:'
const ISSUE_PREFIX = 'issue:'
const COMPARE_ITEM = 'compare:computers'

/** The `item` of one of the account's own listings. */
export function publishedItem(id: string): string {
  return `${PUBLISHED_PREFIX}${id}`
}

export function publishedIdOf(item: string): string | null {
  return item.startsWith(PUBLISHED_PREFIX) ? item.slice(PUBLISHED_PREFIX.length) || null : null
}

/** The `item` of one of the account's own listings as other people see it. */
export function previewItem(id: string): string {
  return `${PREVIEW_PREFIX}${id}`
}

export function previewIdOf(item: string): string | null {
  return item.startsWith(PREVIEW_PREFIX) ? item.slice(PREVIEW_PREFIX.length) || null : null
}

/** The `item` of a publish under review: a folder, repo or archive on its review page. */
export function publishItem(id: string): string {
  return `${PUBLISH_PREFIX}${id}`
}

export function publishIdOf(item: string): string | null {
  return item.startsWith(PUBLISH_PREFIX) ? item.slice(PUBLISH_PREFIX.length) || null : null
}

/** The `item` of the listing an app link names, until its id is known. */
export function sharedItem(address: MarketplaceAddress): string {
  return `${SHARED_PREFIX}${address}`
}

export function sharedAddressOf(item: string): MarketplaceAddress | null {
  return item.startsWith(SHARED_PREFIX)
    ? marketplaceAddress(item.slice(SHARED_PREFIX.length))
    : null
}

/** Public page of a publisher by handle (e.g. @kettu-labs). */
export function publisherItem(handle: string): string {
  return `${PUBLISHER_PREFIX}${handle}`
}

export function publisherHandleOf(item: string): string | null {
  return item.startsWith(PUBLISHER_PREFIX) ? item.slice(PUBLISHER_PREFIX.length) || null : null
}

/** Page of a company or a repository's owner whose things Kettu lists, by the name it shows. */
export function makerItem(name: string): string {
  return `${MAKER_PREFIX}${name}`
}

export function makerNameOf(item: string): string | null {
  return item.startsWith(MAKER_PREFIX) ? item.slice(MAKER_PREFIX.length) || null : null
}

/** Page of one piece of feedback. */
export function issueItem(id: string): string {
  return `${ISSUE_PREFIX}${id}`
}

export function issueIdOf(item: string): string | null {
  return item.startsWith(ISSUE_PREFIX) ? item.slice(ISSUE_PREFIX.length) || null : null
}

/** Page that sets the user's computers side by side. */
export const compareItem = (): string => COMPARE_ITEM

export const isCompareItem = (item: string): boolean => item === COMPARE_ITEM

/**
 * A page's name for the history: one of the account's listings, a publisher handle, null while it
 * is not known, or Kettu's server; undefined for any other item.
 */
export function publishedTitle(
  published: MarketPublished | null,
  item: string,
): string | null | undefined {
  const handle = publisherHandleOf(item)
  if (handle !== null) return `@${handle}`
  const maker = makerNameOf(item)
  if (maker !== null) return maker
  const id = publishedIdOf(item) ?? previewIdOf(item)
  if (id === null) return undefined
  return published?.mine?.listings.find((listing) => listing.id === id)?.name ?? null
}
