import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { turnNumberOfEntry } from '../selection-quote'
import { clearDraft, type DraftQuote } from './drafts'
import {
  addDraftQuote,
  chipRemovalRange,
  decodeClipboardQuotes,
  draftQuotes,
  encodeClipboardQuotes,
  findQuoteTokens,
  importDraftQuotes,
  quoteSummary,
  quoteToken,
  referencedDraftQuotes,
  restoreDraftQuotes,
  serializeComposerQuotes,
  setDraftQuotes,
} from './draft-quotes'

const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size
  },
})

beforeEach(() => {
  storage.clear()
  for (const id of ['s1', 's2']) {
    clearDraft(id)
    setDraftQuotes(id, [])
  }
})

describe('serializeComposerQuotes (#3558)', () => {
  const q1: DraftQuote = {
    id: 'q1',
    text: 'Keep the last cache hit rate after TTL expiry.',
    entryId: 'e2',
    start: 0,
    end: 46,
    turnNumber: 2,
  }
  const q2: DraftQuote = {
    id: 'q2',
    text: 'Line 1\n\nLine 2\n  indented',
    entryId: 'e4',
    start: 10,
    end: 35,
    turnNumber: 3,
  }

  it('serializes a single quote chip alone as a clean Markdown blockquote', () => {
    expect(serializeComposerQuotes('[[quote:q1]] ', [q1])).toBe(
      '> Keep the last cache hit rate after TTL expiry.',
    )
  })

  it('serializes consecutive leading quote chips followed by inline prose', () => {
    expect(
      serializeComposerQuotes('[[quote:q1]] [[quote:q2]] Please update both and add tests', [
        q1,
        q2,
      ]),
    ).toBe(
      [
        '> Keep the last cache hit rate after TTL expiry.',
        '> Line 1\n>\n> Line 2\n>   indented',
        'Please update both and add tests',
      ].join('\n\n'),
    )
  })

  it('serializes quote chips interleaved mid-sentence preserving exact order', () => {
    expect(
      serializeComposerQuotes('请帮我把 [[quote:q1]] 调整为 [[quote:q2]] 的口径', [q1, q2]),
    ).toBe(
      [
        '请帮我把',
        '> Keep the last cache hit rate after TTL expiry.',
        '调整为',
        '> Line 1\n>\n> Line 2\n>   indented',
        '的口径',
      ].join('\n\n'),
    )
  })

  it('preserves multi-line surrounding prose and leaves unknown tokens or quote-free text untouched', () => {
    expect(
      serializeComposerQuotes('First line\nSecond line\n[[quote:q1]]\nThird line\nFourth line', [
        q1,
      ]),
    ).toBe(
      'First line\nSecond line\n\n> Keep the last cache hit rate after TTL expiry.\n\nThird line\nFourth line',
    )
    expect(serializeComposerQuotes('Literal [[quote:unknown]] stays text', [q1])).toBe(
      'Literal [[quote:unknown]] stays text',
    )
    expect(serializeComposerQuotes('  indented plain message\n', [q1])).toBe(
      '  indented plain message\n',
    )
  })
})

describe('quote summary, token matching, and close-button removal range', () => {
  it('collapses multiline whitespace into a single-line summary', () => {
    expect(quoteSummary('First line\n\n  second\tline  ')).toBe('First line second line')
  })

  it('finds only resolved tokens and deduplicates referenced quotes', () => {
    const q1: DraftQuote = { id: 'q1', text: 'Alpha' }
    const byId = new Map([[q1.id, q1]])
    const text = `${quoteToken('q1')} and ${quoteToken('q1')} and [[quote:missing]]`
    expect(findQuoteTokens(text, (id) => byId.get(id) ?? null)).toEqual([
      { from: 0, to: 12, quote: q1, label: 'Alpha' },
      { from: 17, to: 29, quote: q1, label: 'Alpha' },
    ])
    expect(referencedDraftQuotes(text, [q1])).toEqual([q1])
  })

  it('swallows one redundant space when removing a quote chip via close button', () => {
    const remove = (doc: string, from: number, to: number) => {
      const range = chipRemovalRange(doc, from, to)
      return `${doc.slice(0, range.from)}${doc.slice(range.to)}`
    }
    expect(remove('[[quote:q1]] ', 0, 12)).toBe('')
    expect(remove('[[quote:q1]] hello', 0, 12)).toBe('hello')
    expect(remove('[[quote:q1]] [[quote:q2]] hello', 0, 12)).toBe('[[quote:q2]] hello')
    expect(remove('[[quote:q1]] [[quote:q2]] hello', 13, 25)).toBe('[[quote:q1]] hello')
    expect(remove('hello [[quote:q1]]', 6, 18)).toBe('hello')
    expect(remove('hello [[quote:q1]] world', 6, 18)).toBe('hello world')
    expect(remove('hello\n[[quote:q1]]\nworld', 6, 18)).toBe('hello\n\nworld')
    expect(remove('foo[[quote:q1]]bar', 3, 15)).toBe('foobar')
  })
})

