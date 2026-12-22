import { describe, expect, it, vi } from 'vitest'
import {
  DIRECT_PAIRING_VERSION,
  isShortPairingCode,
  normalizeShortPairingCode,
  pairingLink,
} from './pairing'
import {
  createShortPairingCode,
  redeemShortPairingCode,
  revokeShortPairingCode,
  ShortCodeRequest,
  type ShortCodeState,
} from './short-pairing'

const SAMPLE_LINK = pairingLink({
  version: DIRECT_PAIRING_VERSION,
  hostKey: new Uint8Array(32).fill(7),
  secret: new Uint8Array(32).fill(11),
  addresses: [{ host: '192.168.1.20', port: 4567 }],
})

describe('short pairing code normalization', () => {
  it('accepts uppercase, lowercase, spaced, and hyphenated 8-char codes', () => {
    expect(normalizeShortPairingCode('K7M9-P4X2')).toBe('K7M9-P4X2')
    expect(normalizeShortPairingCode('k7m9p4x2')).toBe('K7M9-P4X2')
    expect(normalizeShortPairingCode('  k7m9  p4x2  ')).toBe('K7M9-P4X2')
    expect(normalizeShortPairingCode('K7M9—P4X2')).toBe('K7M9-P4X2')
    expect(isShortPairingCode('K7M9-P4X2')).toBe(true)
  })

  it('rejects ambiguous characters (0, O, 1, I, L), wrong lengths, and URLs', () => {
    expect(normalizeShortPairingCode('07M9-P4X2')).toBeNull()
    expect(normalizeShortPairingCode('O7M9-P4X2')).toBeNull()
    expect(normalizeShortPairingCode('17M9-P4X2')).toBeNull()
    expect(normalizeShortPairingCode('I7M9-P4X2')).toBeNull()
    expect(normalizeShortPairingCode('L7M9-P4X2')).toBeNull()
    expect(normalizeShortPairingCode('K7M9-P4X')).toBeNull()
    expect(normalizeShortPairingCode('K7M9-P4X22')).toBeNull()
    expect(normalizeShortPairingCode(SAMPLE_LINK)).toBeNull()
    expect(isShortPairingCode('not-a-code')).toBe(false)
  })
})

