import { describe, expect, it, vi } from 'vitest'
import { OwnRelayCapabilities, resolveBotWebhookRoute } from './webhook-route'

describe('resolveBotWebhookRoute', () => {
  it('routes to official connectors when signed in with cloud enabled and no own relay', () => {
    const res = resolveBotWebhookRoute({
      officialUrl: 'https://connectors.kettu.sh',
      cloudEnabled: true,
      signedIn: true,
      officialRelayEnabled: true,
      officialAccessToken: 'kettu-oauth-token',
      ownRelayEnabled: false,
      ownRelay: null,
      ownRelayKey: null,
      ownRelayFeatures: null,
    })
    expect(res.info).toEqual({
      mode: 'official',
      baseUrl: 'https://connectors.kettu.sh/hooks/',
      unavailable: null,
    })
    expect(res.route).toEqual({
      kind: 'official',
      url: 'https://connectors.kettu.sh',
      token: 'kettu-oauth-token',
      pin: null,
    })
  })

  it('routes to self-hosted relay in Local Mode (signed out) using only the own relay key', () => {
    const res = resolveBotWebhookRoute({
      officialUrl: 'https://connectors.kettu.sh',
      cloudEnabled: false,
      signedIn: false,
      officialRelayEnabled: false,
      officialAccessToken: 'should-never-leak',
      ownRelayEnabled: true,
      ownRelay: { url: 'https://relay.example.com/', pin: 'abc123pin' },
      ownRelayKey: 'krk_own_relay_secret',
      ownRelayFeatures: ['access-key', 'webhooks', 'sync'],
    })
    expect(res.info).toEqual({
      mode: 'own-relay',
      baseUrl: 'https://relay.example.com/hooks/',
      unavailable: null,
    })
    expect(res.route).toEqual({
      kind: 'own-relay',
      url: 'https://relay.example.com',
      token: 'krk_own_relay_secret',
      pin: 'abc123pin',
    })
  })

  it('reports own_relay_upgrade_required when own relay lacks webhooks feature and official is off', () => {
    const res = resolveBotWebhookRoute({
      cloudEnabled: false,
      signedIn: false,
      officialRelayEnabled: false,
      officialAccessToken: null,
      ownRelayEnabled: true,
      ownRelay: { url: 'https://old-relay.example.com', pin: null },
      ownRelayKey: 'krk_key',
      ownRelayFeatures: ['access-key', 'drain'],
    })
    expect(res.info).toEqual({
      mode: 'none',
      baseUrl: null,
      unavailable: 'own_relay_upgrade_required',
    })
    expect(res.route).toBeNull()
  })

  it('falls back to official connectors when own relay lacks webhooks but official relay is active', () => {
    const res = resolveBotWebhookRoute({
      officialUrl: 'https://connectors.kettu.sh',
      cloudEnabled: true,
      signedIn: true,
      officialRelayEnabled: true,
      officialAccessToken: 'kettu-oauth-token',
      ownRelayEnabled: true,
      ownRelay: { url: 'https://1.2.3.4:8443', pin: 'pin123' },
      ownRelayKey: 'krk_key',
      ownRelayFeatures: ['access-key'],
    })
    expect(res.info.mode).toBe('official')
    expect(res.route?.token).toBe('kettu-oauth-token')
  })

  it('caches and deduplicates OwnRelayCapabilities probes', async () => {
    let clock = 1000
    const fetchInfo = vi.fn(async () => ({
      relay: 'kettu',
      protocol: 1,
      version: '0.2.0',
      features: ['access-key', 'webhooks', 'sync'],
    }))
    const caps = new OwnRelayCapabilities(fetchInfo, () => clock)
    const [a, b] = await Promise.all([
      caps.ensure('https://relay.example.com', null),
      caps.ensure('https://relay.example.com', null),
    ])
    expect(fetchInfo).toHaveBeenCalledTimes(1)
    expect(a).toEqual(['access-key', 'webhooks', 'sync'])
    expect(b).toEqual(['access-key', 'webhooks', 'sync'])
    expect(caps.peek('https://relay.example.com', null)).toEqual(['access-key', 'webhooks', 'sync'])

    clock += 11 * 60_000
    await caps.ensure('https://relay.example.com', null)
    expect(fetchInfo).toHaveBeenCalledTimes(2)
  })

  it('does not cache null on transient non-200 or failed probes so on-demand retries recover', async () => {
    let attempt = 0
    const fetchInfo = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return null
      if (attempt === 2) throw new Error('ECONNREFUSED')
      return {
        relay: 'kettu',
        protocol: 1,
        version: '0.1.6',
        features: ['access-key', 'webhooks', 'sync'],
      }
    })
    const caps = new OwnRelayCapabilities(fetchInfo, () => 1_000)

    expect(await caps.ensure('https://relay.example.com', null)).toBeNull()
    expect(caps.peek('https://relay.example.com', null)).toBeNull()

    expect(await caps.ensure('https://relay.example.com', null)).toBeNull()
    expect(caps.peek('https://relay.example.com', null)).toBeNull()

    expect(await caps.ensure('https://relay.example.com', null)).toEqual([
      'access-key',
      'webhooks',
      'sync',
    ])
    expect(fetchInfo).toHaveBeenCalledTimes(3)
    expect(caps.peek('https://relay.example.com', null)).toEqual(['access-key', 'webhooks', 'sync'])
  })

  it('bounds ensureWithin wait time while still delivering late results and deduplicating probes', async () => {
    let release!: (value: unknown) => void
    const fetchInfo = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    const caps = new OwnRelayCapabilities(fetchInfo, () => 1_000)
    const lateCalls: { features: string[] | null; timedOut: boolean }[] = []

    const [first, second] = await Promise.all([
      caps.ensureWithin('https://relay.example.com', null, 15, (features, timedOut) => {
        lateCalls.push({ features, timedOut })
      }),
      caps.ensureWithin('https://relay.example.com', null, 15),
    ])
    expect(first).toBeNull()
    expect(second).toBeNull()
    expect(fetchInfo).toHaveBeenCalledTimes(1)

    release({
      relay: 'kettu',
      protocol: 1,
      version: '0.1.6',
      features: ['access-key', 'sync'],
    })
    await vi.waitFor(() =>
      expect(lateCalls).toEqual([{ features: ['access-key', 'sync'], timedOut: true }]),
    )
    expect(caps.peek('https://relay.example.com', null)).toEqual(['access-key', 'sync'])
  })
})
