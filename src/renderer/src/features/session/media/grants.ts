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
  /** Prioritize interactive viewer/retry opens ahead of background and inline probes. */
  priority?: 'high' | 'normal'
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

export interface InvalidateAllMediaOptions {
  /**
   * Minimum interval in ms between focus-driven full invalidations (and recently settled entries).
   * Omit or pass 0 for explicit invalidations such as host reconnects.
   */
  minIntervalMs?: number
}

const MAX_GRANTS = 500
/** Coalesces rapid bursts of tool completions or file watcher events before background revalidation. */
const REVALIDATE_DEBOUNCE_MS = 120
/** Cooldown for window-focus full media revalidation so brief blur-focus switches stay quiet. */
export const FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS = 5_000
/** Caps concurrent background `media.open` revalidations so mounted threads never storm the host. */
export const MAX_REVALIDATE_CONCURRENCY = 4
/** Caps concurrent outgoing `media.open` RPCs so large threads never hit remote stream limits. */
export const MAX_OPEN_MEDIA_CONCURRENCY = 4

interface QueuedOpenTask {
  priority: 'high' | 'normal'
  run: () => void
}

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
  /** Version at which this file alone was last marked stale. */
  staleAt: number
  /** Timestamp when the latest request settled, used to skip fresh entries on focus revalidation. */
  settledAt: number
  /** Monotonic sequence number of the latest outgoing request for this key. */
  latestRequestId: number
  /** Active in-flight `media.open` request, if any. */
  inFlight: {
    version: number
    startedAt: number
    promise: Promise<MediaOpenResult>
    promote?: () => void
  } | null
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
/** Sessions and projects marked stale whose mounted previews wait for `recheckStaleMedia`. */
const staleSessions = new Set<string>()
const staleProjects = new Set<string>()
let nextRequestId = 0

const pendingRevalidateKeys = new Set<string>()
const revalidateQueue = new Set<string>()
const pendingProjectNotifications = new Set<string>()
let revalidateTimer: ReturnType<typeof setTimeout> | null = null
let activeRevalidations = 0
let revalidateEpoch = 0
let lastAllInvalidatedAt: number | null = null
let activeOpens = 0
let openEpoch = 0
const highOpenQueue: QueuedOpenTask[] = []
const normalOpenQueue: QueuedOpenTask[] = []

function drainOpenQueue(epoch: number): void {
  while (openEpoch === epoch && activeOpens < MAX_OPEN_MEDIA_CONCURRENCY) {
    const next = highOpenQueue.shift() ?? normalOpenQueue.shift()
    if (!next) break
    activeOpens++
    next.run()
  }
}

/** 按会话、项目与规范化路径构造缓存键，合并等价路径的授权缓存与在途请求。 */
function grantKey(sessionId: string, projectPath: string, path: string): string {
  return `${sessionId}\0${projectPath}\0${sameFile(path, projectPath)}`
}

