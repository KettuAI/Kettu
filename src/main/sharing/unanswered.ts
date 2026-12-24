// First publishes to Kettu that got no answer: the page may be online although nobody told this
// computer. Which of the account's pages is the one is decided here, and only when it is certain:
// a page taken for the wrong artifact would be changed or stopped in its place.

import type { ShareAccess } from '@shared/sharing'
import type { KettuPage } from './kettu'

/** A first publish as it was sent, kept from before it is sent until it is known what became of it. */
export interface UnansweredPublish {
  /** The artifact's id. */
  id: string
  /** This publish's own id, which goes with the request. */
  publishId: string
  accountId: string
  accountEmail: string | null
  version: number
  sentAt: number
  access: ShareAccess
  /** The size of everything sent, as the service counts a page's. */
  bytes: number
  /** The account's pages before it was sent, by id; null when they were not known. */
  before: string[] | null
  /** The pages were read, and which of them it is, if any, cannot be told. */
  unmatched?: true
  /** Fingerprint of the embedded diagrams baked into this publish, when present. */
  diagramsDigest?: string
}

/**
 * How long after its answer was lost a page may still turn up: only then does its absence from the
 * account's pages say that it was not made.
 */
export const SETTLED_AFTER_MS = 15_000

/** How far the service's clock may be from this computer's, with the time a request may take. */
const EARLIER_MS = 2 * 60_000
const LATER_MS = 4 * 60_000

export type Finding = { kind: 'found'; page: KettuPage } | { kind: 'absent' } | { kind: 'unclear' }

/** Whether everything the service says of a page is as it would be for the one `sent` makes. */
function looksLike(sent: UnansweredPublish, page: KettuPage): boolean {
  if (sent.before === null || page.publishId !== undefined || page.createdAt === null) return false
  const after = page.createdAt - sent.sentAt
  return (
    page.bytes === sent.bytes &&
    page.access === sent.access &&
    after >= -EARLIER_MS &&
    after <= LATER_MS
  )
}

/**
 * What became of `sent`, from the account's pages. A service that knows publish ids says it by
 * itself. From one that does not, a page is the one only when it was not there before, is no other
 * artifact's here, has the size, level and time of what was sent, and is the only such page, which
 * no other publish without an answer could have made either. After it could not be told once, only
 * the id settles it: another page going away does not make the one left the right one.
 */
export function findPublished(
  sent: UnansweredPublish,
  pages: readonly KettuPage[],
  /** The ids of the pages that are an artifact's here. */
  linked: ReadonlySet<string>,
  /** Every other first publish of the account without an answer so far. */
  others: readonly UnansweredPublish[],
): Finding {
  const exact = pages.find((page) => page.publishId === sent.publishId)
  if (exact) return linked.has(exact.id) ? { kind: 'unclear' } : { kind: 'found', page: exact }
  const before = new Set(sent.before)
  const possible = pages.filter(
    (page) => !linked.has(page.id) && !before.has(page.id) && typeof page.publishId !== 'string',
  )
  if (possible.length === 0) return { kind: 'absent' }
  const [only, second] = possible.filter((page) => looksLike(sent, page))
  if (!only || second || sent.unmatched) return { kind: 'unclear' }
  if (others.some((other) => looksLike(other, only))) return { kind: 'unclear' }
  return { kind: 'found', page: only }
}
