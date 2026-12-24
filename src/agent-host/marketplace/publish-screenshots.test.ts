import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { MarketCall, MineListing } from '@shared/market-publish'
import { MarketCallError } from './market-call-error'
import { pickScreenshots, showScreenshots } from './publish-screenshots'

/** A PNG header of a size of its own, which is all the check reads. */
function png(width: number): Buffer {
  const data = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
  data.writeUInt32BE(13, 8)
  data.write('IHDR', 12, 'latin1')
  data.writeUInt32BE(width, 16)
  data.writeUInt32BE(100, 20)
  return data
}
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const added = (data: Buffer) => ({ type: 'image/png' as const, data: data.toString('base64') })

const A = png(101)
const B = png(102)
const C = png(103)
const FILES = [
  { path: 'shots/a.png', data: A },
  { path: 'shots/b.png', data: B },
]

/** A made-up service holding one listing's screenshots; `refuse` is the call it fails. */
function service(first: Buffer[], refuse?: MarketCall['kind']) {
  let shown = first.map(sha)
  const calls: string[] = []
  const listing = () =>
    ({
      id: 'abcdefgh23',
      screenshots: shown.map((sha256) => ({ url: sha256, sha256, type: 'image/png' })),
    }) as unknown as MineListing
  const call = async (given: MarketCall): Promise<MineListing> => {
    calls.push(given.kind)
    if (given.kind === refuse) {
      throw new MarketCallError({ code: 'storage_full', status: 413, message: 'Full.' })
    }
    if (given.kind === 'screenshot') shown.push(sha(Buffer.from(given.data, 'base64')))
    if (given.kind === 'update') {
      const { screenshots = [] } = given.change
      if (screenshots.some((each) => !shown.includes(each))) throw new Error('not uploaded')
      shown = screenshots
    }
    return listing()
  }
  return { call, calls, listing, shown: () => shown }
}

describe('a first publish’s screenshots', () => {
  it('leaves the folder’s own as the service took them', async () => {
    const picked = pickScreenshots([{ path: 'shots/a.png' }, { path: 'shots/b.png' }], FILES)
    expect(picked.paths).toEqual(['shots/a.png', 'shots/b.png'])
    const market = service([A, B])
    await showScreenshots(market.call, market.listing(), picked)
    expect(market.calls).toEqual([])
  })

  it('adds, removes and orders them as the page showed them', async () => {
    const picked = pickScreenshots([added(C), { path: 'shots/b.png' }], FILES)
    // A service that reads the folder by itself has the removed one too.
    const market = service([A, B])
    const { failure } = await showScreenshots(market.call, market.listing(), picked)
    expect(failure).toBeNull()
    expect(market.shown()).toEqual([sha(C), sha(B)])
    expect(market.calls).toEqual(['update', 'screenshot', 'update'])
  })

  it('takes them all off, and shows the same image once', async () => {
    const none = service([A])
    await showScreenshots(none.call, none.listing(), pickScreenshots([], FILES))
    expect(none.shown()).toEqual([])
    const twice = service([A])
    const picked = pickScreenshots([{ path: 'shots/a.png' }, added(A)], FILES)
    await showScreenshots(twice.call, twice.listing(), picked)
    expect(twice.shown()).toEqual([sha(A)])
    expect(twice.calls).toEqual([])
  })

  it('says why one is not there, and keeps the rest', async () => {
    const market = service([A], 'screenshot')
    const picked = pickScreenshots([added(C), { path: 'shots/a.png' }], FILES)
    const { listing, failure } = await showScreenshots(market.call, market.listing(), picked)
    expect(failure?.code).toBe('storage_full')
    expect(listing.screenshots).toHaveLength(1)

    // Only the folder's own files, and only images, go up.
    const bad = pickScreenshots([{ path: '../secret.png' }, added(Buffer.from('<svg/>'))], FILES)
    expect(bad).toMatchObject({ paths: [], order: [] })
    expect(bad.error).toBeTruthy()
  })
})