function effectiveVersion(sessionId: string, projectPath: string, entry?: GrantEntry): number {
  return Math.max(
    globalVersion,
    projectVersions.get(projectPath) ?? 0,
    sessionVersions.get(sessionId) ?? 0,
    entry?.staleAt ?? 0,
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

function drainRevalidationQueue(): void {
  const epoch = revalidateEpoch
  while (activeRevalidations < MAX_REVALIDATE_CONCURRENCY && revalidateQueue.size > 0) {
    const next = revalidateQueue.values().next()
    if (next.done) break
    const key = next.value
    revalidateQueue.delete(key)
    const target = subscribedTargets.get(key)
    if (!target) continue
    const entry = entries.get(key)
    const targetVersion = effectiveVersion(target.sessionId, target.projectPath, entry)
    if (entry && entry.version >= targetVersion) continue
    if (entry?.inFlight && entry.inFlight.version >= targetVersion) continue
    activeRevalidations++
    void openMedia(target.projectPath, target.path, target.sessionId)
      .catch(() => {})
      .finally(() => {
        if (revalidateEpoch !== epoch) return
        activeRevalidations = Math.max(0, activeRevalidations - 1)
        drainRevalidationQueue()
      })
  }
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
    if (subscribedTargets.has(key)) revalidateQueue.add(key)
  }
  drainRevalidationQueue()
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
  if (!entry || entry.version < effectiveVersion(sessionId, projectPath, entry)) return null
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
    revalidateQueue.delete(key)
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

/** Tells Files-pane previews of `projectPath` to read again, leaving the threads' media alone. */
export function notifyProjectMediaListeners(projectPath: string): void {
  if (!projectListeners.has(projectPath)) return
  pendingProjectNotifications.add(projectPath)
  scheduleFlush()
}

/**
 * Marks a project's media stale after a change on disk that does not say which file, without
 * asking the host yet: a preview that mounts asks again, and the mounted ones wait for
 * `recheckStaleMedia`.
 */
export function markProjectMediaStale(projectPath: string): void {
  projectVersions.set(projectPath, ++versionCounter)
  staleProjects.add(projectPath)
  notifyProjectMediaListeners(projectPath)
}

/**
 * Marks media stale after a tool that may have written any file. As `markProjectMediaStale`, but
 * the mounted files that `text`, what the tool ran and printed, names are checked right away.
 */
export function markSessionMediaStale(
  sessionId: string,
  projectPaths: readonly string[],
  text = '',
): void {
  sessionVersions.set(sessionId, ++versionCounter)
  staleSessions.add(sessionId)
  for (const projectPath of projectPaths) {
    projectVersions.set(projectPath, versionCounter)
    staleProjects.add(projectPath)
  }
  if (text === '' || subscribedTargets.size === 0) return
  const said = text.toLowerCase()
  for (const [key, target] of subscribedTargets) {
    if (target.sessionId !== sessionId && !projectPaths.includes(target.projectPath)) continue
    if (said.includes(baseName(target))) pendingRevalidateKeys.add(key)
  }
  scheduleFlush()
}

/** Checks the mounted media marked stale since the last call once; does nothing when none was. */
export function recheckStaleMedia(): void {
  if (staleSessions.size === 0 && staleProjects.size === 0) return
  for (const [key, target] of subscribedTargets) {
    if (staleSessions.has(target.sessionId) || staleProjects.has(target.projectPath)) {
      pendingRevalidateKeys.add(key)
    }
  }
  const sessions = [...staleSessions]
  const projects = [...staleProjects]
  staleSessions.clear()
  staleProjects.clear()
  for (const sessionId of sessions) notifyInvalidation({ kind: 'session', sessionId })
  for (const projectPath of projects) notifyInvalidation({ kind: 'project', projectPath })
  scheduleFlush()
}

function baseName(target: { projectPath: string; path: string }): string {
  const file = sameFile(target.path, target.projectPath)
  return file.slice(file.lastIndexOf('/') + 1).toLowerCase()
}

/**
 * Checks the media at or under `paths`, which a tool wrote, moved or deleted. Files of one name
 * count as one, since `~` and links write the same file in several ways.
 */
export function invalidateMediaPaths(paths: readonly string[], projectPath: string): void {
  if (paths.length === 0) return
  const changed = paths.map((path) => ({
    name: baseName({ path, projectPath }),
    folder: `${sameFile(path, projectPath).toLowerCase()}/`,
  }))
  const affected = (target: { projectPath: string; path: string }): boolean => {
    const name = baseName(target)
    const file = sameFile(target.path, target.projectPath).toLowerCase()
    return changed.some((each) => each.name === name || file.startsWith(each.folder))
  }
  const version = ++versionCounter
  for (const entry of entries.values()) {
    if (affected(entry)) entry.staleAt = version
  }
  for (const [key, target] of subscribedTargets) {
    if (affected(target)) pendingRevalidateKeys.add(key)
  }
  notifyInvalidation({ kind: 'project', projectPath })
  scheduleFlush()
}

/**
 * Lets the files the host refused be asked for again, since a message that names one allows it.
 * Asks for nothing itself: the block that names the file does.
 */
export function expireForbiddenMedia(sessionId: string): void {
  for (const entry of entries.values()) {
    if (entry.sessionId === sessionId && entry.lastResult?.kind === 'forbidden') {
      entry.staleAt = ++versionCounter
    }
  }
}

/** Marks all cached media stale (for example on window focus or host reconnect). */
export function invalidateAllMedia(options: InvalidateAllMediaOptions = {}): boolean {
  const minIntervalMs = options.minIntervalMs ?? 0
  const now = Date.now()
  if (minIntervalMs > 0) {
    if (lastAllInvalidatedAt !== null && now - lastAllInvalidatedAt < minIntervalMs) {
      return false
    }
    const freshEntries: { entry: GrantEntry; settledFresh: boolean; inFlightFresh: boolean }[] = []
    const freshKeys = new Set<string>()
    let hasStaleEntry = false
    for (const [key, entry] of entries) {
      const prevVersion = effectiveVersion(entry.sessionId, entry.projectPath, entry)
      const settledFresh = entry.version >= prevVersion && now - entry.settledAt < minIntervalMs
      const inFlightFresh =
        entry.inFlight !== null &&
        entry.inFlight.version >= prevVersion &&
        now - entry.inFlight.startedAt < minIntervalMs
      if (settledFresh || inFlightFresh) {
        freshKeys.add(key)
        freshEntries.push({ entry, settledFresh, inFlightFresh })
      } else {
        hasStaleEntry = true
      }
    }
    const staleSubscribedKeys: string[] = []
    for (const key of subscribedTargets.keys()) {
      if (!freshKeys.has(key)) staleSubscribedKeys.push(key)
    }
    if (
      staleSubscribedKeys.length === 0 &&
      !hasStaleEntry &&
      projectListeners.size === 0 &&
      (subscribedTargets.size > 0 || entries.size > 0)
    ) {
      return false
    }
    const nextVersion = ++versionCounter
    globalVersion = nextVersion
    lastAllInvalidatedAt = now
    for (const { entry, settledFresh, inFlightFresh } of freshEntries) {
      if (settledFresh) entry.version = nextVersion
      if (inFlightFresh && entry.inFlight) entry.inFlight.version = nextVersion
    }
    for (const key of staleSubscribedKeys) pendingRevalidateKeys.add(key)
    for (const projectPath of projectListeners.keys()) pendingProjectNotifications.add(projectPath)
    notifyInvalidation({ kind: 'all' })
    scheduleFlush()
    return true
  }

  globalVersion = ++versionCounter
  lastAllInvalidatedAt = now
  for (const key of subscribedTargets.keys()) pendingRevalidateKeys.add(key)
  for (const projectPath of projectListeners.keys()) pendingProjectNotifications.add(projectPath)
  notifyInvalidation({ kind: 'all' })
  scheduleFlush()
  return true
}

/** Drops cached media entries and invalidation tracking for a removed session. */
export function forgetSessionMedia(sessionId: string): void {
  sessionVersions.delete(sessionId)
  staleSessions.delete(sessionId)
  const prefix = `${sessionId}\0`
  for (const [key, entry] of entries) {
    if (entry.sessionId === sessionId) entries.delete(key)
  }
  for (const key of pendingRevalidateKeys) {
    if (key.startsWith(prefix)) pendingRevalidateKeys.delete(key)
  }
  for (const key of revalidateQueue) {
    if (key.startsWith(prefix)) revalidateQueue.delete(key)
  }
  if (
    pendingRevalidateKeys.size === 0 &&
    pendingProjectNotifications.size === 0 &&
    revalidateTimer !== null
  ) {
    clearTimeout(revalidateTimer)
    revalidateTimer = null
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
  const priority: 'high' | 'normal' =
    typeof options === 'boolean' ? (fresh ? 'high' : 'normal') : (options.priority ?? 'normal')
  const key = grantKey(sessionId, projectPath, path)
  let entry = entries.get(key)
  const targetVersion = effectiveVersion(sessionId, projectPath, entry)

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
      if (priority === 'high') entry.inFlight.promote?.()
      return entry.inFlight.promise
    }
  }
  if (!fresh && revalidate && entry?.inFlight && entry.inFlight.version >= targetVersion) {
    if (priority === 'high') entry.inFlight.promote?.()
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
      staleAt: 0,
      settledAt: -Infinity,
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
  const startedAt = Date.now()
  const epoch = openEpoch
  let slotReleased = false
  const releaseSlot = (): void => {
    if (slotReleased) return
    slotReleased = true
    if (openEpoch !== epoch) return
    activeOpens = Math.max(0, activeOpens - 1)
    drainOpenQueue(epoch)
  }

  let promise!: Promise<MediaOpenResult>

  const handleSuccess = (result: MediaOpenResult): MediaOpenResult => {
    const current = entries.get(key) ?? entry
    const settledVersion =
      current.inFlight?.promise === promise
        ? Math.max(requestVersion, current.inFlight.version)
        : requestVersion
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
    current.version = Math.max(current.version, settledVersion)
    current.settledAt = Date.now()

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
  }

  const handleError = (error: unknown): never => {
    const current = entries.get(key)
    if (current?.inFlight?.promise === promise) current.inFlight = null
    throw error
  }

  let promote: (() => void) | undefined
  if (activeOpens < MAX_OPEN_MEDIA_CONCURRENCY) {
    activeOpens++
    try {
      promise = host('media.open', { projectPath, path, sessionId }).then(
        (result) => {
          releaseSlot()
          return handleSuccess(result)
        },
        (error) => {
          releaseSlot()
          return handleError(error)
        },
      )
    } catch (error) {
      releaseSlot()
      throw error
    }
  } else {
    let resolveOuter!: (value: MediaOpenResult) => void
    let rejectOuter!: (error: unknown) => void
    promise = new Promise<MediaOpenResult>((resolve, reject) => {
      resolveOuter = resolve
      rejectOuter = reject
    })
    let task: QueuedOpenTask | null = {
      priority,
      run: () => {
        task = null
        let raw: Promise<MediaOpenResult>
        try {
          raw = host('media.open', { projectPath, path, sessionId })
        } catch (error) {
          releaseSlot()
          try {
            handleError(error)
          } catch (handled) {
            rejectOuter(handled)
          }
          return
        }
        raw.then(
          (result) => {
            releaseSlot()
            resolveOuter(handleSuccess(result))
          },
          (error) => {
            releaseSlot()
            try {
              handleError(error)
            } catch (handled) {
              rejectOuter(handled)
            }
          },
        )
      },
    }
    if (priority === 'high') highOpenQueue.push(task)
    else normalOpenQueue.push(task)
    promote = () => {
      if (!task || task.priority === 'high') return
      const index = normalOpenQueue.indexOf(task)
      if (index < 0) return
      normalOpenQueue.splice(index, 1)
      task.priority = 'high'
      highOpenQueue.push(task)
    }
  }

  entry.inFlight = { version: requestVersion, startedAt, promise, promote }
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
  staleSessions.clear()
  staleProjects.clear()
  pendingRevalidateKeys.clear()
  revalidateQueue.clear()
  pendingProjectNotifications.clear()
  if (revalidateTimer !== null) {
    clearTimeout(revalidateTimer)
    revalidateTimer = null
  }
  activeRevalidations = 0
  revalidateEpoch++
  activeOpens = 0
  openEpoch++
  highOpenQueue.length = 0
  normalOpenQueue.length = 0
  lastAllInvalidatedAt = null
  versionCounter = 0
  globalVersion = 0
  nextRequestId = 0
  notifyInvalidation({ kind: 'all', cleared: true })
}
