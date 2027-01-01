// What a log reader sees of the disk. A scan that follows a change the watcher named asks the disk
// about that change and a bounded number of other things, and takes the rest from the scans before
// it. The reader still goes through all of its logs by its own rules, and sees no difference.
//
// A reader may take these functions in place of those of `node:fs/promises` when it lists nothing
// outside of its `locations`, since those are what the watcher follows. What `stat` says of a log
// that grew unnamed may be a few scans old. That only delays the reading of this log, so a reader
// that judges one log by the size or time of another asks the disk itself.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { BigIntStats, Dirent, Stats } from 'node:fs'
import * as disk from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { LogChanges } from './protocol'

/** A log written to this recently is asked for its size by every scan. */
const RECENT_MS = 60 * 60_000
/**
 * How many of the other logs are, those asked longest ago first. Some systems report what goes into
 * a file only once it is closed, so a log can grow unnamed while an agent holds it open.
 */
export const ASKED_IN_TURN = 500

interface Listing {
  folder: string
  key: string
  /** Null for a folder that is not there; `error` is what listing it gave. */
  entries: Dirent[] | null
  error: unknown
  /** The names of the entries that are no links: nothing tells of a change behind a link. */
  own: ReadonlySet<string>
  /** The folder without links in its path. */
  real: string
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** What the scans of one agent were told of its log folders, in the order they asked. */
export class LogFolders {
  private readonly listings = new Map<string, Listing>()
  private readonly logs = new Map<string, { key: string; info: BigIntStats }>()

  constructor(private readonly platform: Platform) {}

  /** Forgets what the next scan is to ask the disk again; everything without `changes`. */
  refresh(changes: LogChanges | undefined): void {
    if (!changes) {
      this.listings.clear()
      this.logs.clear()
      return
    }
    const named = new Set(changes.paths.map((file) => this.keyOf(file)))
    const beside = new Set([...named].map((key) => path.dirname(key)))
    const folders = new Map<string, boolean>()
    /** Whether it was named, or a folder it is in, which may have been moved as a whole. */
    const touched = (key: string): boolean => {
      if (named.has(key)) return true
      const folder = path.dirname(key)
      if (folder === key) return false
      let known = folders.get(folder)
      if (known === undefined) {
        known = touched(folder)
        folders.set(folder, known)
      }
      return known
    }

    let inTurn = changes.followed ? 0 : ASKED_IN_TURN
    for (const { folder, key } of this.listings.values()) {
      if (inTurn-- > 0 || beside.has(key) || touched(key)) this.listings.delete(folder)
    }
    inTurn = ASKED_IN_TURN
    const recent = Date.now() - RECENT_MS
    for (const [file, { key, info }] of this.logs) {
      if (inTurn-- > 0 || Number(info.mtimeMs) > recent || touched(key)) this.logs.delete(file)
    }
  }

  async list(asked: string): Promise<Dirent[]> {
    const folder = path.resolve(asked)
    const kept = this.listings.get(folder)
    if (kept) {
      if (kept.entries) return kept.entries
      throw kept.error
    }
    const above = this.listedAbove(folder)
    const below = above ? path.relative(above.folder, folder) : ''
    const expected = above ? path.join(above.real, below) : null
    const key = this.keyOf(folder)
    const real = this.real(folder).catch(() => null)
    try {
      const entries = await disk.readdir(folder, { withFileTypes: true })
      const at = await real
      if (at !== null && (expected === null || at === expected)) {
        const own = new Set(entries.filter((e) => !e.isSymbolicLink()).map((e) => e.name))
        this.listings.set(folder, { folder, key, entries, error: null, own, real: at })
      }
      return entries
    } catch (error) {
      const [first] = below.split(path.sep)
      const linked = above?.entries?.some((e) => e.name === first && e.isSymbolicLink()) ?? true
      if (expected !== null && !linked && isMissing(error)) {
        const own = new Set<string>()
        this.listings.set(folder, { folder, key, entries: null, error, own, real: expected })
      }
      throw error
    }
  }

  async real(file: string): Promise<string> {
    const name = path.basename(file)
    const listing = this.listings.get(path.dirname(file))
    return listing?.own.has(name) ? path.join(listing.real, name) : disk.realpath(file)
  }

  async stat(file: string): Promise<BigIntStats> {
    const kept = this.logs.get(file)
    if (kept) return kept.info
    const info = await disk.stat(file, { bigint: true })
    if (this.listings.get(path.dirname(file))?.own.has(path.basename(file))) {
      this.logs.set(file, { key: this.keyOf(file), info })
    }
    return info
  }

  private listedAbove(folder: string): Listing | null {
    const parent = path.dirname(folder)
    if (parent === folder) return null
    const listing = this.listings.get(parent)
    return listing?.entries ? listing : this.listedAbove(parent)
  }

  /** What a path is compared by, as the watcher may spell it in other letters on some systems. */
  private keyOf(file: string): string {
    const full = path.resolve(file)
    return this.platform === 'darwin' || this.platform === 'win32'
      ? full.toLowerCase().normalize()
      : full
  }
}

const scope = new AsyncLocalStorage<LogFolders | undefined>()

/** Runs an agent's reader with what is known of its folders; without them it asks the disk. */
export function withLogFolders<T>(folders: LogFolders | undefined, run: () => T): T {
  return scope.run(folders, run)
}

export function readdir(folder: string): Promise<string[]>
export function readdir(folder: string, options: { withFileTypes: true }): Promise<Dirent[]>
export async function readdir(
  folder: string,
  options?: { withFileTypes: true },
): Promise<string[] | Dirent[]> {
  const folders = scope.getStore()
  const entries = await (folders?.list(folder) ?? disk.readdir(folder, { withFileTypes: true }))
  return options ? entries : entries.map((entry) => entry.name)
}

export function realpath(file: string): Promise<string> {
  return scope.getStore()?.real(file) ?? disk.realpath(file)
}

export function stat(file: string): Promise<Stats>
export function stat(file: string, options: { bigint: true }): Promise<BigIntStats>
export function stat(file: string, options?: { bigint: true }): Promise<Stats | BigIntStats> {
  if (!options) return disk.stat(file)
  return scope.getStore()?.stat(file) ?? disk.stat(file, options)
}
