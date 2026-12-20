import { describe, expect, it, vi } from 'vitest'
import { EXTERNAL_QUOTA_LIMITS, PLUGIN_QUOTA_EVENTS } from '@shared/external-quotas'
import { PluginQuotaSourceDispatcher, quotaCalls, type InstalledQuotaSource } from './quota-source'

function installedSource(overrides: Partial<InstalledQuotaSource> = {}): InstalledQuotaSource {
  return {
    pluginId: 'p1',
    decl: { id: 'my-gw', title: { en: 'My Gateway' } },
    title: 'My Gateway',
    description: null,
    state: 'ready',
    minRefreshSeconds: 60,
    ...overrides,
  }
}

describe('PluginQuotaSourceDispatcher', () => {
  it('activates quotaSource:<id>, calls quota.read, and returns parsed cards', async () => {
    const activate = vi.fn(async () => {})
    const hookReply = vi.fn(async () => ({
      answers: [
        {
          version: 1,
          nextRefreshSeconds: 120,
          cards: [
            {
              id: 'acct-1',
              title: 'Claude Max',
              brand: 'anthropic',
              observedAt: 1_770_000_000_000,
              limits: [{ window: 'five_hour', label: '5-hour', usedPercent: 33, resetsAt: null }],
            },
          ],
        },
      ],
      errors: [],
    }))

    const dispatcher = new PluginQuotaSourceDispatcher({
      client: { activate, hookReply },
      quotaSourceOf: (id) => (id === 'p1' ? installedSource() : null),
      log: () => {},
      now: () => 1_770_000_000_000,
    })

    const res = await dispatcher.read('p1', 'manual', true)

    expect(activate).toHaveBeenCalledWith('p1', 'quotaSource:my-gw')
    expect(hookReply).toHaveBeenCalledWith(
      'p1',
      PLUGIN_QUOTA_EVENTS.read,
      { reason: 'manual', force: true, now: 1_770_000_000_000 },
      'call',
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.nextRefreshSeconds).toBe(120)
    expect(res.cards).toHaveLength(1)
    expect(res.cards[0]?.key).toBe('ext:plugin:p1:my-gw:acct-1')
    expect(res.cards[0]?.brand).toBe('claude')
  })

  it('rejects invalid payloads and redacts thrown secrets', async () => {
    const invalid = new PluginQuotaSourceDispatcher({
      client: {
        activate: async () => {},
        hookReply: async () => ({ answers: [{ version: 99, cards: [] }], errors: [] }),
      },
      quotaSourceOf: () => installedSource(),
      log: () => {},
    })
    const badRes = await invalid.read('p1', 'manual', false)
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) expect(badRes.code).toBe('invalid_response')

    const throwing = new PluginQuotaSourceDispatcher({
      client: {
        activate: async () => {},
        hookReply: async () => {
          throw new Error('Upstream rejected Bearer sk-secret-abcdef123456')
        },
      },
      quotaSourceOf: () => installedSource(),
      log: () => {},
      redact: (text) => text.replace(/sk-[a-z0-9-]+/gi, '[redacted]'),
    })
    const errRes = await throwing.read('p1', 'manual', false)
    expect(errRes.ok).toBe(false)
    if (errRes.ok) return
    expect(errRes.error).not.toContain('sk-secret-abcdef123456')
  })
})

describe('quota.invalidate plugin API', () => {
  it('refuses plugins without a declared quotaSource and enforces 5s throttle', () => {
    let now = 1_770_000_000_000
    const onInvalidate = vi.fn()
    const calls = quotaCalls({
      hasQuotaSource: (id) => id === 'p-with-source',
      onInvalidate,
      now: () => now,
    })

    expect(() =>
      calls['quota.invalidate']!.run({ pluginId: 'p-no-source', permissions: [] }, []),
    ).toThrow(/quotaSource/)

    const first = calls['quota.invalidate']!.run({ pluginId: 'p-with-source', permissions: [] }, [])
    expect(first).toEqual({ accepted: true })
    expect(onInvalidate).toHaveBeenCalledTimes(1)

    now += 1_000
    const second = calls['quota.invalidate']!.run(
      { pluginId: 'p-with-source', permissions: [] },
      [],
    )
    expect(second).toEqual({ accepted: false })
    expect(onInvalidate).toHaveBeenCalledTimes(1)

    now += EXTERNAL_QUOTA_LIMITS.invalidateThrottleMs
    const third = calls['quota.invalidate']!.run({ pluginId: 'p-with-source', permissions: [] }, [])
    expect(third).toEqual({ accepted: true })
    expect(onInvalidate).toHaveBeenCalledTimes(2)
  })
})
