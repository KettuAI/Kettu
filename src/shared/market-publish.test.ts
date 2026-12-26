import { describe, expect, it } from 'vitest'
import {
  LISTING_DESCRIPTION_CHARS,
  LISTING_LINE_CHARS,
  addUnsaved,
  clearUnsaved,
  isPublishedReadyForAccount,
  isSpentDraft,
  savesListingText,
  lineLength,
  lineProblem,
  marketAccountIdentity,
  parseDraftEdits,
  publishFixesOf,
  sameMarketAccount,
  type MarketAccount,
  type MarketMine,
  type MarketPublished,
  type PublishDraft,
  type PublishDraftEdits,
} from './market-publish'

const fits = 'x'.repeat(LISTING_LINE_CHARS)
const over = 'x'.repeat(LISTING_LINE_CHARS + 1)

describe('lineLength', () => {
  it('counts display width, a CJK character or emoji as two, not UTF-16 units', () => {
    expect(lineLength('abc')).toBe(3)
    expect(lineLength('写提交说明')).toBe(10)
    expect(lineLength('a\u{1F600}b')).toBe(4)
  })

  it('counts nothing for an empty text', () => {
    expect(lineLength('')).toBe(0)
  })
})

describe('lineProblem', () => {
  it('lets a line of the limit through and stops one past it', () => {
    expect(lineProblem(fits)).toBeNull()
    expect(lineProblem(over)).toBe('long')
  })

  it('counts a line of CJK or emoji by width, 30 of them to a line', () => {
    const emoji = '\u{1F600}'.repeat(LISTING_LINE_CHARS / 2)
    expect(lineProblem(emoji)).toBeNull()
    expect(lineProblem(`${emoji}\u{1F600}`)).toBe('long')
    expect(lineProblem('写'.repeat(30))).toBeNull()
    expect(lineProblem('写'.repeat(31))).toBe('long')
  })

  it('ignores the spaces around a line', () => {
    expect(lineProblem(`  ${fits}  `)).toBeNull()
  })

  it('refuses an empty line and a line break', () => {
    expect(lineProblem('')).toBe('empty')
    expect(lineProblem('   ')).toBe('empty')
    expect(lineProblem('one\ntwo')).toBe('multiline')
    expect(lineProblem('one\r\ntwo')).toBe('multiline')
  })

  it('keeps a longer line that is listed already until it is edited', () => {
    const listed = 'y'.repeat(LISTING_DESCRIPTION_CHARS)
    expect(lineProblem(listed, listed)).toBeNull()
    // The first edit has to bring it to the limit, however little it changes.
    expect(lineProblem(listed.slice(1), listed)).toBe('long')
    expect(lineProblem(listed.slice(0, LISTING_LINE_CHARS), listed)).toBeNull()
  })

  it('does not keep a line that was never listed', () => {
    expect(lineProblem(over, null)).toBe('long')
    expect(lineProblem(over, fits)).toBe('long')
  })

  it('does not keep an empty or multi-line line either', () => {
    expect(lineProblem('', '')).toBe('empty')
    expect(lineProblem('a\nb', 'a\nb')).toBe('multiline')
  })

  it('takes another limit when asked', () => {
    expect(lineProblem('abcd', null, 3)).toBe('long')
    expect(lineProblem('abc', null, 3)).toBeNull()
  })
})

const ALICE: MarketAccount = { name: 'Alice', email: 'alice@example.com' }
const BOB: MarketAccount = { name: 'Bob', email: 'bob@example.com' }

function makePublished(account: MarketAccount | null): MarketPublished {
  return {
    account,
    mine: null,
    error: null,
    drafts: [],
    origins: {},
  }
}

describe('sameMarketAccount', () => {
  it('matches identical accounts and case-insensitive emails', () => {
    expect(sameMarketAccount(ALICE, { name: 'Alice', email: 'alice@example.com' })).toBe(true)
    expect(sameMarketAccount(ALICE, { name: 'Alice Renamed', email: '  ALICE@example.com ' })).toBe(
      true,
    )
    expect(sameMarketAccount(null, null)).toBe(true)
    expect(sameMarketAccount(undefined, undefined)).toBe(true)
  })

  it('distinguishes signed-out, unknown, and different accounts', () => {
    expect(sameMarketAccount(undefined, null)).toBe(false)
    expect(sameMarketAccount(undefined, ALICE)).toBe(false)
    expect(sameMarketAccount(null, ALICE)).toBe(false)
    expect(sameMarketAccount(ALICE, null)).toBe(false)
    expect(sameMarketAccount(ALICE, BOB)).toBe(false)
    expect(sameMarketAccount({ name: 'A', email: '' }, { name: 'B', email: '' })).toBe(false)
  })
})

describe('isPublishedReadyForAccount', () => {
  it('rejects null published, signed-out snapshots, and mismatched accounts', () => {
    expect(isPublishedReadyForAccount(ALICE, null)).toBe(false)
    expect(isPublishedReadyForAccount(ALICE, makePublished(null))).toBe(false)
    expect(isPublishedReadyForAccount(null, makePublished(null))).toBe(false)
    expect(isPublishedReadyForAccount(null, makePublished(ALICE))).toBe(false)
    expect(isPublishedReadyForAccount(undefined, makePublished(ALICE))).toBe(false)
    expect(isPublishedReadyForAccount(BOB, makePublished(ALICE))).toBe(false)
  })

  it('accepts published snapshots matching the current signed-in account', () => {
    expect(isPublishedReadyForAccount(ALICE, makePublished(ALICE))).toBe(true)
    expect(
      isPublishedReadyForAccount(
        { name: 'Alice', email: 'ALICE@EXAMPLE.COM' },
        makePublished(ALICE),
      ),
    ).toBe(true)
  })
})

