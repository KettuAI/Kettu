import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import { encodeRelayBytes, importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import { CLOCK_JUMP_POLL_MS, CLOCK_JUMP_THRESHOLD_MS, watchClockJump } from './clock-jump'
import {
  RELAY_TOKEN_RENEW_MS,
  RelayFeatures,
  RelayToken,
  UNAUTHORIZED_COOLDOWN_MS,
  type Expiring,
} from './relay-token'

const HOUR = 60 * 60_000

describe('the tokens the remote host holds', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function tokens(options: { relayTokens: boolean; exchange?: () => Promise<Expiring | null> }) {
    let accessCount = 0
    let relayCount = 0
    const sent: [string | null, string | null][] = []
    const current = vi.fn(async (): Promise<Expiring> => ({
      token: `access-${++accessCount}`,
      expiresAt: Date.now() + HOUR,
    }))
    const exchange = vi.fn(
      options.exchange ??
        (async (): Promise<Expiring | null> =>
          options.relayTokens
            ? { token: `relay-${++relayCount}`, expiresAt: Date.now() + HOUR }
            : null),
    )
    const token = new RelayToken({
      current,
      exchange,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    return { token, sent, current, exchange }
  }

  it('gives the relays a relay token once the main relay takes them, renewed 10 minutes early', async () => {
    const t = tokens({ relayTokens: true })
    await t.token.ready()
    expect(t.sent).toEqual([['access-1', 'relay-1']])

    await vi.advanceTimersByTimeAsync(HOUR - RELAY_TOKEN_RENEW_MS - 1)
    expect(t.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.sent.at(-1)).toEqual(['access-2', 'relay-2'])
    t.token.stop()
  })

  it('gives the relays the access token where the main relay takes no relay token', async () => {
    const t = tokens({ relayTokens: false })
    await t.token.ready()
    expect(t.sent).toEqual([['access-1', null]])
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(t.sent.at(-1)).toEqual(['access-2', null])
    t.token.stop()
  })

  it('keeps a relay token that still lasts when a new one cannot be had, and tries again soon', async () => {
    let fail = false
    let count = 0
    const t = tokens({
      relayTokens: true,
      exchange: async () => {
        if (fail) throw new Error('offline')
        return { token: `relay-${++count}`, expiresAt: Date.now() + HOUR }
      },
    })
    await t.token.ready()
    fail = true
    await vi.advanceTimersByTimeAsync(HOUR - RELAY_TOKEN_RENEW_MS)
    expect(t.sent.at(-1)).toEqual(['access-2', 'relay-1'])

    // Once it has lapsed the relays get the access token, which the main relay alone takes.
    await vi.advanceTimersByTimeAsync(RELAY_TOKEN_RENEW_MS)
    expect(t.sent.at(-1)).toEqual([expect.stringMatching(/^access-/), null])

    fail = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.sent.at(-1)?.[1]).toBe('relay-2')
    t.token.stop()
  })

  it('keeps a 12h relay token across hourly access refreshes and transient offline blips until actual expiry', async () => {
    const TWELVE_HOURS = 12 * HOUR
    let offlineAccess = false
    let failExchange = false
    let accessCount = 0
    let relayCount = 0
    const sent: [string | null, string | null][] = []
    const exchange = vi.fn(async (): Promise<Expiring> => {
      if (failExchange) throw new Error('offline')
      return { token: `relay-${++relayCount}`, expiresAt: Date.now() + TWELVE_HOURS }
    })
    const token = new RelayToken({
      current: async () => {
        if (offlineAccess) return null
        return { token: `access-${++accessCount}`, expiresAt: Date.now() + HOUR }
      },
      exchange,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', 'relay-1']])
    expect(exchange).toHaveBeenCalledTimes(1)

    // At 1h, access token expires transiently while offline: must NOT wipe the valid 12h relay token.
    offlineAccess = true
    failExchange = true
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent).toHaveLength(1)

    // 60s later access token recovers, exchange still fails: existing 12h relay token is still fresh
    // so exchange is not even needed and regional nodes stay active.
    offlineAccess = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent.at(-1)).toEqual(['access-2', 'relay-1'])
    expect(exchange).toHaveBeenCalledTimes(1)

    // Advance to the 10-minute renewal window (11h50m total) while exchange is offline: keeps relay-1
    // until it actually expires at 12h (not dropping 30s early).
    await vi.advanceTimersByTimeAsync(TWELVE_HOURS - HOUR - 60_000 - RELAY_TOKEN_RENEW_MS)
    expect(sent.at(-1)?.[1]).toBe('relay-1')
    expect(exchange.mock.calls.length).toBeGreaterThanOrEqual(2)

    await vi.advanceTimersByTimeAsync(RELAY_TOKEN_RENEW_MS - 5_000)
    expect(sent.at(-1)?.[1]).toBe('relay-1')

    // At exact expiry (12h), falls back to access token until exchange recovers.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent.at(-1)?.[1]).toBeNull()

    failExchange = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent.at(-1)?.[1]).toBe('relay-2')
    token.stop()
  })

  it('hands on neither once signed out', async () => {
    let signedIn = true
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: 'access', expiresAt: Date.now() + HOUR }),
      exchange: async () => ({ token: 'relay', expiresAt: Date.now() + HOUR }),
      signedIn: () => signedIn,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    signedIn = false
    token.update()
    expect(sent).toEqual([
      ['access', 'relay'],
      [null, null],
    ])
    token.stop()
  })

  it('hands on the tokens of a new sign-in, not those a read of the last one brings', async () => {
    let signedIn = true
    let answerFirst!: (value: Expiring) => void
    const first = new Promise<Expiring>((resolve) => {
      answerFirst = resolve
    })
    const current = vi
      .fn<() => Promise<Expiring>>()
      .mockReturnValueOnce(first)
      .mockImplementation(async () => ({ token: 'access-b', expiresAt: Date.now() + HOUR }))
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current,
      signedIn: () => signedIn,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    token.update()
    signedIn = false
    token.update()
    signedIn = true
    await token.ready()
    answerFirst({ token: 'access-a', expiresAt: Date.now() + HOUR })
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([
      [null, null],
      ['access-b', null],
    ])
    token.stop()
  })

  it("reads the main relay's features at most every 10 minutes, keeping the last answer", async () => {
    let answer: string[] | Error = ['hosts', 'relay-tokens']
    const read = vi.fn(async () => {
      if (answer instanceof Error) throw answer
      return answer
    })
    const features = new RelayFeatures(read)
    expect(await features.has('relay-tokens')).toBe(true)
    answer = new Error('offline')
    expect(await features.has('relay-tokens')).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(await features.has('relay-tokens')).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('refreshes immediately when a relay refuses the active relay token and ignores stale refusals', async () => {
    const t = tokens({ relayTokens: true })
    await t.token.ready()
    expect(t.sent).toEqual([['access-1', 'relay-1']])

    // Multiple regions reporting 4401 for the same stale token coalesce into a single refresh.
    t.token.unauthorized('relay-1')
    t.token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent).toEqual([
      ['access-1', 'relay-1'],
      ['access-2', 'relay-2'],
    ])
    expect(t.exchange).toHaveBeenCalledTimes(2)

    // A late 4401 for the superseded token does not trigger another refresh.
    t.token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.exchange).toHaveBeenCalledTimes(2)
    t.token.stop()
  })

  it('passes the refused access token to current() when relays take access tokens directly', async () => {
    const refusedArgs: Array<string | null | undefined> = []
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async (refused) => {
        refusedArgs.push(refused)
        return { token: `access-${++count}`, expiresAt: Date.now() + HOUR }
      },
      exchange: async () => null,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', null]])

    token.unauthorized('access-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(refusedArgs).toEqual([undefined, 'access-1'])
    expect(sent).toEqual([
      ['access-1', null],
      ['access-2', null],
    ])
    token.stop()
  })

  it('rate-limits repeated 4401 refusals to avoid spin-looping the account service', async () => {
    const t = tokens({ relayTokens: true })
    await t.token.ready()

    // First refusal refreshes immediately.
    t.token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent.at(-1)).toEqual(['access-2', 'relay-2'])

    // Immediate refusal of the freshly minted token waits out the cooldown.
    t.token.unauthorized('relay-2')
    t.token.unauthorized('relay-2')
    await vi.advanceTimersByTimeAsync(UNAUTHORIZED_COOLDOWN_MS - 1)
    expect(t.sent).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(t.sent).toHaveLength(3)
    expect(t.sent.at(-1)).toEqual(['access-3', 'relay-3'])
    t.token.stop()
  })

  it('still recovers on 4401 after a transient offline read failure', async () => {
    let offline = false
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => {
        if (offline) return null
        return { token: `access-${++count}`, expiresAt: Date.now() + HOUR }
      },
      exchange: async () => ({ token: `relay-${count}`, expiresAt: Date.now() + HOUR }),
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', 'relay-1']])

    // Scheduled renewal fails while offline; remote-host still holds relay-1.
    offline = true
    await vi.advanceTimersByTimeAsync(HOUR - RELAY_TOKEN_RENEW_MS)
    expect(sent).toHaveLength(1)

    // Network returns before the next 60s retry and a relay rejects stale relay-1.
    offline = false
    await vi.advanceTimersByTimeAsync(5_000)
    token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([
      ['access-1', 'relay-1'],
      ['access-2', 'relay-2'],
    ])
    token.stop()
  })

  it('does not keep a refused relay token when exchange fails transiently', async () => {
    let failExchange = false
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${++count}`, expiresAt: Date.now() + HOUR }),
      exchange: async () => {
        if (failExchange) throw new Error('offline')
        return { token: `relay-${count}`, expiresAt: Date.now() + HOUR }
      },
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(sent).toEqual([['access-1', 'relay-1']])

    failExchange = true
    token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.at(-1)).toEqual(['access-2', null])
    token.stop()
  })

  it('refreshes immediately on resume() when the wall clock jumped past renewal without timers advancing', async () => {
    let wallNow = 1_000_000
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${++count}`, expiresAt: wallNow + HOUR }),
      exchange: async () => ({ token: `relay-${count}`, expiresAt: wallNow + HOUR }),
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
      now: () => wallNow,
    })
    await token.ready()
    expect(sent).toEqual([['access-1', 'relay-1']])

    // Simulate a 2-hour VM suspend: wall clock jumps +2h while monotonic timers do not advance.
    wallNow += 2 * HOUR
    token.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([
      ['access-1', 'relay-1'],
      ['access-2', 'relay-2'],
    ])
    token.stop()
  })

  it('re-arms the renewal timer for remaining wall-clock time after a shorter suspend', async () => {
    let wallNow = 1_000_000
    let count = 0
    const sent: [string | null, string | null][] = []
    const token = new RelayToken({
      current: async () => ({ token: `access-${++count}`, expiresAt: wallNow + HOUR }),
      exchange: async () => ({ token: `relay-${count}`, expiresAt: wallNow + HOUR }),
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
      now: () => wallNow,
    })
    await token.ready()
    expect(sent).toHaveLength(1)

    // Simulate a 20-minute suspend inside the 50-minute renewal window: wall clock advances 20m,
    // monotonic timer does not. resume() should re-arm for the remaining 30 minutes.
    wallNow += 20 * 60_000
    token.resume()
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1)
    expect(sent).toHaveLength(1)

    wallNow += 30 * 60_000
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(2)
    expect(sent.at(-1)).toEqual(['access-2', 'relay-2'])
    token.stop()
  })

  it('honors 429 retryAfter and skips exchange during the rate-limit window even on unauthorized()', async () => {
    let rateLimited = true
    let calls = 0
    const sent: [string | null, string | null][] = []
    const exchange = vi.fn(async (): Promise<Expiring> => {
      calls++
      if (rateLimited) {
        const err = Object.assign(new Error('Too many requests'), {
          status: 429,
          code: 'rate_limited',
          retryAfter: 300,
        })
        throw err
      }
      return { token: `relay-${calls}`, expiresAt: Date.now() + HOUR }
    })
    const token = new RelayToken({
      current: async () => ({ token: 'access-1', expiresAt: Date.now() + HOUR }),
      exchange,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => sent.push([access, relay]),
    })
    await token.ready()
    expect(exchange).toHaveBeenCalledTimes(1)
    expect(sent.at(-1)).toEqual(['access-1', null])

    // Calling unauthorized() or advancing less than 300s must NOT hit /api/v1/relay/token again.
    token.unauthorized('access-1')
    await vi.advanceTimersByTimeAsync(299_000)
    expect(exchange).toHaveBeenCalledTimes(1)

    rateLimited = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(exchange).toHaveBeenCalledTimes(2)
    expect(sent.at(-1)).toEqual(['access-1', 'relay-2'])
    token.stop()
  })

  it('applies escalating cooldowns on consecutive 4401 refusals', async () => {
    const t = tokens({ relayTokens: true })
    await t.token.ready()

    // 1st refusal: immediate.
    t.token.unauthorized('relay-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.exchange).toHaveBeenCalledTimes(2)

    // 2nd refusal: waits 60s (1x).
    t.token.unauthorized('relay-2')
    await vi.advanceTimersByTimeAsync(UNAUTHORIZED_COOLDOWN_MS - 1)
    expect(t.exchange).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.exchange).toHaveBeenCalledTimes(3)

    // 3rd consecutive refusal: escalates to 120s (2x).
    t.token.unauthorized('relay-3')
    await vi.advanceTimersByTimeAsync(UNAUTHORIZED_COOLDOWN_MS)
    expect(t.exchange).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(UNAUTHORIZED_COOLDOWN_MS)
    expect(t.exchange).toHaveBeenCalledTimes(4)
    t.token.stop()
  })
})

