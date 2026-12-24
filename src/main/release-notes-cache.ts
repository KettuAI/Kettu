import {
  compareReleaseVersions,
  isPrereleaseVersion,
  normalizeReleaseVersion,
  releaseUrl,
  type ReleaseNotes,
} from '@shared/updates'
import { readJsonFile, writeFileAtomic } from './json-file'
import { createLogger, describeError, type Logger } from './log'
import { isUnread, noteUnread } from './unread-files'

export const RELEASE_NOTES_CACHE_FILE = 'release-notes-cache.json'
export const RELEASE_NOTES_CACHE_LIMIT = 40
export const RELEASE_NOTES_MAX_BYTES = 512 * 1024

const RELEASE_NOTES_CACHE_VERSION = 1
const MAX_ETAG_LENGTH = 256
const MAX_PUBLISHED_AT_LENGTH = 64

export type ReleaseNotesSource = 'manifest' | 'github'

export interface CachedReleaseNotesEntry extends ReleaseNotes {
  /** Conditional ETag returned by GitHub Releases API, when available. */
  etag: string | null
  /** Origin of the cached body (`manifest` for signed update manifests, `github` for REST API). */
  source: ReleaseNotesSource
  /** Epoch milliseconds when this entry was stored or revalidated. */
  updatedAt: number
}

interface ReleaseNotesCacheFile {
  version: typeof RELEASE_NOTES_CACHE_VERSION
  entries: CachedReleaseNotesEntry[]
}

export interface ReleaseNotesCacheOptions {
  limit?: number
  maxBodyBytes?: number
  now?: () => number
  log?: Logger
}

const defaultLog = createLogger('release-notes-cache')

export function safeReleaseHtmlUrl(value: unknown, version: string): string {
  if (typeof value !== 'string') return releaseUrl(version)
  const parsed = URL.parse(value)
  if (
    !parsed ||
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    parsed.username ||
    parsed.password ||
    !parsed.pathname.startsWith('/KettuAI/Kettu/releases/')
  ) {
    return releaseUrl(version)
  }
  return parsed.href
}

export function normalizeEtag(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_ETAG_LENGTH || /[\r\n\p{Cc}]/u.test(trimmed)) {
    return null
  }
  return trimmed
}

export function normalizePublishedAt(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_PUBLISHED_AT_LENGTH) return null
    return trimmed
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString()
  }
  return null
}

export function toReleaseNotes(entry: CachedReleaseNotesEntry): ReleaseNotes {
  return {
    version: entry.version,
    publishedAt: entry.publishedAt,
    body: entry.body,
    htmlUrl: entry.htmlUrl,
  }
}

function parseCachedEntry(raw: unknown, maxBodyBytes: number): CachedReleaseNotesEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const version = normalizeReleaseVersion(record.version)
  if (!version) return null
  if (typeof record.body !== 'string') return null
  if (Buffer.byteLength(record.body, 'utf8') > maxBodyBytes) return null
  const source: ReleaseNotesSource = record.source === 'manifest' ? 'manifest' : 'github'
  const updatedAt =
    typeof record.updatedAt === 'number' &&
    Number.isFinite(record.updatedAt) &&
    record.updatedAt >= 0
      ? Math.floor(record.updatedAt)
      : 0
  return {
    version,
    publishedAt: normalizePublishedAt(record.publishedAt),
    body: record.body,
    htmlUrl: safeReleaseHtmlUrl(record.htmlUrl, version),
    etag: normalizeEtag(record.etag),
    source,
    updatedAt,
  }
}

/**
 * Bounded LRU persistent cache for per-version release notes stored in Kettu's userData directory.
 * Survives app restarts (including immediately after installing an update) and tolerates missing
 * or corrupt cache files cleanly.
 */
export class ReleaseNotesCache {
  private readonly limit: number
  private readonly maxBodyBytes: number
  private readonly now: () => number
  private readonly log: Logger
  private readonly entries = new Map<string, CachedReleaseNotesEntry>()
  /** Versions written in this process so a slower initial disk load never overwrites newer data. */
  private readonly writtenVersions = new Set<string>()
  private loadPromise: Promise<void> | null = null
  private persistLoop: Promise<void> | null = null
  private persistRequested = false

  constructor(
    private readonly filePath: string,
    options: ReleaseNotesCacheOptions = {},
  ) {
    this.limit = Math.max(1, options.limit ?? RELEASE_NOTES_CACHE_LIMIT)
    this.maxBodyBytes = options.maxBodyBytes ?? RELEASE_NOTES_MAX_BYTES
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? defaultLog
  }

  /** Loads persisted entries from disk once, merging cleanly behind any in-memory writes. */
  load(): Promise<void> {
    this.loadPromise ??= this.readFromDisk()
    return this.loadPromise
  }

  /** Synchronously reads the current in-memory view of a version (without awaiting disk load). */
  getSync(version: string): CachedReleaseNotesEntry | undefined {
    return this.entries.get(version)
  }

  /** Reads an entry after ensuring the persisted cache has been loaded from disk. */
  async get(version: string): Promise<CachedReleaseNotesEntry | undefined> {
    await this.load()
    return this.entries.get(version)
  }

