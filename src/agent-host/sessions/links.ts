// The issues and pull requests linked to a session on purpose, as its record keeps them, and how a
// link and an unlink change what the session hides.

import { githubReferenceOf } from '@shared/git'
import {
  MAX_SESSION_LINKS,
  sessionLinkKey,
  sessionLinkReferenceOf,
  type SessionLink,
  type SessionLinkSource,
} from '@shared/session-links'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import { githubReferenceKey } from './pull-requests'

/** How many detached references a session keeps; the oldest go first. */
export const MAX_DISMISSED_REFERENCES = 200

type ReferenceFields = Pick<SessionRecord, 'links' | 'dismissedReferences'>

const isSource = (value: unknown): value is SessionLinkSource =>
  value === 'user' || value === 'agent'

/** A session's stored links: what is not a whole link is dropped, as are repeats. */
function linksOf(value: unknown): SessionLink[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const links: SessionLink[] = []
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue
    const { url, at, by } = raw as Record<string, unknown>
    if (typeof url !== 'string' || !isSource(by)) continue
    if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) continue
    const ref = sessionLinkReferenceOf(url)
    if (!ref || ref.url !== url) continue
    const key = sessionLinkKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    links.push({ url, at, by })
  }
  return links.slice(-MAX_SESSION_LINKS)
}

/** GitHub references detached from a session; invalid URLs and repeats are dropped. */
function dismissedOf(value: unknown, linked: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const urls: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const ref = githubReferenceOf(raw)
    if (!ref) continue
    const key = githubReferenceKey(ref.url)
    // A link is the later word of the two, since linking takes a reference off this list.
    if (!key || seen.has(key) || linked.has(key)) continue
    seen.add(key)
    urls.push(ref.url)
  }
  return urls.slice(-MAX_DISMISSED_REFERENCES)
}

/** The links and the detached references of a stored session, as its record holds them. */
export function referenceFieldsOf(links: unknown, dismissed: unknown): ReferenceFields {
  const kept = linksOf(links)
  const linked = new Set(kept.map((link) => githubReferenceKey(link.url)!))
  const hidden = dismissedOf(dismissed, linked)
  return {
    ...(kept.length > 0 ? { links: kept } : {}),
    ...(hidden.length > 0 ? { dismissedReferences: hidden } : {}),
  }
}

function withoutDismissed(record: ReferenceFields, key: string): boolean {
  const before = record.dismissedReferences ?? []
  const kept = before.filter((url) => githubReferenceKey(url) !== key)
  if (kept.length === before.length) return false
  if (kept.length > 0) record.dismissedReferences = kept
  else delete record.dismissedReferences
  return true
}

/** Takes a reference off the links; true when it was one. */
export function dropLink(record: ReferenceFields, key: string): boolean {
  const before = record.links ?? []
  const kept = before.filter((link) => githubReferenceKey(link.url) !== key)
  if (kept.length === before.length) return false
  if (kept.length > 0) record.links = kept
  else delete record.links
  return true
}

/**
 * Links an issue or pull request, by its canonical URL, which shows it again where it was
 * detached; linking one again under its other kind corrects the link. Returns whether the record
 * changed; a full list refuses rather than drop a link.
 */
export function addLink(
  record: ReferenceFields,
  url: string,
  by: SessionLinkSource,
  now: number,
): boolean {
  const key = githubReferenceKey(url)
  if (!key) return false
  const existing = record.links?.find((link) => githubReferenceKey(link.url) === key)
  if (existing) {
    const shown = withoutDismissed(record, key)
    // owner/repo#12 is read as an issue; a link that names it a pull request corrects that. The
    // same kind in another case of the name is the same link.
    if (githubReferenceOf(existing.url)?.kind === githubReferenceOf(url)?.kind) return shown
    record.links = record.links!.map((link) => (link === existing ? { ...link, url } : link))
    return true
  }
  if ((record.links?.length ?? 0) >= MAX_SESSION_LINKS) {
    throw new HostError('conflict', t('session.linksFull', { count: MAX_SESSION_LINKS }))
  }
  withoutDismissed(record, key)
  record.links = [...(record.links ?? []), { url, at: now, by }]
  return true
}

/**
 * Unlinks one that is linked and hides it from what the session finds by itself, so it does not
 * come straight back; what the session opened stays on its record. False when it was not linked.
 */
export function removeLink(record: ReferenceFields, url: string): boolean {
  const key = githubReferenceKey(url)
  if (!key || !dropLink(record, key)) return false
  addDismissed(record, url)
  return true
}

/** Hides one from what the session finds by itself; the oldest hidden go first. */
export function addDismissed(record: ReferenceFields, url: string): void {
  record.dismissedReferences = [...(record.dismissedReferences ?? []), url].slice(
    -MAX_DISMISSED_REFERENCES,
  )
}

/** The keys of a session's links, `owner/repo#12` in lower case. */
export function linkKeys(record: Pick<SessionRecord, 'links'>): string[] {
  return (record.links ?? []).map((link) => sessionLinkKey(githubReferenceOf(link.url)!))
}