describe('draft quotes store and clipboard round-trip', () => {
  it('adds quotes with unique ids, skips blank input, and restores on failed send', () => {
    expect(addDraftQuote('s1', '', { text: '   \n\t ' })).toBeNull()

    const first = addDraftQuote('s1', '', {
      text: '  First\r\nquote  ',
      entryId: 'e1',
      start: 2,
      end: 15,
      turnNumber: 1,
    })
    expect(first).not.toBeNull()
    expect(first!.text).toBe('First\nquote')

    const second = addDraftQuote('s1', `${quoteToken(first!.id)} `, {
      text: 'Second quote',
      entryId: 'e2',
      turnNumber: 2,
    })
    expect(second).not.toBeNull()
    expect(second!.id).not.toBe(first!.id)
    expect(draftQuotes('s1')).toEqual([first, second])

    // Simulate failed send restore when a newer quote was already added.
    const taken = draftQuotes('s1')
    setDraftQuotes('s1', [])
    const newer = addDraftQuote('s1', '', { text: 'Newer quote' })!
    restoreDraftQuotes('s1', taken)
    expect(draftQuotes('s1')).toEqual([first, second, newer])
  })

  it('round-trips quotes through clipboard encoding and remaps colliding ids across drafts', () => {
    const q1 = addDraftQuote('s1', '', { text: 'Original quote', entryId: 'e1', turnNumber: 1 })!
    const raw = `Compare ${quoteToken(q1.id)} here`
    const payload = encodeClipboardQuotes(raw, draftQuotes('s1'))
    expect(payload).not.toBeNull()
    const decoded = decodeClipboardQuotes(payload!)
    expect(decoded).toEqual({ raw, quotes: [q1] })

    // Seed draft s2 with a DIFFERENT quote that shares q1's id to verify collision remapping.
    setDraftQuotes('s2', [{ id: q1.id, text: 'Different quote in s2' }])
    const importedRaw = importDraftQuotes(
      's2',
      `${quoteToken(q1.id)} `,
      decoded!.raw,
      decoded!.quotes,
    )
    expect(importedRaw).not.toBe(raw)
    expect(serializeComposerQuotes(importedRaw, draftQuotes('s2'))).toBe(
      'Compare\n\n> Original quote\n\nhere',
    )
    expect(draftQuotes('s2')).toHaveLength(2)
  })
})

describe('turnNumberOfEntry', () => {
  const user = (id: string, extra: Partial<Extract<ThreadEntry, { kind: 'user' }>> = {}) =>
    ({ id, kind: 'user', content: [], ...extra }) as ThreadEntry
  const agent = (id: string) =>
    ({ id, kind: 'agent', markdown: '', attachments: [], streaming: false }) as ThreadEntry

  it('counts user turns accurately when the full thread is loaded', () => {
    const replica = {
      older: null,
      state: {
        order: ['u1', 'a1', 'a2', 'sys', 'u2', 'a3'],
        byId: {
          u1: user('u1'),
          a1: agent('a1'),
          a2: agent('a2'),
          sys: user('sys', { kettu: true }),
          u2: user('u2'),
          a3: agent('a3'),
        },
      },
    }
    expect(turnNumberOfEntry(replica, null, 'a1')).toBe(1)
    expect(turnNumberOfEntry(replica, null, 'a2')).toBe(1)
    expect(turnNumberOfEntry(replica, null, 'a3')).toBe(2)
    expect(turnNumberOfEntry(replica, null, 'missing')).toBeUndefined()
  })

  it('computes exact turn numbers across paginated threads when outline is cached and omits them otherwise', () => {
    const replica = {
      older: 10,
      state: {
        order: ['a4', 'u5', 'a5', 'u6', 'a6'],
        byId: {
          a4: agent('a4'),
          u5: user('u5'),
          a5: agent('a5'),
          u6: user('u6'),
          a6: agent('a6'),
        },
      },
    }
    expect(turnNumberOfEntry(replica, null, 'a5')).toBeUndefined()

    const outline = [
      { entryId: 'u1', pos: 0 },
      { entryId: 'u2', pos: 3 },
      { entryId: 'u3', pos: 6 },
      { entryId: 'u4', pos: 8 },
      { entryId: 'u5', pos: 11 },
    ]
    expect(turnNumberOfEntry(replica, outline, 'a4')).toBe(4)
    expect(turnNumberOfEntry(replica, outline, 'a5')).toBe(5)
    // u6 is newly sent and not yet in the cached outline.
    expect(turnNumberOfEntry(replica, outline, 'a6')).toBe(6)
  })
})