  /**
   * 读取区间 `(fromVersion, toVersion]` 内所有已缓存的发布日志，按版本号倒序排列。
   * 当 `toVersion` 不是预发布版时，自动过滤掉缓存中的 prerelease 条目。
   */
  async listInRange(
    fromVersion: string | null,
    toVersion: string,
  ): Promise<CachedReleaseNotesEntry[]> {
    await this.load()
    const includePrerelease = isPrereleaseVersion(toVersion)
    const matched: CachedReleaseNotesEntry[] = []
    for (const entry of this.entries.values()) {
      if (!includePrerelease && isPrereleaseVersion(entry.version)) continue
      if (compareReleaseVersions(entry.version, toVersion) > 0) continue
      if (fromVersion && compareReleaseVersions(entry.version, fromVersion) <= 0) continue
      matched.push(entry)
    }
    matched.sort((a, b) => compareReleaseVersions(b.version, a.version))
    return matched
  }

  /**
   * Stores an entry synchronously in memory (marking it most-recently-used) and queues an atomic
   * write to disk.
   */
  set(input: Omit<CachedReleaseNotesEntry, 'updatedAt'> & { updatedAt?: number }): Promise<void> {
    const version = normalizeReleaseVersion(input.version)
    if (!version) return Promise.resolve()
    if (Buffer.byteLength(input.body, 'utf8') > this.maxBodyBytes) return Promise.resolve()

    const entry: CachedReleaseNotesEntry = {
      version,
      publishedAt: normalizePublishedAt(input.publishedAt),
      body: input.body,
      htmlUrl: safeReleaseHtmlUrl(input.htmlUrl, version),
      etag: normalizeEtag(input.etag),
      source: input.source,
      updatedAt: input.updatedAt ?? this.now(),
    }
    this.writtenVersions.add(version)
    this.putLru(entry)
    return this.schedulePersist()
  }

  /** Updates revalidation metadata (such as timestamp or ETag after HTTP 304) and persists it. */
  async touch(
    version: string,
    updates: { etag?: string | null; updatedAt?: number } = {},
  ): Promise<CachedReleaseNotesEntry | undefined> {
    await this.load()
    const existing = this.entries.get(version)
    if (!existing) return undefined
    const next: CachedReleaseNotesEntry = {
      ...existing,
      etag: updates.etag !== undefined ? normalizeEtag(updates.etag) : existing.etag,
      updatedAt: updates.updatedAt ?? this.now(),
    }
    this.writtenVersions.add(version)
    this.putLru(next)
    await this.schedulePersist()
    return next
  }

  /** Resolves once any pending atomic write has completed. */
  async flush(): Promise<void> {
    if (this.persistLoop) await this.persistLoop
  }

  private putLru(entry: CachedReleaseNotesEntry): void {
    this.entries.delete(entry.version)
    this.entries.set(entry.version, entry)
    this.trim()
  }

  private trim(): void {
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  private async readFromDisk(): Promise<void> {
    const read = await readJsonFile(this.filePath)
    if (read.kind === 'missing') return
    if (read.kind === 'unreadable') {
      this.log.warn(`Ignoring unreadable release notes cache: ${read.reason}`)
      return
    }
    if (read.kind === 'failed') {
      this.log.warn(`Could not read the release notes cache, which is left alone: ${read.reason}`)
      noteUnread(this.filePath, async () => {
        const still = await readJsonFile(this.filePath)
        if (still.kind === 'failed') return false
        await this.readFromDisk()
        return true
      })
      return
    }
    const raw = read.value
    if (
      typeof raw !== 'object' ||
      raw === null ||
      Array.isArray(raw) ||
      (raw as { version?: unknown }).version !== RELEASE_NOTES_CACHE_VERSION ||
      !Array.isArray((raw as { entries?: unknown }).entries)
    ) {
      this.log.warn('Ignoring invalid release notes cache format')
      return
    }

    const diskEntries: CachedReleaseNotesEntry[] = []
    for (const item of (raw as { entries: unknown[] }).entries) {
      const parsed = parseCachedEntry(item, this.maxBodyBytes)
      if (parsed) diskEntries.push(parsed)
    }

    // Preserve LRU order: persisted entries first, then any writes captured in this session.
    const sessionEntries = [...this.entries.values()]
    this.entries.clear()

    const diskByVersion = new Map<string, CachedReleaseNotesEntry>()
    for (const entry of diskEntries) {
      diskByVersion.delete(entry.version)
      diskByVersion.set(entry.version, entry)
    }

    for (const entry of diskByVersion.values()) {
      if (!this.writtenVersions.has(entry.version)) {
        this.entries.set(entry.version, entry)
      }
    }
    for (const current of sessionEntries) {
      const disk = diskByVersion.get(current.version)
      const merged: CachedReleaseNotesEntry = disk
        ? {
            ...current,
            publishedAt: current.publishedAt ?? disk.publishedAt,
            etag: current.etag ?? (current.body === disk.body ? disk.etag : null),
          }
        : current
      this.entries.delete(merged.version)
      this.entries.set(merged.version, merged)
    }
    this.trim()
  }

  private schedulePersist(): Promise<void> {
    this.persistRequested = true
    if (!this.persistLoop) {
      this.persistLoop = this.runPersistLoop().finally(() => {
        this.persistLoop = null
      })
    }
    return this.persistLoop
  }

  private async runPersistLoop(): Promise<void> {
    await this.load()
    while (this.persistRequested) {
      this.persistRequested = false
      if (isUnread(this.filePath)) continue
      const payload: ReleaseNotesCacheFile = {
        version: RELEASE_NOTES_CACHE_VERSION,
        entries: [...this.entries.values()],
      }
      try {
        await writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`)
      } catch (error) {
        this.log.warn(`Could not write release notes cache: ${describeError(error)}`)
      }
    }
  }
}
