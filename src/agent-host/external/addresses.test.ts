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
