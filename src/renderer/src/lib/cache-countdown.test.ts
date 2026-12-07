import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  subscribeCacheLeft,
  subscribeCacheSeconds,
  subscribeCacheTime,
} from '@renderer/features/prompt-cache/cache-phase'
import { SECONDS_LEFT, cacheCountdown } from './format'

const BASE_NOW = 1_765_000_000_000
const SECOND = 1_000
const MINUTE = 60 * SECOND

describe('提示词缓存倒计时刷新节拍', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(BASE_NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('剩余时间超过 5 分钟时，everySecond=true 逐秒刷新且 cacheCountdown 平滑递减不跳秒', () => {
    // 剩余 42 分 18 秒，远大于 5 分钟阈值。
    const expiresAt = BASE_NOW + 42 * MINUTE + 18 * SECOND
    const readings: string[] = []
    const unsub = subscribeCacheLeft(expiresAt, true, () => {
      readings.push(cacheCountdown(Math.max(0, expiresAt - Date.now())))
    })

    try {
      expect(cacheCountdown(expiresAt - Date.now())).toBe('42m 18s')
      vi.advanceTimersByTime(5 * SECOND)
      expect(readings).toEqual(['42m 17s', '42m 16s', '42m 15s', '42m 14s', '42m 13s'])
    } finally {
      unsub()
    }
  })

  it('跨越 5 分钟边界及剩余 <= 5 分钟时，everySecond=true 保持逐秒刷新并在到期后自动退订', () => {
    // 从 5 分 02 秒起步，跨越 5 分钟临界点，并一路走到到期后验证退订。
    const expiresAt = BASE_NOW + SECONDS_LEFT + 2 * SECOND
    const readings: string[] = []
    const unsub = subscribeCacheSeconds(expiresAt, () => {
      readings.push(cacheCountdown(Math.max(0, expiresAt - Date.now())))
    })

    try {
      vi.advanceTimersByTime(4 * SECOND)
      expect(readings).toEqual(['5m 01s', '5m 00s', '4m 59s', '4m 58s'])

      // 推进到刚好到期，再额外等待 10 秒，确认到期后不会继续触发多余回调。
      const beforeExpireCount = readings.length
      vi.advanceTimersByTime(4 * MINUTE + 58 * SECOND)
      expect(readings.at(-1)).toBe('0m 00s')
      expect(readings.length).toBe(beforeExpireCount + 4 * 60 + 58)

      const countAtExpiry = readings.length
      vi.advanceTimersByTime(10 * SECOND)
      expect(readings.length).toBe(countAtExpiry)
    } finally {
      unsub()
    }
  })

  it('过期时间为 null 或已过期时不订阅定时器，主动退订后立即停止回调', () => {
    const onNull = vi.fn()
    const unsubNull = subscribeCacheLeft(null, true, onNull)
    const onExpired = vi.fn()
    const unsubExpired = subscribeCacheSeconds(BASE_NOW, onExpired)

    const expiresAt = BASE_NOW + 10 * MINUTE
    const onActive = vi.fn()
    const unsubActive = subscribeCacheLeft(expiresAt, true, onActive)

    try {
      vi.advanceTimersByTime(3 * SECOND)
      expect(onNull).not.toHaveBeenCalled()
      expect(onExpired).not.toHaveBeenCalled()
      expect(onActive).toHaveBeenCalledTimes(3)

      unsubActive()
      vi.advanceTimersByTime(5 * SECOND)
      expect(onActive).toHaveBeenCalledTimes(3)
    } finally {
      unsubNull()
      unsubExpired()
      unsubActive()
    }
  })

  it('everySecond=false 在超过 5 分钟时按分钟节拍刷新，进入最后 5 分钟后自动切换为每秒刷新', () => {
    // 剩余 10 分 20 秒：超过 5 分钟期间前 5 秒不会逐秒触发。
    const farExpiry = BASE_NOW + 10 * MINUTE + 20 * SECOND
    const onFar = vi.fn()
    const unsubFar = subscribeCacheLeft(farExpiry, false, onFar)
    try {
      vi.advanceTimersByTime(5 * SECOND)
      expect(onFar).not.toHaveBeenCalled()

      // 到达整分钟切换点（20s + 1ms）时触发一次刷新。
      vi.advanceTimersByTime(15 * SECOND + 1)
      expect(onFar).toHaveBeenCalledTimes(1)
    } finally {
      unsubFar()
    }

    // 剩余 5 分 02 秒：前 1 秒未进入最后 5 分钟不触发；第 2 秒进入 5 分钟临界点后开始每秒触发。
    const nearNow = Date.now()
    const boundaryExpiry = nearNow + SECONDS_LEFT + 2 * SECOND
    const onBoundary = vi.fn()
    const unsubBoundary = subscribeCacheTime(boundaryExpiry, onBoundary)
    try {
      vi.advanceTimersByTime(SECOND)
      expect(onBoundary).not.toHaveBeenCalled()

      // 第 2 秒跨入 5 分钟边界触发首次检查并切入秒钟订阅，随后每秒触发一次。
      vi.advanceTimersByTime(SECOND)
      expect(onBoundary).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(3 * SECOND)
      expect(onBoundary).toHaveBeenCalledTimes(4)
    } finally {
      unsubBoundary()
    }
  })
})
