import { describe, expect, it } from 'vitest'
import { KettuShare } from './kettu'
import { onceFetch, type OnceSession } from './once'

/**
 * A session as Chromium has it: a request on a connection kept from an earlier one is sent again
 * when that closes without an answer, one on a new connection is not.
 */
function chromium(service: (init: RequestInit) => Promise<Response>): OnceSession {
  let kept = 0
  return {
    setProxy: async () => {},
    closeAllConnections: async () => {
      kept = 0
    },
    fetch: async (_url, init) => {
      for (;;) {
        const reused = kept > 0
        if (reused) kept--
        try {
          const response = await service(init)
          kept += 2
          return response
        } catch (error) {
          if (!reused) throw error
        }
      }
    },
  }
}

const PAGE = { id: 'abcdefghij', url: 'https://abcdefghij.pages.example/', access: 'private' }

/** A service that keeps every page it is sent, and loses the answers while `losing`. */
function service() {
  const state = { pages: 0, updates: 0, losing: false }
  const answer = async (init: RequestInit): Promise<Response> => {
    if (init.method === 'POST') state.pages++
    if (init.method === 'PUT') state.updates++
    if (state.losing && init.method !== 'GET') throw new Error('net::ERR_EMPTY_RESPONSE')
    return new Response(JSON.stringify({ ...PAGE, pages: [], usage: { bytes: 0, limit: 1 } }))
  }
  return { state, answer }
}

const files = [{ path: 'index.html', bytes: new Uint8Array([1]) }]

describe('a request that must be sent once', () => {
  it('makes one page when the answer to a first publish is lost', async () => {
    const { state, answer } = service()
    const shared = chromium(answer)
    const once = onceFetch(
      () => chromium(answer),
      () => ({ mode: 'direct' }),
    )
    const share = new KettuShare({
      base: 'https://account.example',
      token: 'token',
      fetch: shared.fetch,
      create: once,
    })
    await share.list()
    await share.publish(files, {}, 'private')
    state.pages = 0
    state.losing = true
    await expect(share.publish(files, {}, 'private')).rejects.toMatchObject({
      failure: 'network',
      uncertain: true,
    })
    expect(state.pages).toBe(1)

    // An update may go again: the page is the same one after it.
    await expect(share.update(PAGE.id, files)).rejects.toMatchObject({ failure: 'network' })
    expect(state.updates).toBeGreaterThan(1)
  })

  it('never closes the connection of another request under way', async () => {
    const under = new Set<number>()
    const hold: (() => void)[] = []
    let sessions = 0
    const once = onceFetch(
      (index) => {
        sessions++
        return {
          setProxy: async () => {},
          closeAllConnections: async () => expect(under.has(index)).toBe(false),
          fetch: async () => {
            under.add(index)
            await new Promise<void>((resolve) => hold.push(resolve))
            under.delete(index)
            return new Response('{}')
          },
        }
      },
      () => ({ mode: 'direct' }),
    )
    const both = [once('https://a.example/', {}), once('https://b.example/', {})]
    await expect.poll(() => hold.length).toBe(2)
    hold.splice(0).forEach((done) => done())
    await Promise.all(both)
    const third = once('https://c.example/', {})
    await expect.poll(() => hold.length).toBe(1)
    hold.splice(0).forEach((done) => done())
    await third
    expect(sessions).toBe(2)
  })

  it('uses the proxy as it is set when the request is sent', async () => {
    const used: unknown[] = []
    let mode: 'direct' | 'system' = 'direct'
    const once = onceFetch(
      () => ({
        ...chromium(async () => new Response('{}')),
        setProxy: async (config) => {
          used.push(config.mode)
        },
      }),
      () => ({ mode }),
    )
    await once('https://a.example/', {})
    mode = 'system'
    await once('https://a.example/', {})
    expect(used).toEqual(['direct', 'system'])
  })
})
