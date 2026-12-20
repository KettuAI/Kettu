// Short-lived LRU cache and in-flight deduplication for file hover preview reads.

import type { FileContent, FolderList } from '@shared/files'
import { host } from '@renderer/lib/host'

export type FilePreviewSource =
  | { kind: 'project'; projectPath: string; path: string; asText?: boolean; sessionId?: string }
  | { kind: 'agent'; sessionId: string; path: string }

/** Folder hover preview source within an authorized project or Bot-granted root. */
export interface FolderPreviewSource {
  projectPath: string
  path: string
  sessionId?: string
}

interface CacheEntry {
  value: FileContent
  fetchedAt: number
  weight: number
}

interface FolderCacheEntry {
  value: FolderList
  fetchedAt: number
}

export const FILE_PREVIEW_CACHE_TTL_MS = 15_000
const MAX_CACHE_ENTRIES = 32
const MAX_CACHE_WEIGHT = 2_000_000
const NON_TEXT_WEIGHT = 1_024

const cache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<FileContent>>()
const folderCache = new Map<string, FolderCacheEntry>()
const folderInFlight = new Map<string, Promise<FolderList>>()
// 记录运行期通过文件读取错误探测出的目录路径，避免同路径重复触发文件读取失败。
const detectedDirectories = new Set<string>()
let totalWeight = 0
let generation = 0

export function previewSourceKey(source: FilePreviewSource): string {
  if (source.kind === 'agent') return `agent\0${source.sessionId}\0${source.path}`
  const base = `project\0${source.projectPath}\0${source.path}\0${source.asText ? 'text' : 'auto'}`
  return source.sessionId ? `${base}\0${source.sessionId}` : base
}

/** Builds the folder preview cache key, preserving the `project\0<projectPath>\0` prefix for invalidation. */
export function folderPreviewKey(source: FolderPreviewSource): string {
  const base = `project\0${source.projectPath}\0folder\0${source.path}`
  return source.sessionId ? `${base}\0${source.sessionId}` : base
}

function detectedDirectoryKey(source: FilePreviewSource): string {
  if (source.kind === 'agent') return `agent\0${source.sessionId}\0${source.path}`
  return `project\0${source.projectPath}\0${source.path}`
}

/** 记录该预览来源在运行期已被后端证实为文件夹。 */
export function markDetectedDirectory(source: FilePreviewSource): void {
  detectedDirectories.add(detectedDirectoryKey(source))
}

/** 查询该预览来源在运行期是否已被后端证实为文件夹。 */
export function isDetectedDirectory(source: FilePreviewSource | null): boolean {
  return source !== null && detectedDirectories.has(detectedDirectoryKey(source))
}

function weightOf(content: FileContent): number {
  return content.kind === 'text' ? Math.max(NON_TEXT_WEIGHT, content.text.length) : NON_TEXT_WEIGHT
}

function removeEntry(key: string): void {
  const existing = cache.get(key)
  if (!existing) return
  cache.delete(key)
  totalWeight -= existing.weight
}

function writeEntry(key: string, value: FileContent, now: number): void {
  removeEntry(key)
  const weight = weightOf(value)
  if (weight > MAX_CACHE_WEIGHT) return
  cache.set(key, { value, fetchedAt: now, weight })
  totalWeight += weight
  while ((cache.size > MAX_CACHE_ENTRIES || totalWeight > MAX_CACHE_WEIGHT) && cache.size > 1) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    removeEntry(oldest)
  }
}

/** Returns a fresh cached read synchronously, or null when missing or expired. */
export function getCachedFilePreview(
  source: FilePreviewSource,
  now = Date.now(),
): FileContent | null {
  const key = previewSourceKey(source)
  const entry = cache.get(key)
  if (!entry) return null
  if (now - entry.fetchedAt > FILE_PREVIEW_CACHE_TTL_MS) {
    removeEntry(key)
    return null
  }
  // Refresh LRU recency.
  cache.delete(key)
  cache.set(key, entry)
  return entry.value
}

function defaultFetcher(source: FilePreviewSource): Promise<FileContent> {
  if (source.kind === 'agent') {
    return host('files.readAgentFile', { sessionId: source.sessionId, path: source.path })
  }
  return host('files.read', {
    projectPath: source.projectPath,
    path: source.path,
    ...(source.asText && { asText: true }),
    ...(source.sessionId && { sessionId: source.sessionId }),
  })
}

/**
 * Reads a file for hover preview via the existing host RPCs, reusing fresh cached entries and
 * deduplicating concurrent reads for the same target. Failed reads are never cached.
 */
