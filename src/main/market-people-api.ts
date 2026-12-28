// The people side of the Marketplace's API: publishers, feedback, counts and tips. Every answer is
// read field by field, so a client gets only what it knows how to show; ids and paths were checked
// by `marketPeopleCallOf` before they came here, and are escaped again where they go into an address.

import {
  MARKET_PICTURE_TYPES,
  MARKET_PEOPLE_LIMITS,
  type MarketAuthor,
  type MarketAuthorLink,
  type MarketCountKind,
  type MarketCounts,
  type MarketGiver,
  type MarketHeard,
  type MarketIssue,
  type MarketIssuePost,
  type MarketIssueState,
  type MarketIssueSummary,
  type MarketKnownIssue,
  type MarketListingRef,
  type MarketListingTips,
  type MarketPeopleCall,
  type MarketPeopleResults,
  type MarketPerson,
  type MarketProfile,
  type MarketPublisherCard,
  type MarketTipReceived,
  type MarketTipsReceived,
  type MarketTipSum,
  type MarketVersionNote,
} from '@shared/market-people'
import type { MarketListing, MarketLocaleText, PublishKind } from '@shared/market-publish'

type Fields = Record<string, unknown>

/** What the API class gives these calls: a JSON answer, or a file's bytes under a limit. */
export interface PeopleTransport {
  json(path: string, init: RequestInit & { json?: unknown }): Promise<Fields | null>
  bytes(
    path: string,
    accept: string,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; type: string }>
  /** A listing as `GET /directory` lists it; null for one this Kettu cannot show. */
  listing(value: unknown): MarketListing | null
  unexpected(): Error
}

/** The most entries of one list taken from an answer. */
const MOST = 200

const record = (value: unknown): Fields | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : null
const text = (value: unknown, max = 4000): string | null =>
  typeof value === 'string' ? value.slice(0, max) : null
const number = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : 0
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, MOST) : [])
const each = <T>(value: unknown, read: (item: unknown) => T | null): T[] =>
  list(value).flatMap((item) => {
    const one = read(item)
    return one === null ? [] : [one]
  })
const at = (part: string): string => encodeURIComponent(part)

export function readPerson(value: unknown): MarketPerson | null {
  const fields = record(value)
  if (!fields) return null
  return {
    handle: text(fields.handle, 64),
    name: text(fields.name, 80) ?? '',
    avatar: text(fields.avatar, 600),
  }
}

const nobody: MarketPerson = { handle: null, name: '', avatar: null }

/** Who published a listing, as the directory says it; absent from an older service. */
export function readPublisherCard(value: unknown): { publisher?: MarketPublisherCard } {
  const person = readPerson(value)
  return person ? { publisher: { ...person, official: record(value)?.official === true } } : {}
}

export function readTipSum(value: unknown): { tips?: MarketTipSum } {
  const fields = record(value)
  if (!fields) return {}
  return {
    tips: {
      sum: number(fields.sum),
      people: number(fields.people),
      accepts: fields.accepts === true,
    },
  }
}

export function readKnown(value: unknown): MarketKnownIssue | null {
  const fields = record(value)
  const id = text(fields?.id, 64)
  const title = text(fields?.title, MARKET_PEOPLE_LIMITS.title)
  return id && title ? { id, title, hits: number(fields?.hits) } : null
}

/** How many open issues a listing has and the one worth knowing; absent from an older service. */
export function readIssueSum(value: unknown): {
  issues?: { open: number; known: MarketKnownIssue | null }
} {
  const fields = record(value)
  return fields ? { issues: { open: number(fields.open), known: readKnown(fields.known) } } : {}
}

function readLinks(value: unknown): MarketAuthorLink[] {
  return each(value, (item) => {
    const fields = record(item)
    const said = text(fields?.value, 200)
    if (!said || (fields?.kind !== 'github' && fields?.kind !== 'site')) return null
    // Both become part of an https address, so neither may carry a scheme or a login of its own.
    const plain =
      fields.kind === 'github'
        ? /^[A-Za-z0-9-]{1,39}$/.test(said)
        : /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::\d{1,5})?(?:\/[^\s]*)?$/.test(said)
    return plain ? { kind: fields.kind, value: said } : null
  })
}

