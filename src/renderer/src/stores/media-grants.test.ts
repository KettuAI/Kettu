import { afterEach, describe, expect, it, vi } from 'vitest'

const hostMock = vi.fn()

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
}))

import {
  clearMediaGrantCache,
  invalidateMediaForSession,
  openMedia,
} from '@renderer/features/session/media/grants'

describe('media grants cache', () => {
  afterEach(() => {
    clearMediaGrantCache()
    hostMock.mockReset()
  })

  it('同失效版本内复用 not_found/forbidden 否定结果，失效后重新向后端核验', async () => {
    let calls = 0
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'media.open') {
        calls++
        return calls === 1
          ? { kind: 'not_found' }
          : {
              kind: 'granted',
              grant: {
                url: 'kettu-media://tok-found/missing.png?m=1',
                kind: 'image',
                mimeType: 'image/png',
                size: 100,
                mtimeMs: 1,
                version: '100:1:1:abc',
              },
            }
      }
      return undefined
    })

    expect(await openMedia('/p', '/tmp/missing.png', 's-neg')).toEqual({ kind: 'not_found' })
    expect(calls).toBe(1)

    // 同一失效版本内再次请求直接命中缓存，不穿透后端
    expect(await openMedia('/p', '/tmp/missing.png', 's-neg')).toEqual({ kind: 'not_found' })
    expect(calls).toBe(1)

    // 会话媒体失效后重新向后端请求
    invalidateMediaForSession('s-neg')
    const after = await openMedia('/p', '/tmp/missing.png', 's-neg')
    expect(after.kind).toBe('granted')
    expect(calls).toBe(2)
  })
})
