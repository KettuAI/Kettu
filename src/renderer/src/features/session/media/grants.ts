import { createContext } from 'react'
import { sameMediaGrant, type MediaGrant, type MediaOpenResult } from '@shared/media'
import { host } from '@renderer/lib/host'
import { sameFile } from './named'

/**
 * The session of the agent reply being rendered, whose naming of a file lets its image through.
 * Replies, thoughts and a tool call's media provide it, so images in tool output and previews
 * stay as text.
 */
export const SessionIdContext = createContext<string | null>(null)

/** The entry being rendered, by which the viewer knows its media. */
export const EntryIdContext = createContext<string | null>(null)

export interface OpenMediaOptions {
  /** Force a new grant and adopt its URL even if metadata matches (e.g. after a 404 or Retry). */
  fresh?: boolean
  /** Re-check disk state even without a prior invalidation, keeping the current grant if unchanged. */
  revalidate?: boolean
}

export interface MediaUpdateMeta {
  /** True when the grant came from a forced renewal rather than a routine revalidation. */
  forced: boolean
}

export type MediaListener = (result: MediaOpenResult, meta: MediaUpdateMeta) => void

export type MediaCacheInvalidation =
  | { kind: 'all'; cleared?: boolean }
  | { kind: 'session'; sessionId: string; forgotten?: boolean }
  | { kind: 'project'; projectPath: string }

const MAX_GRANTS = 500
/** Coalesces rapid bursts of tool completions or file watcher events before background revalidation. */
const REVALIDATE_DEBOUNCE_MS = 120

interface GrantEntry {
  projectPath: string
  path: string
  sessionId: string
  /** Last settled grant, kept across invalidations to compare versions and avoid flicker. */
  grant: MediaGrant | null
  /** Last settled result for an actively subscribed path, to detect missing <-> granted transitions. */
  lastResult: MediaOpenResult | null
  /** Invalidation version at which the last settled result was fetched. */
  version: number
  /** Monotonic sequence number of the latest outgoing request for this key. */
  latestRequestId: number
  /** Active in-flight `media.open` request, if any. */
  inFlight: { version: number; promise: Promise<MediaOpenResult> } | null
}

interface SubscribedTarget {
  projectPath: string
  path: string
  sessionId: string
}

const entries = new Map<string, GrantEntry>()
/** 按规范化键映射活跃订阅者及其原始路径写法，退订时可切换到剩余活跃订阅者的路径用于后台重校验。 */
const subscribers = new Map<string, Map<MediaListener, SubscribedTarget>>()
const subscribedTargets = new Map<string, SubscribedTarget>()
const projectListeners = new Map<string, Set<() => void>>()
const invalidationListeners = new Set<(event: MediaCacheInvalidation) => void>()

function notifyInvalidation(event: MediaCacheInvalidation): void {
  for (const listener of [...invalidationListeners]) listener(event)
}

/** Subscribes to cache invalidation and session-forget resets. */
export function onMediaCacheInvalidate(
  listener: (event: MediaCacheInvalidation) => void,
): () => void {
  invalidationListeners.add(listener)
  return () => {
    invalidationListeners.delete(listener)
  }
}

let versionCounter = 0
let globalVersion = 0
const projectVersions = new Map<string, number>()
const sessionVersions = new Map<string, number>()
let nextRequestId = 0

const pendingRevalidateKeys = new Set<string>()
const pendingProjectNotifications = new Set<string>()
let revalidateTimer: ReturnType<typeof setTimeout> | null = null

/** 按会话、项目与规范化路径构造缓存键，合并等价路径的授权缓存与在途请求。 */
function grantKey(sessionId: string, projectPath: string, path: string): string {
  return `${sessionId}\0${projectPath}\0${sameFile(path, projectPath)}`
}

function effectiveVersion(sessionId: string, projectPath: string): number {
  return Math.max(
    globalVersion,
    projectVersions.get(projectPath) ?? 0,
    sessionVersions.get(sessionId) ?? 0,
  )
}

function touchEntry(key: string, entry: GrantEntry): void {
  entries.delete(key)
  entries.set(key, entry)
  for (const old of entries.keys()) {
    if (entries.size <= MAX_GRANTS) break
    if (subscribers.has(old)) continue
    entries.delete(old)
  }
  for (const old of entries.keys()) {
    if (entries.size <= MAX_GRANTS) break
    entries.delete(old)
  }
}

function notifySubscribers(key: string, result: MediaOpenResult, forced: boolean): void {
  const listeners = subscribers.get(key)
  if (!listeners || listeners.size === 0) return
  for (const listener of [...listeners.keys()]) listener(result, { forced })
}

