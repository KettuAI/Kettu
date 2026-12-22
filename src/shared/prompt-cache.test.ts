import { describe, expect, it } from 'vitest'
import type { AgentAccount } from './agent-host'
import type { LastRequest } from './model-requests'
import {
  authoritativeExpiry,
  cachePhase,
  endingWindow,
  expiryOf,
  knownExpiry,
  patchTurnCache,
  shownCacheHitShare,
  turnCacheHitOf,
} from './prompt-cache'
import type { AgentId, PromptCache } from './thread'

const MINUTE = 60_000
const FIVE_MINUTES = 5 * MINUTE
const HOUR = 60 * MINUTE
const BASE_TIME = 1_700_000_000_000

const NO_TTL_CACHE: PromptCache = { lastRequestAt: BASE_TIME, ttl: null }
const GATEWAY_ACCOUNT: AgentAccount = {
  kind: 'gateway',
  label: 'Custom Gateway',
  email: null,
}

describe('prompt-cache expiry estimation', () => {
  it('applies a 60-minute estimated expiry ceiling for Antigravity Gemini models', () => {
    const cases: Array<[AgentId, string]> = [
      ['antigravity', 'gemini-4-neon'],
      ['antigravity', 'gemini-4-carbon'],
      ['antigravity', 'gemini-3.1-pro'],
      ['antigravity~agy1', 'gemini-4-neon'],
    ]

    for (const [agentId, model] of cases) {
      const expiry = expiryOf(agentId, NO_TTL_CACHE, model, null)
      expect(expiry).toEqual({
        lastRequestAt: BASE_TIME,
        ttl: HOUR,
        expiresAt: BASE_TIME + HOUR,
        estimate: true,
      })

      const known = knownExpiry(expiry)
      expect(known).toEqual(expiry)
      expect(authoritativeExpiry(expiry)).toBeNull()

      const ending = endingWindow(known!.ttl)
      expect(ending).toBe(FIVE_MINUTES)
      expect(cachePhase(known!.expiresAt, ending, BASE_TIME + 54 * MINUTE)).toBe('warm')
      expect(cachePhase(known!.expiresAt, ending, BASE_TIME + 56 * MINUTE)).toBe('ending')
      expect(cachePhase(known!.expiresAt, ending, BASE_TIME + 60 * MINUTE)).toBe('expired')
    }
  })

  it('keeps the 5-minute estimated expiry for Antigravity Claude models', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
      const expiry = expiryOf('antigravity', NO_TTL_CACHE, model, null)
      expect(expiry).toEqual({
        lastRequestAt: BASE_TIME,
        ttl: FIVE_MINUTES,
        expiresAt: BASE_TIME + FIVE_MINUTES,
        estimate: true,
      })
      expect(knownExpiry(expiry)).toEqual(expiry)
      expect(authoritativeExpiry(expiry)).toBeNull()
    }
  })

  it('leaves non-Claude, non-Gemini Antigravity models with no estimated TTL', () => {
    for (const model of ['gpt-oss-120b-medium', null]) {
      const expiry = expiryOf('antigravity', NO_TTL_CACHE, model, null)
      expect(expiry).toEqual({
        lastRequestAt: BASE_TIME,
        ttl: null,
        expiresAt: null,
        estimate: false,
      })
      expect(knownExpiry(expiry)).toBeNull()
      expect(authoritativeExpiry(expiry)).toBeNull()
    }
  })

  it('applies the 60-minute estimated expiry for Gemini CLI unless using a gateway account', () => {
    const models: Array<string | null> = [
      'gemini-2.5-pro',
      'auto',
      'auto-gemini-3',
      'pro',
      'flash',
      'flash-lite',
      null,
    ]
    const agents: AgentId[] = ['gemini', 'gemini~work']

    for (const agentId of agents) {
      for (const model of models) {
        const expiry = expiryOf(agentId, NO_TTL_CACHE, model, null)
        expect(expiry).toEqual({
          lastRequestAt: BASE_TIME,
          ttl: HOUR,
          expiresAt: BASE_TIME + HOUR,
          estimate: true,
        })
        expect(knownExpiry(expiry)).toEqual(expiry)
        expect(authoritativeExpiry(expiry)).toBeNull()
      }

      const gatewayExpiry = expiryOf(agentId, NO_TTL_CACHE, 'gemini-2.5-pro', GATEWAY_ACCOUNT)
      expect(gatewayExpiry).toEqual({
        lastRequestAt: BASE_TIME,
        ttl: null,
        expiresAt: null,
        estimate: false,
      })
      expect(knownExpiry(gatewayExpiry)).toBeNull()
    }
  })

  it('maps OpenCode and Pi Google Gemini models to 60 minutes while ignoring non-Gemini models', () => {
    const agents: AgentId[] = ['opencode', 'pi']
    const geminiModels = [
      'google/gemini-2.5-pro',
      'google-vertex/gemini-3.1-pro',
      'google-gemini-cli/gemini-2.5-flash',
      'gemini/gemini-3-flash',
    ]
    const nonGeminiGoogleModels = ['google/gemma-3', 'google-vertex/claude-sonnet-4-5']

    for (const agentId of agents) {
      for (const model of geminiModels) {
        const expiry = expiryOf(agentId, NO_TTL_CACHE, model, null)
        expect(expiry).toEqual({
          lastRequestAt: BASE_TIME,
          ttl: HOUR,
          expiresAt: BASE_TIME + HOUR,
          estimate: true,
        })
        expect(knownExpiry(expiry)).toEqual(expiry)
        expect(authoritativeExpiry(expiry)).toBeNull()
      }

      for (const model of nonGeminiGoogleModels) {
        const expiry = expiryOf(agentId, NO_TTL_CACHE, model, null)
        expect(expiry).toEqual({
          lastRequestAt: BASE_TIME,
          ttl: null,
          expiresAt: null,
          estimate: false,
        })
        expect(knownExpiry(expiry)).toBeNull()
      }
    }
  })

  it('prefers an explicit agent-reported TTL and passes it through authoritativeExpiry', () => {
    const explicitTtl = 15 * MINUTE
    const explicitCache: PromptCache = { lastRequestAt: BASE_TIME, ttl: explicitTtl }

    const expiry = expiryOf('antigravity', explicitCache, 'gemini-4-neon', null)
    expect(expiry).toEqual({
      lastRequestAt: BASE_TIME,
      ttl: explicitTtl,
      expiresAt: BASE_TIME + explicitTtl,
      estimate: false,
    })
    expect(knownExpiry(expiry)).toEqual(expiry)
    expect(authoritativeExpiry(expiry)).toEqual(expiry)
  })
})