export function readFilePreview(
  source: FilePreviewSource,
  options?: {
    force?: boolean
    now?: () => number
    fetcher?: (source: FilePreviewSource) => Promise<FileContent>
  },
): Promise<FileContent> {
  const now = options?.now ?? Date.now
  const key = previewSourceKey(source)
  if (!options?.force) {
    const cached = getCachedFilePreview(source, now())
    if (cached) return Promise.resolve(cached)
  } else {
    removeEntry(key)
  }
  const running = inFlight.get(key)
  if (running) return running

  const startedGen = generation
  const fetch = options?.fetcher ?? defaultFetcher
  const request = fetch(source)
    .then((value) => {
      if (startedGen === generation) writeEntry(key, value, now())
      return value
    })
    .finally(() => {
      if (inFlight.get(key) === request) inFlight.delete(key)
    })
  inFlight.set(key, request)
  return request
}

function writeFolderEntry(key: string, value: FolderList, now: number): void {
  folderCache.delete(key)
  folderCache.set(key, { value, fetchedAt: now })
  while (folderCache.size > MAX_CACHE_ENTRIES) {
    const oldest = folderCache.keys().next().value
    if (oldest === undefined) break
    folderCache.delete(oldest)
  }
}

/** 同步读取未过期的文件夹预览缓存，不存在或已过期时返回 null。 */
export function getCachedFolderPreview(
  source: FolderPreviewSource,
  now = Date.now(),
): FolderList | null {
  const key = folderPreviewKey(source)
  const entry = folderCache.get(key)
  if (!entry) return null
  if (now - entry.fetchedAt > FILE_PREVIEW_CACHE_TTL_MS) {
    folderCache.delete(key)
    return null
  }
  folderCache.delete(key)
  folderCache.set(key, entry)
  return entry.value
}

function defaultFolderFetcher(source: FolderPreviewSource): Promise<FolderList> {
  return host('files.listFolder', {
    projectPath: source.projectPath,
    path: source.path,
    ...(source.sessionId && { sessionId: source.sessionId }),
  })
}

/** 通过 `files.listFolder` 读取目录直接子项，复用短期 LRU 缓存与并发请求去重。 */
export function readFolderPreview(
  source: FolderPreviewSource,
  options?: {
    force?: boolean
    now?: () => number
    fetcher?: (source: FolderPreviewSource) => Promise<FolderList>
  },
): Promise<FolderList> {
  const now = options?.now ?? Date.now
  const key = folderPreviewKey(source)
  if (!options?.force) {
    const cached = getCachedFolderPreview(source, now())
    if (cached) return Promise.resolve(cached)
  } else {
    folderCache.delete(key)
  }
  const running = folderInFlight.get(key)
  if (running) return running

  const startedGen = generation
  const fetch = options?.fetcher ?? defaultFolderFetcher
  const request = fetch(source)
    .then((value) => {
      if (startedGen === generation) writeFolderEntry(key, value, now())
      return value
    })
    .finally(() => {
      if (folderInFlight.get(key) === request) folderInFlight.delete(key)
    })
  folderInFlight.set(key, request)
  return request
}

/**
 * Evicts cached hover preview reads so modified files are read fresh from disk.
 * When `scope` is omitted, clears all cached previews.
 */
export function invalidateFilePreviewCache(scope?: {
  projectPath?: string
  sessionId?: string
}): void {
  generation++
  if (!scope || (!scope.projectPath && !scope.sessionId)) {
    cache.clear()
    inFlight.clear()
    folderCache.clear()
    folderInFlight.clear()
    detectedDirectories.clear()
    totalWeight = 0
    return
  }
  const projectPrefix = scope.projectPath ? `project\0${scope.projectPath}\0` : null
  const agentPrefix = scope.sessionId ? `agent\0${scope.sessionId}\0` : null
  const matches = (key: string): boolean =>
    (projectPrefix !== null && key.startsWith(projectPrefix)) ||
    (agentPrefix !== null && key.startsWith(agentPrefix))
  for (const key of [...cache.keys()]) {
    if (matches(key)) removeEntry(key)
  }
  for (const key of [...inFlight.keys()]) {
    if (matches(key)) inFlight.delete(key)
  }
  for (const key of [...folderCache.keys()]) {
    if (matches(key)) folderCache.delete(key)
  }
  for (const key of [...folderInFlight.keys()]) {
    if (matches(key)) folderInFlight.delete(key)
  }
  for (const key of [...detectedDirectories]) {
    if (matches(key)) detectedDirectories.delete(key)
  }
}

/** Clears cached preview reads and in-flight trackers; intended for tests. */
export function clearFilePreviewCache(): void {
  generation++
  cache.clear()
  inFlight.clear()
  folderCache.clear()
  folderInFlight.clear()
  detectedDirectories.clear()
  totalWeight = 0
}