function flushRevalidations(): void {
  revalidateTimer = null
  const keys = [...pendingRevalidateKeys]
  pendingRevalidateKeys.clear()
  const projects = [...pendingProjectNotifications]
  pendingProjectNotifications.clear()

  for (const projectPath of projects) {
    const listeners = projectListeners.get(projectPath)
    if (!listeners) continue
    for (const listener of [...listeners]) listener()
  }

  for (const key of keys) {
    const target = subscribedTargets.get(key)
    if (!target) continue
    const targetVersion = effectiveVersion(target.sessionId, target.projectPath)
    const entry = entries.get(key)
    if (entry && entry.version >= targetVersion) continue
    if (entry?.inFlight && entry.inFlight.version >= targetVersion) continue
    void openMedia(target.projectPath, target.path, target.sessionId).catch(() => {})
  }
}

function scheduleFlush(): void {
  if (pendingRevalidateKeys.size === 0 && pendingProjectNotifications.size === 0) return
  if (revalidateTimer !== null) clearTimeout(revalidateTimer)
  revalidateTimer = setTimeout(flushRevalidations, REVALIDATE_DEBOUNCE_MS)
}

/** Returns the cached result (grant or settled miss) when still current for the latest version. */
export function peekMedia(
  projectPath: string,
  path: string,
  sessionId: string,
): MediaOpenResult | null {
  const entry = entries.get(grantKey(sessionId, projectPath, path))
  if (!entry || entry.version < effectiveVersion(sessionId, projectPath)) return null
  if (entry.grant) return { kind: 'granted', grant: entry.grant }
  return entry.lastResult
}

/**
 * Subscribes a mounted media preview to grant updates for `(sessionId, projectPath, path)`.
 * Returns the unsubscribe callback.
 */
export function subscribeMedia(
  projectPath: string,
  path: string,
  sessionId: string,
  listener: MediaListener,
): () => void {
  const key = grantKey(sessionId, projectPath, path)
  const target: SubscribedTarget = { projectPath, path, sessionId }
  let map = subscribers.get(key)
  if (!map) {
    map = new Map()
    subscribers.set(key, map)
    subscribedTargets.set(key, target)
  }
  map.set(listener, target)
  return () => {
    const current = subscribers.get(key)
    if (!current) return
    current.delete(listener)
    if (current.size > 0) {
      const nextTarget = current.values().next().value
      if (nextTarget) subscribedTargets.set(key, nextTarget)
      return
    }
    subscribers.delete(key)
    subscribedTargets.delete(key)
    pendingRevalidateKeys.delete(key)
    const entry = entries.get(key)
    if (entry && entry.grant === null && entry.lastResult === null && entry.inFlight === null) {
      entries.delete(key)
    }
    if (
      pendingRevalidateKeys.size === 0 &&
      pendingProjectNotifications.size === 0 &&
      revalidateTimer !== null
    ) {
      clearTimeout(revalidateTimer)
      revalidateTimer = null
    }
  }
}

/**
 * Subscribes a Files-pane preview (such as an embedded Markdown image) to project invalidations.
 */
export function subscribeProjectMediaInvalidation(
  projectPath: string,
  listener: () => void,
): () => void {
  let set = projectListeners.get(projectPath)
  if (!set) {
    set = new Set()
    projectListeners.set(projectPath, set)
  }
  set.add(listener)
  return () => {
    const current = projectListeners.get(projectPath)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) {
      projectListeners.delete(projectPath)
      pendingProjectNotifications.delete(projectPath)
      if (
        pendingRevalidateKeys.size === 0 &&
        pendingProjectNotifications.size === 0 &&
        revalidateTimer !== null
      ) {
        clearTimeout(revalidateTimer)
        revalidateTimer = null
      }
    }
  }
}

/** Marks media cached for `sessionId` stale and schedules background revalidation of mounted previews. */
export function invalidateMediaForSession(sessionId: string): void {
  sessionVersions.set(sessionId, ++versionCounter)
  for (const [key, target] of subscribedTargets) {
    if (target.sessionId === sessionId) pendingRevalidateKeys.add(key)
  }
  notifyInvalidation({ kind: 'session', sessionId })
  scheduleFlush()
}

/** Marks media cached under `projectPath` stale and schedules revalidation of mounted previews. */
export function invalidateMediaForProject(projectPath: string): void {
  projectVersions.set(projectPath, ++versionCounter)
  for (const [key, target] of subscribedTargets) {
    if (target.projectPath === projectPath) pendingRevalidateKeys.add(key)
  }
  if (projectListeners.has(projectPath)) pendingProjectNotifications.add(projectPath)
  notifyInvalidation({ kind: 'project', projectPath })
  scheduleFlush()
}

/** Marks all cached media stale (for example on window focus or host reconnect). */
export function invalidateAllMedia(): void {
  globalVersion = ++versionCounter
  for (const key of subscribedTargets.keys()) pendingRevalidateKeys.add(key)
  for (const projectPath of projectListeners.keys()) pendingProjectNotifications.add(projectPath)
  notifyInvalidation({ kind: 'all' })
  scheduleFlush()
}