describe('patchTurnCache across turns (#7194)', () => {
  const request = (at: number, input: number | null, cacheRead: number | null): LastRequest => ({
    at,
    input,
    cacheRead,
    cacheWrite: cacheRead === null ? null : 0,
    output: null,
    ms: null,
  })

  it('clears a previous turn total when the new turn omits cache counts', () => {
    const first = patchTurnCache(null, request(1_000, 1_000, 9_000), 1_000)
    const second = patchTurnCache(first, request(1_100, 1_000, 9_000), 1_000)
    expect(second?.requests).toBe(2)
    expect(turnCacheHitOf(second)?.share).toBe(0.9)

    const nextTurn = patchTurnCache(second, request(5_000, 4_000, null), 5_000)
    expect(nextTurn).toBeNull()
    expect(turnCacheHitOf(nextTurn)).toBeNull()
  })

  it('shows 0% only when the new turn explicitly reports zero cache reads', () => {
    const previous = patchTurnCache(null, request(1_000, 1_000, 9_000), 1_000)
    const next = patchTurnCache(previous, request(5_000, 4_000, 0), 5_000)
    expect(next?.requests).toBe(1)
    expect(turnCacheHitOf(next)).toMatchObject({ cacheRead: 0, uncachedInput: 4_000, share: 0 })
  })

  it('keeps same-turn totals when a later request lacks cache counts, and leaves blank sessions empty', () => {
    const first = patchTurnCache(null, request(5_000, 4_000, 1_000), 5_000)
    expect(patchTurnCache(first, request(5_100, 1_000, null), 5_000)).toBeUndefined()
    expect(patchTurnCache(null, request(5_000, 4_000, null), 5_000)).toBeUndefined()
    expect(turnCacheHitOf(undefined)).toBeNull()
  })
})

describe('shownCacheHitShare', () => {
  const request = (changes: Partial<LastRequest>): LastRequest => ({
    at: 1_000,
    input: 1_000,
    cacheRead: 8_000,
    cacheWrite: 1_000,
    output: 200,
    ms: 900,
    ...changes,
  })

  it('counts cache reads against all input, and zero only when it was reported', () => {
    expect(shownCacheHitShare(request({}), null)).toBe(0.8)
    expect(shownCacheHitShare(request({ cacheWrite: null, input: 2_000 }), null)).toBe(0.8)
    expect(shownCacheHitShare(request({ cacheRead: 0 }), 0.8)).toBe(0)
  })

  it('shows nothing without cache counts', () => {
    expect(shownCacheHitShare(undefined, 0.8)).toBeNull()
    expect(shownCacheHitShare(null, 0.8)).toBeNull()
    expect(shownCacheHitShare(request({ cacheRead: null, cacheWrite: null }), 0.8)).toBeNull()
    expect(shownCacheHitShare(request({ output: null, cacheRead: null }), null)).toBeNull()
  })

  it('keeps the share before a running request until its input is counted', () => {
    const uncounted = { output: null, ms: null, input: 0, cacheRead: 0, cacheWrite: 0 }
    expect(shownCacheHitShare(request(uncounted), 0.8)).toBe(0.8)
    expect(shownCacheHitShare(request({ output: null, cacheRead: null }), 0.8)).toBe(0.8)
    expect(shownCacheHitShare(request({ output: null, cacheRead: 98_000 }), 0.8)).toBe(0.98)
  })
})