describe('marketAccountIdentity', () => {
  it('returns a safe signed-out identity when account is null or undefined', () => {
    expect(marketAccountIdentity(null)).toEqual({
      signedIn: false,
      name: null,
      email: null,
      initial: null,
      avatar: null,
    })
    expect(marketAccountIdentity(undefined)).toEqual({
      signedIn: false,
      name: null,
      email: null,
      initial: null,
      avatar: null,
    })
  })

  it('derives name and uppercase initial with safe fallbacks', () => {
    expect(marketAccountIdentity({ name: '  alice ', email: 'a@example.com' })).toEqual({
      signedIn: true,
      name: 'alice',
      email: 'a@example.com',
      initial: 'A',
      avatar: null,
    })
    expect(marketAccountIdentity({ name: null, email: 'bob@example.com' })).toEqual({
      signedIn: true,
      name: 'bob@example.com',
      email: 'bob@example.com',
      initial: 'B',
      avatar: null,
    })
    expect(marketAccountIdentity({ name: '   ', email: '   ' })).toEqual({
      signedIn: true,
      name: null,
      email: '   ',
      initial: null,
      avatar: null,
    })
  })
})

describe('what a listing does not have yet', () => {
  const edits: PublishDraftEdits = {
    language: 'en',
    name: 'PR',
    description: 'PR.',
    locales: {},
    about: 'Saved already',
    categories: ['coding'],
    notes: null,
    visibility: null,
    examples: null,
    homepage: null,
    license: null,
    updatedAt: 1,
  }
  const draft: PublishDraft = {
    id: 'draft-1',
    path: '/home/me/skill',
    manifest: { slug: 'pr', name: 'PR', kind: 'skill', description: 'PR.', version: '1.1.0' },
    listingId: 'abcdefghij',
    sessionId: null,
    sessionTitle: null,
    agentId: null,
    createdAt: 1,
    error: null,
    problems: [],
    edits,
  }
  const mine = (categories?: string[]) =>
    ({ listings: [{ id: 'abcdefghij', categories }] }) as unknown as MarketMine

  it('clears what was saved, and keeps a field changed again and other languages', () => {
    const now = addUnsaved(
      { about: 'Two ', homepage: null, locales: { ja: { name: 'J', description: 'j' } } },
      { locales: { fr: { name: 'F', description: 'f' } }, readmes: { ja: 'R' } },
    )
    expect(clearUnsaved(now, { about: 'One' })).toEqual(now)
    expect(
      clearUnsaved(now, {
        about: 'Two',
        homepage: null,
        locales: { fr: { name: 'F', description: 'f' } },
        readmes: { ja: 'R' },
      }),
    ).toEqual({ locales: { ja: { name: 'J', description: 'j' } } })
  })

  it('takes a listing’s text as saved at once unless the service says it is not', () => {
    // No listing yet, one without categories and an unread account say nothing of the service.
    expect(savesListingText(mine())).toBe(true)
    expect(savesListingText({ ...mine(), listings: [] })).toBe(true)
    expect(savesListingText(null)).toBe(true)
    expect(savesListingText({ ...mine(['coding']), savesListingText: false })).toBe(false)
  })

  it('takes a draft with nothing left to publish as spent, and no other', () => {
    expect(isSpentDraft(draft, mine(['coding']))).toBe(true)
    // A service that takes the text with the next version has none of it yet.
    expect(isSpentDraft(draft, mine())).toBe(false)
    expect(isSpentDraft(draft, { ...mine(), savesListingText: true })).toBe(true)
    expect(isSpentDraft(draft, { ...mine(['coding']), savesListingText: false })).toBe(false)
    expect(isSpentDraft({ ...draft, listingId: null }, mine([]))).toBe(false)
    expect(isSpentDraft({ ...draft, error: 'No' }, mine([]))).toBe(false)
    expect(isSpentDraft({ ...draft, sessionId: 'sess-1' }, mine([]))).toBe(false)
    expect(isSpentDraft({ ...draft, edits: { ...edits, notes: 'New' } }, mine([]))).toBe(false)
    expect(isSpentDraft({ ...draft, edits: { ...edits, unsaved: {} } }, mine([]))).toBe(true)
    expect(
      isSpentDraft({ ...draft, edits: { ...edits, unsaved: { license: null } } }, mine([])),
    ).toBe(false)
  })

  it('reads unsaved changes back field by field', () => {
    const unsaved = {
      about: 'A README',
      homepage: null,
      locales: { ja: { name: 'J', description: 'j' } },
      readmes: { ja: 'R' },
    }
    expect(parseDraftEdits({ ...edits, unsaved })).toEqual({ ...edits, unsaved })
    expect(
      parseDraftEdits({
        ...edits,
        unsaved: { name: 1, license: 'not a license!', readmes: { '../x': 'R' } },
      })?.unsaved,
    ).toEqual({})
    expect(parseDraftEdits(edits)).toEqual(edits)
  })
})

describe('publishFixesOf', () => {
  it('keeps each id once and drops what cannot be one', () => {
    expect(publishFixesOf(['a1', 'a1', '../x', 3, 'b-2'])).toEqual(['a1', 'b-2'])
    expect(publishFixesOf('a1')).toBeNull()
  })
})
