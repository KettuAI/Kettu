// The people side of the Kettu Marketplace: who made a listing and everything else they made, what
// others tell them about it, how often things are installed or connected, and points given as tips.
// Every part is optional: a service without it answers that there is nothing there, which the
// clients show by leaving that part out.

import type { CommunityItem } from './market-community'
import {
  HANDLE,
  LISTING_ID,
  type MarketFailure,
  type MarketIcon,
  type MarketLocaleText,
  type PublishKind,
} from './market-publish'

/** A person or a publisher as others see them; `name` is empty for an account that has none. */
export interface MarketPerson {
  handle: string | null
  name: string
  /** A path of the service its picture is read from; null without one. */
  avatar: string | null
}

export interface MarketPublisherCard extends MarketPerson {
  official: boolean
}

export interface MarketAuthorLink {
  kind: 'github' | 'site'
  /** A GitHub login, or an https address without its scheme. */
  value: string
}

export interface MarketAuthor extends MarketPerson {
  handle: string
  official: boolean
  bio: string
  links: MarketAuthorLink[]
  works: number
  installs: number
  /** Points others gave them. */
  tips: number
  since: string
  /** Where they take feedback: here, or in their repository. */
  feedback: 'kettu' | 'repository'
}

/** The publisher's own page as they edit it. */
export interface MarketProfile extends MarketPerson {
  handle: string
  since: string
  bio: string
  github: string
  website: string
  feedback: 'kettu' | 'repository'
  acceptTips: boolean
}

export type MarketProfileChange = Partial<
  Pick<MarketProfile, 'handle' | 'name' | 'bio' | 'github' | 'website' | 'feedback' | 'acceptTips'>
>

/** Points a listing was given, by how many people, and whether it takes any. */
export interface MarketTipSum {
  sum: number
  people: number
  accepts: boolean
}

/** A listing where something else is about it. */
export interface MarketListingRef {
  id: string
  handle: string
  slug: string
  name: string
  kind: PublishKind
  locales?: Record<string, MarketLocaleText>
  icon?: MarketIcon | null
}

export type MarketIssueState = 'new' | 'seen' | 'fixed' | 'declined'

export interface MarketIssueSummary {
  id: string
  listing: MarketListingRef
  kind: 'bug' | 'idea'
  title: string
  state: MarketIssueState
  /** The version that settled it, once one did. */
  fixedIn: string | null
  /** How many people ran into it, or want it. */
  hits: number
  replies: number
  version: string
  system: string | null
  by: MarketPerson
  at: string
  /** Reported by this account. */
  yours: boolean
  /** This account said that it has it too. */
  hit: boolean
}

export type MarketIssuePost =
  | { id: string; at: string; by: MarketPerson; maker: boolean; text: string }
  | { id: string; at: string; event: MarketIssueState; version?: string }

export interface MarketIssue extends MarketIssueSummary {
  /** This account published the listing. */
  owner: boolean
  /** A record of recent activity came with it, which only its publisher and its reporter may read. */
  log: boolean
  posts: MarketIssuePost[]
}

export interface MarketIssueList {
  open: number
  done: number
  items: MarketIssueSummary[]
}

/** The issue many ran into that the publisher confirmed, said before anyone installs. */
export interface MarketKnownIssue {
  id: string
  title: string
  hits: number
}

export interface MarketVersionNote {
  version: string
  publishedAt: string
  notes: string
  fixes: MarketKnownIssue[]
}

/** What a publisher answered to something this account reported or ran into too. */
export interface MarketHeard {
  issue: MarketIssueSummary
  what: 'reply' | 'fixed' | 'declined'
  at: string
  text: string | null
}

export interface MarketGiver {
  id: string
  /** Null for someone who gave without their name. */
  by: MarketPerson | null
  amount: number
  said: string[]
  at: string
  yours: boolean
}

export interface MarketListingTips extends MarketTipSum {
  /** What this account gave, and whether it was thanked. */
  yours: { sum: number; thanked: boolean } | null
  items: MarketGiver[]
}

export interface MarketTipSent {
  id: string
  /** Until when it can be taken back. */
  undoUntil: string
  balance: number
}

export interface MarketTipReceived {
  id: string
  listing: MarketListingRef | null
  by: MarketPerson | null
  amount: number
  message: string | null
  hidden: boolean
  at: string
  thanked: boolean
  /** Given by Kettu, not by a person. */
  gift: boolean
}

export interface MarketTipsReceived {
  balance: number
  sum: number
  people: number
  accepts: boolean
  /** Not thanked yet. */
  waiting: number
  items: MarketTipReceived[]
}