describe('watchClockJump', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('detects forward wall-clock jumps beyond the threshold and ignores steady ticks and backward steps', () => {
    let wallNow = 1_000_000
    const jumps: number[] = []
    const watcher = watchClockJump((drift) => jumps.push(drift), { now: () => wallNow })

    // Normal steady tick: wall clock advances by pollMs.
    wallNow += CLOCK_JUMP_POLL_MS
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toEqual([])

    // Backward NTP step: ignored and baseline updated.
    wallNow -= 120_000
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toEqual([])

    // 40s VM pause between ticks: forward drift >= 30s fires onJump.
    wallNow += CLOCK_JUMP_POLL_MS + CLOCK_JUMP_THRESHOLD_MS + 10_000
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toEqual([CLOCK_JUMP_THRESHOLD_MS + 10_000])

    // Resetting after an OS resume event suppresses duplicate firing on the next tick.
    wallNow += 2 * HOUR
    watcher.reset()
    wallNow += CLOCK_JUMP_POLL_MS
    vi.advanceTimersByTime(CLOCK_JUMP_POLL_MS)
    expect(jumps).toHaveLength(1)

    watcher.stop()
  })
})

describe('multi-relay recovery after stale sign-in refusal', () => {
  it('coalesces 4401 refusals across multiple relays into one refresh and reconnects all relays', async () => {
    const MAIN = 'https://relay.kettu.sh'
    const NODE_A = 'https://a.relay.kettu.sh'
    const NODE_B = 'https://b.relay.kettu.sh'
    const relays = new FakeRelays()
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)

    let mintCount = 0
    const mint = (): string => {
      const tok = `relay-${++mintCount}`
      relays.accounts.set(tok, 'acct-1')
      return tok
    }

    let host: RelayHost | null = null
    const exchange = vi.fn(async () => ({ token: mint(), expiresAt: Date.now() + HOUR }))
    const relayToken = new RelayToken({
      current: async () => ({ token: `access-${mintCount + 1}`, expiresAt: Date.now() + HOUR }),
      exchange,
      signedIn: () => true,
      needed: () => true,
      send: (access, relay) => host?.setToken(access ? (relay ?? access) : null),
    })

    host = new RelayHost({
      main: MAIN,
      id,
      key,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      unauthorized: (_region, token) => relayToken.unauthorized(token),
      log: () => {},
      timings: { refusedMs: 60_000, retryMs: 10 },
    })
    host.setPlan([
      { id: 'main', url: MAIN },
      { id: 'node-a', url: NODE_A },
      { id: 'node-b', url: NODE_B },
    ])

    try {
      host.start()
      await relayToken.ready()
      await expect
        .poll(() => host!.status.map((r) => r.connection.state))
        .toEqual(['connected', 'connected', 'connected'])
      expect(exchange).toHaveBeenCalledTimes(1)

      // Simulate VM suspend past token expiry: relay-1 is expired on every relay and the old
      // connections drop with 1006, causing all three relays to reconnect and hit 4401.
      relays.accounts.delete('relay-1')
      for (const url of [MAIN, NODE_A, NODE_B]) {
        const entry = relays.relay(url).hosts.get(id)
        entry?.socket.closed(1006)
      }

      // All three relays recover with freshly minted relay-2 via a single coalesced exchange.
      await expect
        .poll(() => host!.status.map((r) => r.connection.state), { timeout: 5_000 })
        .toEqual(['connected', 'connected', 'connected'])
      expect(exchange).toHaveBeenCalledTimes(2)
      expect(host.token).toBe('relay-2')
    } finally {
      host.stop()
      relayToken.stop()
    }
  })

  it('extracts relayGroups from kr1 g claim when relayGroups field is omitted or empty', async () => {
    const payload = encodeRelayBytes(
      new TextEncoder().encode(
        JSON.stringify({ k: 'k1', a: 'acct-1', g: ['official', 'community'] }),
      ),
    )
    const kr1 = `kr1.${payload}.sig`
    const relayToken = new RelayToken({
      current: async () => ({ token: 'access-1', expiresAt: Date.now() + HOUR }),
      exchange: async () => ({ token: kr1, expiresAt: Date.now() + HOUR, relayGroups: [] }),
      signedIn: () => true,
      needed: () => true,
      send: () => {},
    })

    expect(relayToken.relayGroups()).toBeNull()
    await relayToken.ready()
    expect(relayToken.relayGroups()).toEqual(['official', 'community'])
    relayToken.stop()
  })
})
