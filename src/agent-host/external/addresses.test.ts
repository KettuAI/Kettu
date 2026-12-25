// Where the sign-ins of external accounts may go.

import { describe, expect, it } from 'vitest'
import { CueApi } from './cue/api'
import { CueClient } from './cue/client'
import { liveAddress } from './dots/live'
import { routingOf } from './dots/sign-in'
import { ExternalError } from './types'

const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 })

describe('the key of cue', () => {
  it('goes to its API alone and follows no redirect', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fetch = (url: unknown, init: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init })
      return Promise.resolve(ok({ ok: true }))
    }
    const api = new CueApi({
      key: () => Promise.resolve('key-1'),
      fetch: fetch as typeof globalThis.fetch,
    })
    await api.get('task.list', { q: '@other.example/' })
    expect(new URL(calls[0]!.url).origin).toBe('https://api.manus.ai')
    expect(calls[0]!.init.redirect).toBe('error')
    expect(calls[0]!.init.headers).toMatchObject({ 'x-manus-api-key': 'key-1' })
  })

  it('stays out of requests for files, which must be secure', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetch = ((url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init ? { init } : {}) })
      return Promise.resolve(new Response('x'))
    }) as typeof globalThis.fetch
    const client = new CueClient(new CueApi({ key: () => Promise.resolve('key-1'), fetch }), fetch)
    await client.file('https://files.example/a.png')
    expect(calls).toHaveLength(1)
    expect(JSON.stringify(calls)).not.toContain('key-1')
    await expect(client.file('http://files.example/a.png')).rejects.toThrow(ExternalError)
    await expect(client.file('file:///etc/passwd')).rejects.toThrow(ExternalError)
    expect(calls).toHaveLength(1)
  })

  it('refuses non-public hosts and credentialed URLs for file downloads', async () => {
    const calls: string[] = []
    const fetch = ((url: unknown) => {
      calls.push(String(url))
      return Promise.resolve(new Response('x'))
    }) as typeof globalThis.fetch
    const client = new CueClient(new CueApi({ key: () => Promise.resolve('key-1'), fetch }), fetch)
    for (const url of [
      'https://127.0.0.1/a.png',
      'https://10.0.0.1/a.png',
      'https://169.254.169.254/a.png',
      'https://[::1]/a.png',
      'https://localhost/a.png',
      'https://files.local/a.png',
      'https://user:pass@files.example/a.png',
    ]) {
      await expect(client.file(url), url).rejects.toThrow(ExternalError)
    }
    expect(calls).toEqual([])
  })

  it('validates each redirect target for file downloads', async () => {
    const calls: { url: string; redirect?: RequestInit['redirect'] }[] = []
    const fetch = ((url: unknown, init?: RequestInit) => {
      const href = String(url)
      calls.push({ url: href, redirect: init?.redirect })
      if (href === 'https://files.example/hop-ok') {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.files.example/final.png' },
          }),
        )
      }
      if (href === 'https://files.example/hop-private') {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'https://127.0.0.1/internal.png' },
          }),
        )
      }
      if (href === 'https://files.example/hop-http') {
        return Promise.resolve(
          new Response(null, {
            status: 301,
            headers: { location: 'http://cdn.files.example/plain.png' },
          }),
        )
      }
      return Promise.resolve(new Response('ok-bytes'))
    }) as typeof globalThis.fetch
    const client = new CueClient(new CueApi({ key: () => Promise.resolve('key-1'), fetch }), fetch)

    expect((await client.file('https://files.example/hop-ok')).toString()).toBe('ok-bytes')
    expect(calls.every((call) => call.redirect === 'manual')).toBe(true)

    calls.length = 0
    await expect(client.file('https://files.example/hop-private')).rejects.toThrow(ExternalError)
    expect(calls.map((c) => c.url)).toEqual(['https://files.example/hop-private'])

    calls.length = 0
    await expect(client.file('https://files.example/hop-http')).rejects.toThrow(ExternalError)
    expect(calls.map((c) => c.url)).toEqual(['https://files.example/hop-http'])

    const looping = new CueClient(new CueApi({ key: () => Promise.resolve('key-1'), fetch }), (() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: 'https://files.example/loop' } }),
      )) as typeof globalThis.fetch)
    await expect(looping.file('https://files.example/loop')).rejects.toThrow(ExternalError)
  })

  it('aborts streamed file downloads as soon as received bytes exceed the 20 MB limit', async () => {
    const chunkSize = 5 * 1024 * 1024
    let pulled = 0
    let cancelled = false
    let aborted = false
    const fetch = ((_url: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true
      })
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 10) {
            controller.close()
            return
          }
          pulled++
          controller.enqueue(new Uint8Array(chunkSize))
        },
        cancel() {
          cancelled = true
        },
      })
      // Deliberately provide a smaller content-length to ensure streaming counts actual bytes.
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'content-length': '1024' },
        }),
      )
    }) as typeof globalThis.fetch
    const client = new CueClient(new CueApi({ key: () => Promise.resolve('key-1'), fetch }), fetch)

    await expect(client.file('https://files.example/large.bin')).rejects.toThrow(ExternalError)
    // 5 chunks = 25 MB (> 20 MB), stopping before pulling further chunks.
    expect(pulled).toBeLessThanOrEqual(6)
    expect(cancelled || aborted).toBe(true)
  })

  it('is not asked for without one', async () => {
    const fetch = (() => Promise.reject(new Error('asked'))) as typeof globalThis.fetch
    const api = new CueApi({ key: () => Promise.resolve(null), fetch })
    await expect(api.get('task.list')).rejects.toMatchObject({ kind: 'signed_out' })
  })
})

describe('the token of ChatGPT', () => {
  const answer = (backendOrigin: string) => ({
    account: { workspaceRouting: { chatgptAccountId: 'acc', backendOrigin } },
  })

  it('goes only to ChatGPT', () => {
    const allowed = 'https://chatgpt.com'
    expect(routingOf(answer('https://chatgpt.com'), allowed)).toEqual({
      accountId: 'acc',
      origin: allowed,
    })
    for (const other of [
      'http://chatgpt.com',
      'https://chatgpt.com.other.example',
      'https://chatgpt.com:8443',
      'https://user@chatgpt.com',
      'https://chatgpt.com/other',
      'https://other.example',
    ]) {
      expect(() => routingOf(answer(other), allowed)).toThrow('not at chatgpt.com')
    }
    expect(() => routingOf({}, allowed)).toThrow('not signed in')
  })

  it('has its ticket used only at its socket', () => {
    expect(liveAddress('wss://ws.chatgpt.com/a?ticket=1')).toBe('wss://ws.chatgpt.com/a?ticket=1')
    for (const other of [
      'ws://ws.chatgpt.com/a',
      'wss://ws.chatgpt.com.other.example/a',
      'wss://ws.chatgpt.com:99/a',
      'wss://user:key@ws.chatgpt.com/a',
      '',
      null,
    ]) {
      expect(() => liveAddress(other)).toThrow('Not an address of ChatGPT')
    }
  })
})