describe('short pairing code HTTP client', () => {
  it('creates a short code with optional bearer token and normalizes the response', async () => {
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      expect(input).toBe('https://account.test/api/v1/pairing-codes')
      expect(init?.method).toBe('POST')
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
      expect(JSON.parse(String(init?.body))).toEqual({ link: SAMPLE_LINK, expiresAt: 123_456 })
      return new Response(JSON.stringify({ code: 'k7m9p4x2', expiresAt: 123_456 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    })
    const created = await createShortPairingCode({
      base: 'https://account.test/',
      link: SAMPLE_LINK,
      expiresAt: 123_456,
      token: 'tok-1',
      fetch: fetchMock,
    })
    expect(created).toEqual({ code: 'K7M9-P4X2', expiresAt: 123_456 })
  })

  it('returns null without throwing when create fails or link is invalid', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 503 }))
    expect(
      await createShortPairingCode({
        base: 'https://account.test',
        link: SAMPLE_LINK,
        fetch: fetchMock,
      }),
    ).toBeNull()
    expect(
      await createShortPairingCode({
        base: 'https://account.test',
        link: 'https://example.com/not-kettu',
        fetch: fetchMock,
      }),
    ).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('redeems a short code and maps 404, 429, 400, and network failures cleanly', async () => {
    const okFetch = vi.fn(async (input: string, init?: RequestInit) => {
      expect(input).toBe('https://account.test/api/v1/pairing-codes/redeem')
      expect(JSON.parse(String(init?.body))).toEqual({ code: 'K7M9-P4X2' })
      return new Response(JSON.stringify({ link: SAMPLE_LINK, expiresAt: 999_000 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    expect(
      await redeemShortPairingCode({
        base: 'https://account.test',
        code: 'k7m9 p4x2',
        fetch: okFetch,
      }),
    ).toEqual({ ok: true, link: SAMPLE_LINK, expiresAt: 999_000 })

    expect(
      await redeemShortPairingCode({
        base: 'https://account.test',
        code: 'BAD',
        fetch: okFetch,
      }),
    ).toEqual({ ok: false, reason: 'invalid' })

    expect(
      await redeemShortPairingCode({
        base: 'https://account.test',
        code: 'K7M9-P4X2',
        fetch: async () => new Response(null, { status: 404 }),
      }),
    ).toEqual({ ok: false, reason: 'not_found' })

    expect(
      await redeemShortPairingCode({
        base: 'https://account.test',
        code: 'K7M9-P4X2',
        fetch: async () => new Response(null, { status: 429 }),
      }),
    ).toEqual({ ok: false, reason: 'rate_limited' })

    expect(
      await redeemShortPairingCode({
        base: 'https://account.test',
        code: 'K7M9-P4X2',
        fetch: async () => {
          throw new Error('offline')
        },
      }),
    ).toEqual({ ok: false, reason: 'unreachable' })
  })

  it('revokes a short code best-effort and ignores network failures', async () => {
    const calls: string[] = []
    await revokeShortPairingCode({
      base: 'https://account.test',
      code: 'k7m9p4x2',
      fetch: async (input: string, init?: RequestInit) => {
        calls.push(`${input}:${String(init?.body)}`)
        return new Response(null, { status: 204 })
      },
    })
    expect(calls).toEqual(['https://account.test/api/v1/pairing-codes/revoke:{"code":"K7M9-P4X2"}'])

    await expect(
      revokeShortPairingCode({
        base: 'https://account.test',
        code: 'K7M9-P4X2',
        fetch: async () => {
          throw new Error('offline')
        },
      }),
    ).resolves.toBeUndefined()
  })
})

describe('a short code asked for by the owner', () => {
  const setUp = (answers: (() => Promise<Response>)[]) => {
    const calls: string[] = []
    const states: ShortCodeState[] = []
    const fetch = async (url: string): Promise<Response> => {
      calls.push(url.split('/').pop()!)
      return url.endsWith('/revoke') ? new Response(null, { status: 204 }) : answers.shift()!()
    }
    const base = 'https://account.test'
    const request = new ShortCodeRequest({
      create: () => createShortPairingCode({ base, link: SAMPLE_LINK, fetch }),
      revoke: (code) => revokeShortPairingCode({ base, code, fetch }),
      changed: (state) => states.push(state),
    })
    return { calls, states, request }
  }
  const made = async (): Promise<Response> =>
    new Response(JSON.stringify({ code: 'K7M9-P4X2', expiresAt: 1 }), { status: 201 })

  it('sends nothing before it is asked, also when the link goes', () => {
    const { calls, request } = setUp([])
    request.drop()
    expect(calls).toEqual([])
  })

  it('sends one request however often it is asked, and revokes the code once', async () => {
    const { calls, states, request } = setUp([made])
    await Promise.all([request.ask(), request.ask()])
    await request.ask()
    expect(calls).toEqual(['pairing-codes'])
    request.drop()
    request.drop()
    await request.ask()
    expect(calls).toEqual(['pairing-codes', 'revoke'])
    expect(states.at(-1)).toEqual({ state: 'ready', code: 'K7M9-P4X2', revoked: true })
  })

  it('revokes a code that comes after the link is gone', async () => {
    let answer!: (response: Response) => void
    const { calls, states, request } = setUp([() => new Promise((resolve) => (answer = resolve))])
    const asked = request.ask()
    request.drop()
    answer(await made())
    await asked
    expect(calls).toEqual(['pairing-codes', 'revoke'])
    expect(states.at(-1)).toEqual({ state: 'idle' })
  })

  it('tries again only when asked again after a failure', async () => {
    const { calls, states, request } = setUp([
      async () => new Response(null, { status: 503 }),
      made,
    ])
    await request.ask()
    expect(states.at(-1)).toEqual({ state: 'failed' })
    expect(calls).toHaveLength(1)
    await request.ask()
    expect(states.at(-1)).toMatchObject({ state: 'ready' })
  })
})
