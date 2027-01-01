import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketIcon } from '@shared/market-publish'
import {
  MAX_MARKET_PICTURES,
  PICTURE_RETRY_MS,
  PICTURES_AT_ONCE,
  pictureKey,
  retainPictures,
  useMarketPicturesStore,
  wantPicture,
  type MarketPicture,
} from '@renderer/stores/market-pictures'

const picture = (n: number): MarketPicture => ({
  kind: 'image',
  of: {
    url: `/api/v1/marketplace/listings/a${n}/versions/1.0.0/icon`,
    sha256: n.toString(16).padStart(64, '0'),
    type: 'image/png',
  },
})
const src = (n: number): string => `data:image/png;base64,${n}`
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0)

describe('the pictures of the Marketplace (#14561)', () => {
  const originalAgents = window.kettu.agents
  const asked: number[] = []
  let answer: (n: number) => Promise<string | null>
  const releases: (() => void)[] = []
  const want = (n: number): (() => void) => {
    const release = wantPicture(null, picture(n))
    releases.push(release)
    return release
  }
  const here = (n: number): string | undefined =>
    useMarketPicturesStore.getState().pictures[pictureKey(null, picture(n))]

  beforeEach(() => {
    vi.useFakeTimers()
    asked.length = 0
    Object.assign(window.kettu, {
      agents: {
        request: (method: string, params: { shot: MarketIcon }) => {
          expect(method).toBe('market.screenshot')
          const n = parseInt(params.shot.sha256, 16)
          asked.push(n)
          return answer(n)
        },
      },
    })
    useMarketPicturesStore.setState({ pictures: {} })
  })

  afterEach(async () => {
    releases.splice(0).forEach((release) => release())
    await settle()
    vi.useRealTimers()
    Object.assign(window.kettu, { agents: originalAgents })
  })

  it('reads a few at once and none that left the screen while it waited', async () => {
    const open: (() => void)[] = []
    answer = (n) => new Promise((resolve) => open.push(() => resolve(src(n))))
    for (let n = 0; n < PICTURES_AT_ONCE + 3; n++) want(n)
    releases[PICTURES_AT_ONCE]!()
    await settle()
    expect(asked).toHaveLength(PICTURES_AT_ONCE)
    while (open.length > 0) {
      open.splice(0).forEach((give) => give())
      await settle()
    }
    expect(asked).not.toContain(PICTURES_AT_ONCE)
    expect(here(PICTURES_AT_ONCE + 2)).toBe(src(PICTURES_AT_ONCE + 2))
  })

  it('asks once for a picture shown in two places', async () => {
    answer = (n) => Promise.resolve(src(n))
    want(1)()
    want(1)
    want(1)
    await settle()
    want(1)
    await settle()
    expect(asked).toEqual([1])
  })

  it('asks again for one that did not come while it is still on screen', async () => {
    answer = () => Promise.resolve(null)
    want(1)
    want(2)()
    await settle()
    expect(here(1)).toBeUndefined()
    answer = (n) => Promise.resolve(src(n))
    asked.length = 0
    await vi.advanceTimersByTimeAsync(PICTURE_RETRY_MS)
    expect(asked).toEqual([1])
    expect(here(1)).toBe(src(1))
  })

  it('keeps no more than its limit, but never drops one on screen', async () => {
    answer = (n) => Promise.resolve(src(n))
    want(0)
    await settle()
    const release = retainPictures([pictureKey(null, picture(0))])
    for (let n = 1; n < MAX_MARKET_PICTURES + 20; n++) want(n)
    await settle()
    expect(here(0)).toBe(src(0))
    expect(Object.keys(useMarketPicturesStore.getState().pictures).length).toBeLessThanOrEqual(
      MAX_MARKET_PICTURES,
    )
    release()
  })
})
