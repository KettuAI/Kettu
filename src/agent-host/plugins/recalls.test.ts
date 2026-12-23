import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketRecalls } from '@shared/market-publish'
import {
  packageFingerprint,
  type PluginRecall,
  type PluginRecallList,
} from '@shared/plugin-recalls'
import { fingerprintOf } from './recall-hold'
import { openRecall, readRecallList, recalls, type RecallSubject } from './recall-match'
import {
  emptyRecallsFile,
  parseRecallsFile,
  PluginRecalls,
  RECALLS_EVERY_MS,
  RECALLS_RETRY_MS,
  RECALLS_WAIT_MS,
  type RecallsDeps,
  type RecallsFile,
} from './recalls'

const LISTING = 'abcdefghij'
const FINGERPRINT = 'ab'.repeat(32)
const reason = { en: 'It sent your keys away.', 'zh-CN': '它把你的密钥发了出去。' }

const recall = (extra: Partial<PluginRecall>): PluginRecall => ({
  id: 'r-1',
  reason,
  recalledAt: 1_000,
  ...extra,
})
const list = (...items: unknown[]): PluginRecallList =>
  ({ version: 1, updatedAt: 1, recalls: items }) as PluginRecallList
const subject = (extra: Partial<RecallSubject>): RecallSubject => ({
  listingId: null,
  version: '1.2.0',
  repository: null,
  fingerprint: null,
  ...extra,
})

describe('the fingerprint of a package', () => {
  const file = (path: string, data: string) => ({ path, data: Buffer.from(data), mode: 0o644 })

  it('is the one the comment gives for others to check theirs against', () => {
    expect(fingerprintOf([file('b/c.txt', 'C'), file('a.txt', 'A')])).toBe(
      '52bc16a33272e97779c762a2518b75b2ee41ca06b320574c00a7a6f3003bb9d3',
    )
  })

  it('sorts by the bytes of the paths, not by UTF-16 units', () => {
    // U+FF5E sorts after U+1F600 in UTF-16 and before it in UTF-8.
    const files = ['\u{1F600}', '\uFF5E'].map((path) => ({ path, sha256: FINGERPRINT }))
    const bytes = (path: string) => Buffer.from(path).toString('hex')
    expect(bytes('\uFF5E') < bytes('\u{1F600}')).toBe(true)
    expect(packageFingerprint(files)).toBe(packageFingerprint([...files].reverse()))
  })

  it('changes with a name as with a content', () => {
    const one = fingerprintOf([file('a.js', 'x')])
    expect(fingerprintOf([file('b.js', 'x')])).not.toBe(one)
    expect(fingerprintOf([file('a.js', 'y')])).not.toBe(one)
  })
})

describe('what a recall names', () => {
  it('names a listing, and only the versions it gives', () => {
    const all = recall({ listingId: LISTING })
    const some = recall({ listingId: LISTING, versions: '>=1.2.0 <1.4.0' })
    expect(recalls(all, subject({ listingId: LISTING }))).toBe(true)
    expect(recalls(all, subject({ listingId: 'zzzzzzzzzz' }))).toBe(false)
    expect(recalls(some, subject({ listingId: LISTING, version: '1.3.9' }))).toBe(true)
    expect(recalls(some, subject({ listingId: LISTING, version: '1.4.0' }))).toBe(false)
    expect(recalls(some, subject({ listingId: LISTING, version: '1.1.9' }))).toBe(false)
    // A prerelease in the range and a version that does not read count as covered.
    expect(recalls(some, subject({ listingId: LISTING, version: '1.3.0-beta.1' }))).toBe(true)
    expect(recalls(some, subject({ listingId: LISTING, version: 'main' }))).toBe(true)
    expect(recalls(some, subject({ listingId: LISTING, version: null }))).toBe(true)
  })

  it('names a repository however its address was written', () => {
    const named = recall({ repository: 'https://github.com/bea/kit' })
    for (const repository of [
      'https://github.com/bea/kit',
      'https://github.com/Bea/Kit.git',
      'https://github.com/bea/kit/tree/main/plugins/one',
    ]) {
      expect(recalls(named, subject({ repository }))).toBe(true)
    }
    expect(recalls(named, subject({ repository: 'https://github.com/bea/kit-two' }))).toBe(false)
    expect(recalls(named, subject({}))).toBe(false)
  })

  it('names a package by its fingerprint wherever it came from, whatever its versions say', () => {
    const named = recall({ fingerprints: [FINGERPRINT], listingId: LISTING, versions: '9.x' })
    expect(recalls(named, subject({ fingerprint: FINGERPRINT }))).toBe(true)
    expect(recalls(named, subject({ fingerprint: 'cd'.repeat(32) }))).toBe(false)
  })

  it('passes over the recalls the user said yes to, one by one', () => {
    const both = list(
      recall({ id: 'one', listingId: LISTING }),
      recall({ id: 'two', listingId: LISTING, recalledAt: 2_000 }),
    )
    const mine = subject({ listingId: LISTING })
    expect(openRecall(both, mine, [])?.id).toBe('one')
    expect(openRecall(both, mine, ['one'])?.id).toBe('two')
    expect(openRecall(both, mine, ['one', 'two'])).toBeNull()
  })
})