function readAuthor(value: unknown): MarketAuthor | null {
  const fields = record(value)
  const person = readPerson(value)
  if (!fields || !person?.handle) return null
  return {
    ...person,
    handle: person.handle,
    official: fields.official === true,
    bio: text(fields.bio, MARKET_PEOPLE_LIMITS.bio) ?? '',
    links: readLinks(fields.links),
    works: number(fields.works),
    installs: number(fields.installs),
    tips: number(fields.tips),
    since: text(fields.since, 40) ?? '',
    feedback: fields.feedback === 'repository' ? 'repository' : 'kettu',
  }
}

/** The publishers a search found by name, of which three fit over the listings. */
export function readAuthors(value: unknown): MarketAuthor[] {
  return each(value, readAuthor).slice(0, 3)
}

function readProfile(value: unknown): MarketProfile | null {
  const fields = record(value)
  const person = readPerson(value)
  if (!fields || !person?.handle) return null
  return {
    ...person,
    handle: person.handle,
    since: text(fields.since, 40) ?? '',
    bio: text(fields.bio, MARKET_PEOPLE_LIMITS.bio) ?? '',
    github: text(fields.github, 100) ?? '',
    website: text(fields.website, 200) ?? '',
    feedback: fields.feedback === 'repository' ? 'repository' : 'kettu',
    acceptTips: fields.acceptTips !== false,
  }
}

function readListingRef(value: unknown): MarketListingRef | null {
  const fields = record(value)
  const id = text(fields?.id, 64)
  const name = text(fields?.name, 200)
  if (!fields || !id || name === null) return null
  const locales = record(fields.locales)
  return {
    id,
    name,
    handle: text(fields.handle, 64) ?? '',
    slug: text(fields.slug, 100) ?? '',
    kind: fields.kind as PublishKind,
    ...(locales ? { locales: locales as Record<string, MarketLocaleText> } : {}),
  }
}

const STATES: readonly MarketIssueState[] = ['new', 'seen', 'fixed', 'declined']
const stateOf = (value: unknown): MarketIssueState | null =>
  STATES.find((state) => state === value) ?? null

function readIssueSummary(value: unknown): MarketIssueSummary | null {
  const fields = record(value)
  const id = text(fields?.id, 64)
  const listing = readListingRef(fields?.listing)
  const title = text(fields?.title, MARKET_PEOPLE_LIMITS.title)
  const state = stateOf(fields?.state)
  if (!fields || !id || !listing || title === null || !state) return null
  return {
    id,
    listing,
    title,
    state,
    kind: fields.kind === 'idea' ? 'idea' : 'bug',
    fixedIn: text(fields.fixedIn, 64),
    hits: number(fields.hits),
    replies: number(fields.replies),
    version: text(fields.version, 64) ?? '',
    system: text(fields.system, 60),
    by: readPerson(fields.by) ?? nobody,
    at: text(fields.at, 40) ?? '',
    yours: fields.yours === true,
    hit: fields.hit === true,
  }
}

function readPost(value: unknown): MarketIssuePost | null {
  const fields = record(value)
  const id = text(fields?.id, 64)
  const when = text(fields?.at, 40)
  if (!fields || !id || !when) return null
  const event = stateOf(fields.event)
  if (event) {
    const version = text(fields.version, 64)
    return { id, at: when, event, ...(version ? { version } : {}) }
  }
  const said = text(fields.text, MARKET_PEOPLE_LIMITS.body)
  if (said === null) return null
  return {
    id,
    at: when,
    by: readPerson(fields.by) ?? nobody,
    maker: fields.maker === true,
    text: said,
  }
}

function readIssue(value: unknown): MarketIssue | null {
  const fields = record(value)
  const summary = readIssueSummary(value)
  if (!fields || !summary) return null
  return {
    ...summary,
    owner: fields.owner === true,
    log: fields.log === true,
    // An issue takes up to 100 replies a day of one account, so its thread is kept whole up to 1,000.
    posts: Array.isArray(fields.posts)
      ? fields.posts.slice(0, 1000).flatMap((item) => readPost(item) ?? [])
      : [],
  }
}

function readVersionNote(value: unknown): MarketVersionNote | null {
  const fields = record(value)
  const version = text(fields?.version, 64)
  if (!fields || !version) return null
  return {
    version,
    publishedAt: text(fields.publishedAt, 40) ?? '',
    notes: text(fields.notes, 8000) ?? '',
    fixes: each(fields.fixes, readKnown),
  }
}

function readGiver(value: unknown): MarketGiver | null {
  const fields = record(value)
  const id = text(fields?.id, 64)
  if (!fields || !id) return null
  return {
    id,
    by: readPerson(fields.by),
    amount: number(fields.amount),
    said: each(fields.said, (item) => text(item, MARKET_PEOPLE_LIMITS.tipMessage)),
    at: text(fields.at, 40) ?? '',
    yours: fields.yours === true,
  }
}