/** Drops cached media entries and invalidation tracking for a removed session. */
export function forgetSessionMedia(sessionId: string): void {
  sessionVersions.delete(sessionId)
  for (const [key, entry] of entries) {
    if (entry.sessionId === sessionId) entries.delete(key)
  }
  for (const [key, target] of subscribedTargets) {
    if (target.sessionId === sessionId) pendingRevalidateKeys.delete(key)
  }
  notifyInvalidation({ kind: 'session', sessionId, forgotten: true })
}

/**
 * The host's answer for a media file the thread names. A grant is reused until an invalidation
 * occurs or `fresh`/`revalidate` asks to check disk again; when a revalidation sees the file is
 * unchanged, the previous grant and URL are kept so mounted previews do not flicker or reload.
 */
export function openMedia(
  projectPath: string,
  path: string,
  sessionId: string,
  options: boolean | OpenMediaOptions = false,
): Promise<MediaOpenResult> {
  const fresh = typeof options === 'boolean' ? options : Boolean(options.fresh)
  const revalidate = typeof options === 'boolean' ? false : Boolean(options.revalidate)
  const key = grantKey(sessionId, projectPath, path)
  const targetVersion = effectiveVersion(sessionId, projectPath)
  let entry = entries.get(key)

  if (!fresh && !revalidate && entry) {
    if (entry.version >= targetVersion) {
      if (entry.grant !== null) {
        touchEntry(key, entry)
        return Promise.resolve({ kind: 'granted', grant: entry.grant })
      }
      // 同一失效版本内复用意图明确的否定结果（not_found/forbidden/not_media），避免反复渲染穿透轰炸后端。
      if (entry.lastResult !== null) {
        touchEntry(key, entry)
        return Promise.resolve(entry.lastResult)
      }
    }
    if (entry.inFlight && entry.inFlight.version >= targetVersion) {
      return entry.inFlight.promise
    }
  }
  if (!fresh && revalidate && entry?.inFlight && entry.inFlight.version >= targetVersion) {
    return entry.inFlight.promise
  }

  if (!entry) {
    entry = {
      projectPath,
      path,
      sessionId,
      grant: null,
      lastResult: null,
      version: -1,
      latestRequestId: 0,
      inFlight: null,
    }
    touchEntry(key, entry)
  } else {
    entry.path = path
  }

  const requestId = ++nextRequestId
  entry.latestRequestId = requestId
  const requestVersion = targetVersion

  const promise = host('media.open', { projectPath, path, sessionId }).then(
    (result): MediaOpenResult => {
      const current = entries.get(key) ?? entry
      if (current.inFlight?.promise === promise) current.inFlight = null
      if (current.latestRequestId !== requestId) {
        // Seed the baseline grant if a superseded request finished first so the newer
        // revalidation compares against what the caller already mounted instead of rotating URLs.
        if (current.grant === null && result.kind === 'granted') {
          current.grant = result.grant
          current.lastResult = result
          touchEntry(key, current)
        }
        return current.grant ? { kind: 'granted', grant: current.grant } : result
      }

      const prevGrant = current.grant
      const prevResult = current.lastResult
      current.version = requestVersion

      if (result.kind === 'granted') {
        if (!fresh && prevGrant !== null && sameMediaGrant(prevGrant, result.grant)) {
          const kept: MediaOpenResult = { kind: 'granted', grant: prevGrant }
          current.lastResult = kept
          touchEntry(key, current)
          return kept
        }
        current.grant = result.grant
        current.lastResult = result
        touchEntry(key, current)
        if (fresh || prevGrant === null || !sameMediaGrant(prevGrant, result.grant)) {
          notifySubscribers(key, result, fresh)
        }
        return result
      }

      current.grant = null
      current.lastResult = result
      touchEntry(key, current)
      if (prevGrant !== null || (prevResult !== null && prevResult.kind !== result.kind)) {
        notifySubscribers(key, result, fresh)
      }
      return result
    },
    (error) => {
      const current = entries.get(key)
      if (current?.inFlight?.promise === promise) current.inFlight = null
      throw error
    },
  )

  entry.inFlight = { version: requestVersion, promise }
  return promise
}

/** Clears cached grants, subscribers, and timers; intended for tests. */
export function clearMediaGrantCache(): void {
  entries.clear()
  subscribers.clear()
  subscribedTargets.clear()
  projectListeners.clear()
  projectVersions.clear()
  sessionVersions.clear()
  pendingRevalidateKeys.clear()
  pendingProjectNotifications.clear()
  if (revalidateTimer !== null) {
    clearTimeout(revalidateTimer)
    revalidateTimer = null
  }
  versionCounter = 0
  globalVersion = 0
  nextRequestId = 0
  notifyInvalidation({ kind: 'all', cleared: true })
}