export type MarketCountKind = 'mcp-server' | 'skill'
/** How often servers of the MCP Registry were connected and skills of GitHub installed. */
export type MarketCounts = Partial<
  Record<MarketCountKind, Record<string, { connects: number; installs: number }>>
>

export type MarketReportReason =
  'fake' | 'abuse' | 'spam' | 'steal' | 'harm' | 'different' | 'copy' | 'other'

/** One question to the people side of the Marketplace; `do` names it. */
export type MarketPeopleCall =
  | { do: 'author'; handle: string }
  | { do: 'picture'; path: string }
  | { do: 'profile' }
  | { do: 'set-profile'; change: MarketProfileChange }
  | { do: 'set-picture'; type: string; data: string }
  | { do: 'github-picture' }
  | { do: 'history'; listing: string }
  | { do: 'issues'; listing: string }
  | {
      do: 'report-issue'
      listing: string
      kind: 'bug' | 'idea'
      title: string
      body: string
      version: string
      system?: string
      app?: string
      log?: string
    }
  | { do: 'issue'; issue: string }
  | { do: 'issue-log'; issue: string }
  | { do: 'hit'; issue: string; on: boolean }
  | { do: 'reply'; issue: string; text: string }
  | { do: 'set-issue'; issue: string; state: 'new' | 'seen' | 'declined'; reason?: string }
  | { do: 'my-issues' }
  | { do: 'heard' }
  | { do: 'heard-read'; issue: string }
  | { do: 'counts' }
  | { do: 'count'; kind: MarketCountKind; name: string; how: 'connect' | 'install' }
  | { do: 'tips'; listing: string }
  | {
      do: 'tip'
      listing: string
      amount: number
      message?: string
      anonymous: boolean
      key: string
    }
  | { do: 'untip'; tip: string }
  | { do: 'points' }
  | { do: 'tips-received' }
  | { do: 'thank'; tip: string }
  | { do: 'hide-tip'; tip: string; hidden: boolean }
  | {
      do: 'report'
      about: 'author' | 'issue' | 'tip'
      id: string
      reason: MarketReportReason
      message?: string
    }

/** What each answers. */
export interface MarketPeopleResults {
  author: { author: MarketAuthor; listings: CommunityItem[] }
  picture: { type: string; data: string }
  profile: MarketProfile | null
  'set-profile': MarketProfile
  'set-picture': MarketProfile
  'github-picture': MarketProfile
  history: { versions: MarketVersionNote[] }
  issues: MarketIssueList
  'report-issue': MarketIssue
  issue: MarketIssue
  'issue-log': { text: string }
  hit: { hits: number; hit: boolean }
  reply: MarketIssue
  'set-issue': MarketIssue
  'my-issues': { unanswered: number; items: MarketIssueSummary[] }
  heard: { items: MarketHeard[] }
  'heard-read': null
  counts: { counts: MarketCounts }
  count: null
  tips: MarketListingTips
  tip: MarketTipSent
  untip: { balance: number }
  /** `available`: what of the balance may be given, where the service allows less than all. */
  points: { balance: number; available?: number }
  'tips-received': MarketTipsReceived
  thank: null
  'hide-tip': null
  report: null
}

export type MarketPeopleAnswer<K extends MarketPeopleCall['do'] = MarketPeopleCall['do']> =
  { result: MarketPeopleResults[K] } | { error: MarketFailure }

/** The longest each text may be, as the service takes it. */
export const MARKET_PEOPLE_LIMITS = {
  name: 40,
  bio: 160,
  title: 120,
  body: 4000,
  tipMessage: 60,
  log: 64 * 1024,
  picture: 512 * 1024,
  tip: 10_000,
} as const

export const MARKET_PICTURE_TYPES = ['image/png', 'image/webp', 'image/jpeg'] as const

const PICTURE_PATH = /^\/[A-Za-z0-9._~/-]{1,512}(?:\?v=[A-Za-z0-9._-]{1,128})?$/
const ID = /^[A-Za-z0-9_-]{1,64}$/
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max
const isSaid = (value: unknown, max: number): value is string =>
  isText(value, max) && value.trim().length > 0
const optional = (value: unknown, max: number): boolean => value === undefined || isText(value, max)

/** Whether a picture's path stays under the service, so that nothing else is ever asked for it. */
export function isPicturePath(path: unknown): path is string {
  return typeof path === 'string' && PICTURE_PATH.test(path) && !path.includes('..')
}