function readTips(value: Fields | null): MarketListingTips | null {
  if (!value) return null
  const yours = record(value.yours)
  return {
    sum: number(value.sum),
    people: number(value.people),
    accepts: value.accepts === true,
    yours: yours ? { sum: number(yours.sum), thanked: yours.thanked === true } : null,
    items: each(value.items, readGiver),
  }
}

function readTipReceived(value: unknown): MarketTipReceived | null {
  const fields = record(value)
  const id = text(fields?.id, 64)
  if (!fields || !id) return null
  return {
    id,
    listing: readListingRef(fields.listing),
    by: readPerson(fields.by),
    amount: number(fields.amount),
    message: text(fields.message, 200),
    hidden: fields.hidden === true,
    at: text(fields.at, 40) ?? '',
    thanked: fields.thanked === true,
    gift: fields.gift === true,
  }
}

function readTipsReceived(value: Fields): MarketTipsReceived {
  return {
    balance: number(value.balance),
    sum: number(value.sum),
    people: number(value.people),
    accepts: value.accepts !== false,
    waiting: number(value.waiting),
    items: each(value.items, readTipReceived),
  }
}

function readHeard(value: unknown): MarketHeard | null {
  const fields = record(value)
  const issue = readIssueSummary(fields?.issue)
  const what = fields?.what
  if (!issue || (what !== 'reply' && what !== 'fixed' && what !== 'declined')) return null
  return { issue, what, at: text(fields?.at, 40) ?? '', text: text(fields?.text) }
}

const COUNT_KINDS: readonly MarketCountKind[] = ['mcp-server', 'skill']

function readCounts(value: unknown): MarketCounts {
  const kinds = record(value)
  const out: MarketCounts = {}
  for (const kind of COUNT_KINDS) {
    const names = record(kinds?.[kind])
    if (!names) continue
    out[kind] = Object.fromEntries(
      Object.entries(names)
        .slice(0, 20_000)
        .map(([name, item]) => {
          const fields = record(item)
          return [name, { connects: number(fields?.connects), installs: number(fields?.installs) }]
        }),
    )
  }
  return out
}

/** As the clients get it, but with an author's listings as the service lists them. */
type PeopleResult =
  | Exclude<MarketPeopleResults[MarketPeopleCall['do']], MarketPeopleResults['author']>
  | { author: MarketAuthor; listings: MarketListing[] }

const GET = { method: 'GET' } as const
const API_PREFIX = '/api/v1/marketplace'

/**
 * Strips the Marketplace API prefix when the service returned a full path
 * (e.g. `/api/v1/marketplace/authors/<handle>/avatar?v=...`), because `api.bytes`
 * already resolves relative to `/api/v1/marketplace`.
 */
function pictureApiPath(path: string): string {
  return path.startsWith(`${API_PREFIX}/`) ? path.slice(API_PREFIX.length) : path
}