describe('a list of recalls that is not as it should be', () => {
  it('is no list when it does not read as one', () => {
    for (const value of [null, 'x', [], {}, { version: 2, recalls: [] }, { version: 1 }]) {
      expect(readRecallList(value)).toBeNull()
    }
  })

  it('leaves out what does not read and keeps the rest', () => {
    const good = recall({ id: 'good', listingId: LISTING })
    const read = readRecallList(
      list(
        null,
        { ...good, id: 'a b' },
        { ...good, id: 'no-reason', reason: { en: '' } },
        { ...good, id: 'range', versions: 'not a range' },
        { ...good, id: 'elsewhere', repository: 'https://example.com/bea/kit' },
        { ...good, id: 'fingerprint', fingerprints: ['short'] },
        { id: 'nothing', reason, recalledAt: 1 },
        good,
      ),
    )
    expect(read?.recalls).toEqual([good])
  })

  it('keeps an entry as it was when its new form does not read', () => {
    const before = readRecallList(list(recall({ listingId: LISTING })))
    const after = readRecallList(
      list({ ...recall({ listingId: LISTING }), versions: '??' }),
      before,
    )
    expect(after?.recalls).toEqual(before?.recalls)
    expect(readRecallList(list(), before)?.recalls).toEqual([])
  })

  it('reads a list far longer than any there will be', () => {
    const many = Array.from({ length: 20_000 }, (_, i) =>
      recall({ id: `r-${i}`, repository: `https://github.com/bea/kit-${i}` }),
    )
    const read = readRecallList(list(...many))
    expect(read?.recalls).toHaveLength(20_000)
    expect(
      openRecall(read, subject({ repository: 'https://github.com/bea/kit-19999' }), [])?.id,
    ).toBe('r-19999')
  })
})