function isProfileChange(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const change = value as Record<string, unknown>
  const { name, bio } = MARKET_PEOPLE_LIMITS
  return (
    (change.handle === undefined ||
      (typeof change.handle === 'string' && HANDLE.test(change.handle))) &&
    optional(change.name, name) &&
    optional(change.bio, bio) &&
    optional(change.github, 39) &&
    optional(change.website, 200) &&
    (change.feedback === undefined ||
      change.feedback === 'kettu' ||
      change.feedback === 'repository') &&
    (change.acceptTips === undefined || typeof change.acceptTips === 'boolean')
  )
}

const REASONS: Record<'author' | 'issue' | 'tip', readonly MarketReportReason[]> = {
  author: ['fake', 'abuse', 'other'],
  issue: ['abuse', 'spam', 'other'],
  tip: ['abuse', 'spam', 'other'],
}

/**
 * A call as a client sent it, with each argument of the type and length its kind takes; null for
 * any other. Both ends check with it, since ids and paths go into addresses.
 */
export function marketPeopleCallOf(value: unknown): MarketPeopleCall | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const call = value as Record<string, unknown>
  const limits = MARKET_PEOPLE_LIMITS
  const id = (key: string): boolean => typeof call[key] === 'string' && ID.test(call[key])
  const listing = (): boolean => typeof call.listing === 'string' && LISTING_ID.test(call.listing)
  const fits = (): boolean => {
    switch (call.do) {
      case 'profile':
      case 'github-picture':
      case 'my-issues':
      case 'heard':
      case 'counts':
      case 'points':
      case 'tips-received':
        return true
      case 'author':
        return typeof call.handle === 'string' && HANDLE.test(call.handle)
      case 'picture':
        return isPicturePath(call.path)
      case 'set-profile':
        return isProfileChange(call.change)
      case 'set-picture':
        return (
          MARKET_PICTURE_TYPES.some((type) => type === call.type) &&
          isText(call.data, Math.ceil((limits.picture * 4) / 3) + 4)
        )
      case 'history':
      case 'issues':
      case 'tips':
        return listing()
      case 'report-issue':
        return (
          listing() &&
          (call.kind === 'bug' || call.kind === 'idea') &&
          isSaid(call.title, limits.title) &&
          isText(call.body, limits.body) &&
          isText(call.version, 64) &&
          optional(call.system, 60) &&
          optional(call.app, 30) &&
          optional(call.log, limits.log)
        )
      case 'issue':
      case 'issue-log':
      case 'heard-read':
        return id('issue')
      case 'hit':
        return id('issue') && typeof call.on === 'boolean'
      case 'reply':
        return id('issue') && isSaid(call.text, limits.body)
      case 'set-issue':
        return (
          id('issue') &&
          (call.state === 'new' ||
            call.state === 'seen' ||
            (call.state === 'declined' && isSaid(call.reason, limits.body)))
        )
      case 'count':
        return (
          (call.kind === 'mcp-server' || call.kind === 'skill') &&
          isSaid(call.name, 300) &&
          (call.how === 'connect' || call.how === 'install')
        )
      case 'tip':
        return (
          listing() &&
          Number.isSafeInteger(call.amount) &&
          (call.amount as number) >= 1 &&
          (call.amount as number) <= limits.tip &&
          optional(call.message, limits.tipMessage) &&
          typeof call.anonymous === 'boolean' &&
          typeof call.key === 'string' &&
          UUID.test(call.key)
        )
      case 'untip':
      case 'thank':
        return id('tip')
      case 'hide-tip':
        return id('tip') && typeof call.hidden === 'boolean'
      case 'report': {
        if (call.about !== 'author' && call.about !== 'issue' && call.about !== 'tip') return false
        const known =
          call.about === 'author' ? typeof call.id === 'string' && HANDLE.test(call.id) : id('id')
        return (
          known &&
          REASONS[call.about].some((reason) => reason === call.reason) &&
          optional(call.message, limits.body)
        )
      }
      default:
        return false
    }
  }
  return fits() ? (call as MarketPeopleCall) : null
}

/** Whether an answer says that the service has no such part, or that nothing is there. */
export function isMarketAbsent(failure: MarketFailure): boolean {
  return failure.status === 404 || failure.code === 'not_found' || failure.code === 'unsupported'
}

/** Whether a tip can go to a listing: it is on public sale here, not Kettu's own, and takes some. */
export function takesTips(
  listing: { official: boolean; tips?: MarketTipSum | null } | null | undefined,
): boolean {
  return Boolean(listing && !listing.official && listing.tips?.accepts)
}