/** Asks the service one question of the people side; `call` came through `marketPeopleCallOf`. */
export async function askPeople(
  api: PeopleTransport,
  call: MarketPeopleCall,
): Promise<PeopleResult> {
  const must = <T>(value: T | null): T => {
    if (value === null) throw api.unexpected()
    return value
  }
  const issue = async (path: string, init: RequestInit & { json?: unknown }) => {
    const body = await api.json(path, init)
    return must(readIssue(body?.issue ?? body))
  }
  const profile = async (path: string, init: RequestInit & { json?: unknown }) => {
    const body = await api.json(path, init)
    return must(readProfile(body?.publisher ?? body))
  }
  switch (call.do) {
    case 'author': {
      const body = await api.json(`/authors/${at(call.handle)}`, GET)
      return {
        author: must(readAuthor(body?.author)),
        listings: each(body?.listings, (item) => api.listing(item)),
      }
    }
    case 'picture': {
      const { bytes, type } = await api.bytes(
        pictureApiPath(call.path),
        MARKET_PICTURE_TYPES.join(', '),
        MARKET_PEOPLE_LIMITS.picture,
      )
      if (!MARKET_PICTURE_TYPES.some((known) => known === type)) throw api.unexpected()
      return { type, data: Buffer.from(bytes).toString('base64') }
    }
    case 'profile': {
      const body = await api.json('/publisher', GET)
      return body?.publisher == null ? null : must(readProfile(body.publisher))
    }
    case 'set-profile':
      return profile('/publisher', { method: 'PUT', json: call.change })
    case 'set-picture':
      return profile('/publisher/avatar', {
        method: 'PUT',
        headers: { 'content-type': call.type },
        body: new Uint8Array(Buffer.from(call.data, 'base64')),
      })
    case 'github-picture':
      return profile('/publisher/avatar/github', { method: 'POST' })
    case 'history': {
      const body = await api.json(`/listings/${at(call.listing)}/history`, GET)
      return { versions: each(body?.versions, readVersionNote) }
    }
    case 'issues': {
      const body = await api.json(`/listings/${at(call.listing)}/issues`, GET)
      return {
        open: number(body?.open),
        done: number(body?.done),
        items: each(body?.items, readIssueSummary),
      }
    }
    case 'report-issue': {
      const { listing, kind, title, body, version, system, app, log } = call
      return issue(`/listings/${at(listing)}/issues`, {
        method: 'POST',
        json: { kind, title, body, version, system, app, log },
      })
    }
    case 'issue':
      return issue(`/issues/${at(call.issue)}`, GET)
    case 'issue-log': {
      const { bytes } = await api.bytes(
        `/issues/${at(call.issue)}/log`,
        'text/plain',
        MARKET_PEOPLE_LIMITS.log * 2,
      )
      return { text: new TextDecoder().decode(bytes) }
    }
    case 'hit': {
      const body = await api.json(`/issues/${at(call.issue)}/hit`, {
        method: call.on ? 'PUT' : 'DELETE',
      })
      return { hits: number(body?.hits), hit: body?.hit === true }
    }
    case 'reply':
      return issue(`/issues/${at(call.issue)}/replies`, {
        method: 'POST',
        json: { text: call.text },
      })
    case 'set-issue':
      return issue(`/issues/${at(call.issue)}`, {
        method: 'PATCH',
        json: { state: call.state, ...(call.reason ? { reason: call.reason } : {}) },
      })
    case 'my-issues': {
      const body = await api.json('/publisher/issues', GET)
      return {
        unanswered: number(body?.unanswered),
        items: each(body?.items, readIssueSummary),
      }
    }
    case 'heard':
      return { items: each((await api.json('/heard', GET))?.items, readHeard) }
    case 'heard-read':
      await api.json(`/heard/${at(call.issue)}/read`, { method: 'POST' })
      return null
    case 'counts':
      return { counts: readCounts((await api.json('/counts', GET))?.counts) }
    case 'count':
      await api.json('/counts', {
        method: 'POST',
        json: { kind: call.kind, name: call.name, how: call.how },
      })
      return null
    case 'tips':
      return must(readTips(await api.json(`/listings/${at(call.listing)}/tips`, GET)))
    case 'tip': {
      const { listing, amount, message, anonymous, key } = call
      const body = await api.json(`/listings/${at(listing)}/tips`, {
        method: 'POST',
        json: { amount, message, anonymous, key },
      })
      return {
        id: must(text(body?.id, 64)),
        undoUntil: must(text(body?.undoUntil, 40)),
        balance: number(body?.balance),
      }
    }
    case 'untip':
      return {
        balance: number((await api.json(`/tips/${at(call.tip)}`, { method: 'DELETE' }))?.balance),
      }
    case 'points': {
      const body = await api.json('/points', GET)
      const balance = number(body?.balance)
      return typeof body?.available === 'number'
        ? { balance, available: Math.min(balance, number(body.available)) }
        : { balance }
    }
    case 'tips-received':
      return readTipsReceived(must(await api.json('/tips/received', GET)))
    case 'thank':
      await api.json(`/tips/${at(call.tip)}/thank`, { method: 'POST' })
      return null
    case 'hide-tip':
      await api.json(`/tips/${at(call.tip)}`, { method: 'PATCH', json: { hidden: call.hidden } })
      return null
    case 'report': {
      const about = { author: 'authors', issue: 'issues', tip: 'tips' }[call.about]
      await api.json(`/${about}/${at(call.id)}/reports`, {
        method: 'POST',
        json: { reason: call.reason, ...(call.message ? { message: call.message } : {}) },
      })
      return null
    }
  }
}

/** What anyone may read without an account, as the directory and a listing's page are. */
export const PUBLIC_PEOPLE_CALLS: ReadonlySet<MarketPeopleCall['do']> = new Set([
  'author',
  'picture',
  'history',
  'issues',
  'issue',
  'counts',
  'tips',
])
