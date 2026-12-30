// Host-wide coalescing and watch-invalidated snapshot cache for `files.list`.
// Concurrent requests for the same canonical root share one walk and one digest calculation, and
// watched roots reuse their latest snapshot until the watcher or a host file mutation marks the
// root dirty.

import { createHash } from 'node:crypto'
import { BOT_SPACE_FOLDERS } from '@shared/bots'
import type { FileList } from '@shared/files'
import type { Platform } from '@shared/platform'
import type { FilesService } from '../files'
import type { FilesWatches } from '../files-watch'
import { pathKey } from '../paths'

const DEFAULT_MAX_ENTRIES = 64
const DEFAULT_WATCHED_TTL_MS = 30_000

/** Top-level Bot workspace folders kept collapsed until opened on demand via `files.listFolder`. */
export const BOT_LAZY_FOLDERS: ReadonlySet<string> = new Set([BOT_SPACE_FOLDERS.temp])

interface CachedSnapshot {
  list: FileList
  digest: string
  updatedAt: number
}

export interface FilesListCacheOptions {
  platform: Platform
  /** Runs the underlying directory walk or git listing for a canonical root. */
  list(root: string): Promise<FileList>
  /** True while a live watcher covers `root` so cached snapshots stay fresh. */
  isWatched(root: string): boolean
  /** Reports each newly computed list to the watcher before caching it. */
  onListed?(root: string, list: FileList): void
  /** Maximum watched roots kept in LRU memory (default 64). */
  maxEntries?: number
  /** Safety TTL in milliseconds for watched snapshots (default 30_000). */
  watchedTtlMs?: number
  now?: () => number
}

function digestFileList(list: FileList): string {
  return createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 32)
}

function formatAnswer(snapshot: CachedSnapshot, known: string | undefined): FileList {
  if (known !== snapshot.digest) return { ...snapshot.list, digest: snapshot.digest }
  return {
    paths: [],
    folders: [],
    truncated: snapshot.list.truncated,
    digest: snapshot.digest,
    unchanged: true,
  }
}

export class FilesListCache {
  private readonly cached = new Map<string, CachedSnapshot>()
  private readonly inFlight = new Map<string, Promise<CachedSnapshot>>()
  private readonly generations = new Map<string, number>()
  private readonly maxEntries: number
  private readonly watchedTtlMs: number
  private readonly now: () => number

  constructor(private readonly options: FilesListCacheOptions) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
    this.watchedTtlMs = Math.max(0, options.watchedTtlMs ?? DEFAULT_WATCHED_TTL_MS)
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Returns `files.list` for `root`, answering from the watched snapshot cache when clean or
   * coalescing into an in-flight walk for the same canonical root across all ports and devices.
   */
  async get(root: string, known: string | undefined): Promise<FileList> {
    const key = pathKey(root, this.options.platform)
    const hit = this.cached.get(key)
    if (hit) {
      if (this.options.isWatched(root) && this.now() - hit.updatedAt < this.watchedTtlMs) {
        this.cached.delete(key)
        this.cached.set(key, hit)
        return formatAnswer(hit, known)
      }
      this.cached.delete(key)
    }

    const existing = this.inFlight.get(key)
    if (existing) {
      return formatAnswer(await existing, known)
    }

    const gen = this.generations.get(key) ?? 0
    const run = (async (): Promise<CachedSnapshot> => {
      const list = await this.options.list(root)
      const snapshot: CachedSnapshot = {
        list,
        digest: digestFileList(list),
        updatedAt: this.now(),
      }
      if ((this.generations.get(key) ?? 0) === gen) {
        this.options.onListed?.(root, list)
        if (this.options.isWatched(root)) {
          this.store(key, snapshot)
        }
      }
      return snapshot
    })()

    this.inFlight.set(key, run)
    try {
      return formatAnswer(await run, known)
    } finally {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key)
    }
  }

  /**
   * Marks `root` dirty so subsequent callers start a fresh walk and any walk already in flight
   * cannot repopulate the cache with stale data.
   */
  invalidate(root: string): void {
    const key = pathKey(root, this.options.platform)
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1)
    this.cached.delete(key)
    this.inFlight.delete(key)
  }

  /** Drops every cached snapshot and invalidates all active generations. */
  clear(): void {
    for (const key of new Set([...this.cached.keys(), ...this.inFlight.keys()])) {
      this.generations.set(key, (this.generations.get(key) ?? 0) + 1)
    }
    this.cached.clear()
    this.inFlight.clear()
  }

  private store(key: string, snapshot: CachedSnapshot): void {
    this.cached.delete(key)
    this.cached.set(key, snapshot)
    while (this.cached.size > this.maxEntries) {
      const oldest = this.cached.keys().next().value
      if (oldest === undefined) break
      this.cached.delete(oldest)
    }
  }
}

/** Wires a host's `FilesService`, `FilesWatches`, and Bot workspaces into one shared list cache. */
export function createFileListCache(
  platform: Platform,
  files: Pick<FilesService, 'list'>,
  watches: Pick<FilesWatches, 'isWatching' | 'listed' | 'setOnDirty'>,
  bots: () => { isWorkspaceDir(canonical: string): Promise<boolean> },
): FilesListCache {
  const cache = new FilesListCache({
    platform,
    list: async (root) =>
      files.list(
        root,
        (await bots().isWorkspaceDir(root)) ? { lazyFolders: BOT_LAZY_FOLDERS } : undefined,
      ),
    isWatched: (root) => watches.isWatching(root),
    onListed: (root, list) => watches.listed(root, list),
  })
  watches.setOnDirty((root) => cache.invalidate(root))
  return cache
}
