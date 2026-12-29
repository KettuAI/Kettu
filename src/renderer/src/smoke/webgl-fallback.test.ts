// Unit tests for terminal WebGL context-loss & GPU crash DOM fallback circuit breaker (#13187).

import { describe, expect, it, vi } from 'vitest'
import {
  WEBGL_LOSS_WINDOW_MS,
  WEBGL_RETRY_COOLDOWN_MS,
  WebglFallbackPolicy,
} from '@renderer/features/terminal/webgl-policy'

describe('WebglFallbackPolicy (#13187)', () => {
  it('coalesces simultaneous losses from one GPU hiccup and latches DOM fallback on consecutive losses', () => {
    let now = 10_000
    const policy = new WebglFallbackPolicy({ now: () => now })
    const disabledReasons: string[] = []
    policy.onDisabled((reason) => disabledReasons.push(reason))

    expect(policy.isAllowed()).toBe(true)

    // Two open terminals lose context simultaneously during one transient hiccup.
    const gen0 = policy.currentGeneration()
    expect(policy.recordContextLoss(gen0, now)).toBe(false)
    expect(policy.recordContextLoss(gen0, now + 50)).toBe(false)
    expect(policy.isDisabledForSession()).toBe(false)

    // Cooldown prevents immediate WebGL re-creation right after a context loss.
    expect(policy.isAllowed(now + 1_000)).toBe(false)
    now += 50 + WEBGL_RETRY_COOLDOWN_MS
    expect(policy.isAllowed(now)).toBe(true)

    // A second context loss on the newly attached WebGL context latches DOM fallback for the session.
    const gen1 = policy.currentGeneration()
    expect(gen1).toBeGreaterThan(gen0)
    expect(policy.recordContextLoss(gen1, now)).toBe(true)
    expect(policy.isDisabledForSession()).toBe(true)
    expect(policy.isAllowed(now + WEBGL_LOSS_WINDOW_MS * 10)).toBe(false)
    expect(disabledReasons).toEqual(['consecutive-context-loss'])
  })

  it('disables WebGL immediately and notifies active contexts on GPU crash or disabled acceleration', () => {
    const policy = new WebglFallbackPolicy()
    const onDisabled = vi.fn()
    const unsubscribe = policy.onDisabled(onDisabled)

    policy.disableForSession('gpu-process-crashed')
    expect(policy.isDisabledForSession()).toBe(true)
    expect(policy.isAllowed()).toBe(false)
    expect(policy.reason).toBe('gpu-process-crashed')
    expect(onDisabled).toHaveBeenCalledTimes(1)
    expect(onDisabled).toHaveBeenCalledWith('gpu-process-crashed')

    // Subsequent disable calls are idempotent.
    policy.disableForSession('hardware-acceleration-disabled')
    expect(onDisabled).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('forgets an isolated context loss once outside the sliding loss window', () => {
    let now = 1_000
    const policy = new WebglFallbackPolicy({ now: () => now })

    expect(policy.recordContextLoss(policy.currentGeneration(), now)).toBe(false)
    now += WEBGL_LOSS_WINDOW_MS + 1_000
    expect(policy.isAllowed(now)).toBe(true)
    expect(policy.recordContextLoss(policy.currentGeneration(), now)).toBe(false)
    expect(policy.isDisabledForSession()).toBe(false)
  })
})