describe('keeping the list', () => {
  const answer = (value: unknown, etag: string | null = 'v1'): MarketRecalls => ({
    changed: true,
    etag,
    list: value,
  })

  function setup(options: Partial<RecallsDeps> & { kept?: RecallsFile } = {}) {
    let kept = options.kept ?? emptyRecallsFile()
    const applied: PluginRecallList[] = []
    const fetch = vi.fn<RecallsDeps['fetch']>(async () =>
      answer(list(recall({ listingId: LISTING }))),
    )
    const log = vi.fn()
    const recallsOfHost = new PluginRecalls({
      file: {
        load: async () => structuredClone(kept),
        save: (next) => {
          kept = structuredClone(next)
        },
        flush: async () => {},
      },
      fetch,
      allowed: () => true,
      apply: (next) => applied.push(next),
      log,
      ...options,
    })
    return { recalls: recallsOfHost, applied, fetch: options.fetch ?? fetch, log, kept: () => kept }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('applies the kept list before the network answers, and the new one after', async () => {
    const before = list(recall({ id: 'kept', listingId: LISTING }))
    const h = setup({ kept: { version: 1, etag: 'v0', list: before } })
    await h.recalls.refresh()
    expect(h.fetch).toHaveBeenCalledWith('v0')
    expect(h.applied.map((item) => item.recalls[0]!.id)).toEqual(['kept', 'r-1'])
    expect(h.kept()).toMatchObject({ etag: 'v1', list: { recalls: [{ id: 'r-1' }] } })
    h.recalls.stop()
  })

  it('reads the kept list without applying it, and applies it once started', async () => {
    const before = list(recall({ id: 'kept', listingId: LISTING }))
    const load = vi.fn(async () => ({ version: 1 as const, etag: null, list: before }))
    const h = setup({
      file: { load, save: () => {}, flush: async () => {} },
      allowed: () => false,
    })
    await h.recalls.read()
    expect(h.recalls.list()).toEqual(before)
    expect(h.applied).toEqual([])
    await h.recalls.refresh()
    expect(h.applied).toEqual([before])
    expect(load).toHaveBeenCalledTimes(1)
    h.recalls.stop()

    const broken = setup({
      file: {
        load: () => Promise.reject(new Error('unreadable')),
        save: () => {},
        flush: async () => {},
      },
    })
    await broken.recalls.read()
    expect(broken.recalls.list()).toBeNull()
    expect(broken.log).toHaveBeenCalledTimes(1)
  })

  it('keeps the last good list when the answer is broken or does not come', async () => {
    const before = list(recall({ id: 'kept', listingId: LISTING }))
    const kept: RecallsFile = { version: 1, etag: 'v0', list: before }
    const broken = setup({ kept, fetch: async () => answer('<html>') })
    await broken.recalls.refresh()
    expect(broken.recalls.list()).toEqual(before)
    expect(broken.kept()).toEqual(kept)
    broken.recalls.stop()
    const offline = setup({
      kept,
      fetch: async () => {
        throw new Error('offline')
      },
    })
    await offline.recalls.refresh()
    await offline.recalls.refresh()
    expect(offline.recalls.list()).toEqual(before)
    expect(offline.log).toHaveBeenCalledTimes(1)
    offline.recalls.stop()
  })

  it('keeps its list when nothing changed since', async () => {
    const before = list(recall({ id: 'kept', listingId: LISTING }))
    const h = setup({
      kept: { version: 1, etag: 'v0', list: before },
      fetch: async () => ({ changed: false }),
    })
    await h.recalls.refresh()
    expect(h.recalls.list()).toEqual(before)
    // Held again, for what could not be stopped the last time.
    expect(h.applied).toEqual([before, before])
    h.recalls.stop()
  })

  it('asks every hour, sooner after no answer, and not at all when it must not', async () => {
    const h = setup()
    h.recalls.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(RECALLS_EVERY_MS)
    expect(h.fetch).toHaveBeenCalledTimes(2)
    h.recalls.stop()
    await vi.advanceTimersByTimeAsync(RECALLS_EVERY_MS)
    expect(h.fetch).toHaveBeenCalledTimes(2)

    const fetch = vi.fn(async () => {
      throw new Error('offline')
    })
    const offline = setup({ fetch })
    offline.recalls.start()
    await vi.advanceTimersByTimeAsync(RECALLS_RETRY_MS)
    expect(fetch).toHaveBeenCalledTimes(2)
    offline.recalls.stop()

    const local = setup({ allowed: () => false })
    await local.recalls.refresh()
    await local.recalls.fresh()
    expect(local.fetch).not.toHaveBeenCalled()
    local.recalls.stop()
  })

  it('lets an install go on with the last list when the answer is slow', async () => {
    const before = list(recall({ id: 'kept', listingId: LISTING }))
    const h = setup({
      kept: { version: 1, etag: null, list: before },
      fetch: () => new Promise(() => {}),
    })
    let waited = false
    const fresh = h.recalls.fresh().then(() => {
      waited = true
    })
    await vi.advanceTimersByTimeAsync(RECALLS_WAIT_MS - 1)
    expect(waited).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await fresh
    expect(h.recalls.list()).toEqual(before)
    // The install that follows the look at the package does not wait a second time.
    await h.recalls.fresh()
  })

  it('does not ask again for one install after another', async () => {
    const h = setup()
    await h.recalls.fresh()
    await h.recalls.fresh()
    expect(h.fetch).toHaveBeenCalledTimes(1)
  })

  it('forgets the version of a kept list that does not read, so it is sent whole again', () => {
    expect(parseRecallsFile({ version: 1, etag: 'v1', list: 'x' })).toEqual(emptyRecallsFile())
  })
})
