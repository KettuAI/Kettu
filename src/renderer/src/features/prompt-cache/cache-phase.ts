import { useCallback, useSyncExternalStore } from 'react'
import {
  cachePhase,
  endingWindow,
  nextPhaseIn,
  type CachePhase,
  type KnownExpiry,
} from '@shared/prompt-cache'
import { SECONDS_LEFT } from '@renderer/lib/format'
import { clockTime, secondsTime, subscribeClock, subscribeSeconds } from '@renderer/lib/use-now'

/** The longest delay `setTimeout` takes; a longer one fires at once. */
const MAX_DELAY = 2 ** 31 - 1
const MINUTE = 60_000

// Cached timestamp updated only when a cache subscription starts or ticks, so `useSyncExternalStore`
// snapshots remain stable across render and commit passes even when `Date.now()` advances.
let cachedNow = Date.now()

/**
 * Calls `changed` when the cache's phase may have changed: as each phase starts, and on each tick
 * of the shared clock, since timers stand still while the computer sleeps and do not follow a
 * change of its clock.
 */
export function subscribeCachePhase(
  expiresAt: number,
  ending: number,
  changed: () => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(timer)
    const wait = nextPhaseIn(expiresAt, ending, cachedNow)
    timer = wait === null ? undefined : setTimeout(onTimer, Math.min(wait, MAX_DELAY))
  }
  const tick = (now: number) => {
    cachedNow = now
    changed()
    arm()
  }
  const onTimer = () => tick(Date.now())
  const onClock = () => tick(clockTime())
  cachedNow = Date.now()
  arm()
  const stopClock = subscribeClock(onClock)
  return () => {
    clearTimeout(timer)
    stopClock()
  }
}

/**
 * The cache's phase, or null without an expiry. The snapshot is a primitive, so a check that finds
 * the phase unchanged renders nothing: the component re-renders as the last minutes start and as
 * the cache expires.
 */
export function useCachePhase(expiry: KnownExpiry | null): CachePhase | null {
  const expiresAt = expiry?.expiresAt ?? null
  const ending = expiry ? endingWindow(expiry.ttl) : 0
  const subscribe = useCallback(
    (changed: () => void) =>
      expiresAt === null ? () => {} : subscribeCachePhase(expiresAt, ending, changed),
    [expiresAt, ending],
  )
  const getSnapshot = () => (expiresAt === null ? null : cachePhase(expiresAt, ending, cachedNow))
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Calls `changed` when the time left as a countdown shows it may have changed: as each whole minute
 * passes, then each second in the last five minutes, and on each tick of the shared clock.
 */
export function subscribeCacheTime(expiresAt: number, changed: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopSeconds: (() => void) | undefined
  const arm = () => {
    clearTimeout(timer)
    timer = undefined
    const left = expiresAt - cachedNow
    if (left <= 0) {
      stopSeconds?.()
      stopSeconds = undefined
    } else if (left <= SECONDS_LEFT) {
      stopSeconds ??= subscribeSeconds(onSecond)
    } else {
      // The next whole minute, or the start of the last five, whichever comes first.
      const wait = Math.min((left % MINUTE) + 1, left - SECONDS_LEFT)
      timer = setTimeout(onTimer, Math.min(wait, MAX_DELAY))
    }
  }
  const tick = (now: number) => {
    cachedNow = now
    changed()
    arm()
  }
  const onTimer = () => tick(Date.now())
  const onClock = () => tick(clockTime())
  const onSecond = () => tick(secondsTime())
  cachedNow = Date.now()
  arm()
  const stopClock = subscribeClock(onClock)
  return () => {
    clearTimeout(timer)
    stopSeconds?.()
    stopClock()
  }
}

/** Calls `changed` each second until the cache expires, for a countdown that shows seconds. */
export function subscribeCacheSeconds(expiresAt: number, changed: () => void): () => void {
  let stopSeconds: (() => void) | undefined
  const check = () => {
    cachedNow = secondsTime()
    changed()
    if (expiresAt <= cachedNow) {
      stopSeconds?.()
      stopSeconds = undefined
    }
  }
  cachedNow = Date.now()
  if (expiresAt > cachedNow) stopSeconds = subscribeSeconds(check)
  return () => stopSeconds?.()
}

/** 按需选择缓存剩余时间订阅策略：无过期时间时不订阅，带秒倒计时全程逐秒刷新，否则在最后 5 分钟前按分钟节拍刷新。 */
export function subscribeCacheLeft(
  expiresAt: number | null,
  everySecond: boolean,
  changed: () => void,
): () => void {
  if (expiresAt === null) return () => {}
  return (everySecond ? subscribeCacheSeconds : subscribeCacheTime)(expiresAt, changed)
}

/**
 * What `select` makes of the time left, or null without an expiry; `select` returns a primitive,
 * so the component re-renders only when that changes, such as each minute for "52 min". The time
 * is read each minute until the last five; `everySecond` reads it each second throughout, for a
 * countdown that shows seconds.
 */
export function useCacheLeft<T>(
  expiresAt: number | null,
  select: (left: number) => T,
  everySecond = false,
): T | null {
  const subscribe = useCallback(
    (changed: () => void) => subscribeCacheLeft(expiresAt, everySecond, changed),
    [expiresAt, everySecond],
  )
  const getSnapshot = () => (expiresAt === null ? null : select(Math.max(0, expiresAt - cachedNow)))
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
