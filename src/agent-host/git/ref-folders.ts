// Watches every folder below some roots one by one, for a system that cannot watch a tree as a
// whole. Git makes and removes such folders all the time: `feature/` comes with the first branch in
// it and goes with the last.

import type { FSWatcher } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { WatchFn } from './watch'

/** More than this many folders are looked at now and then instead. */
export const REF_FOLDERS_MAX = 500

export interface RefFoldersOptions {
  watch: WatchFn
  /** Each may be missing; `look` says that one could have come or gone. */
  roots: readonly string[]
  max: number
  /** Something in one of the folders changed. */
  onChange(): void
  /** They cannot all be watched any more. */
  onError(error: Error): void
}

export class RefFolders {
  private readonly watchers = new Map<string, FSWatcher>()
  /** Folders to look into, with the names an event was about; null for any. */
  private readonly waiting = new Map<string, Set<string> | null>()
  private looking = false
  private closed = false

  constructor(private readonly options: RefFoldersOptions) {}

  /** Watches what is there now; fails when that cannot be done for all of it. */
  async open(): Promise<void> {
    for (const root of this.options.roots) await this.follow(root)
  }

  /** Watches a root anew, since an event above it said that it came or went. */
  look(root: string): void {
    this.later(path.dirname(root), path.basename(root))
  }

  close(): void {
    this.closed = true
    this.waiting.clear()
    for (const folder of [...this.watchers.keys()]) this.drop(folder)
  }

  /**
   * Watches `folder` and all below it, and says whether anything was in it. The watch comes before
   * the look inside, so what is written meanwhile is either found or told.
   */
  private async follow(folder: string): Promise<boolean> {
    const watcher = this.closed ? null : this.start(folder)
    if (!watcher) return false
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
      if (isGone(error)) return null
      throw error
    })
    if (entries === null) {
      if (this.watchers.get(folder) === watcher) this.drop(folder)
      return false
    }
    for (const entry of entries) {
      if (entry.isDirectory()) await this.follow(path.join(folder, entry.name))
    }
    return entries.length > 0
  }

  /** Watches one folder, in the place of a watch it had; null when it is not there. */
  private start(folder: string): FSWatcher | null {
    this.drop(folder)
    if (this.watchers.size >= this.options.max) {
      throw tooMany(this.options.max)
    }
    let watcher: FSWatcher
    try {
      watcher = this.options.watch(
        folder,
        { recursive: false, persistent: false },
        (event, filename) => {
          if (this.closed || this.watchers.get(folder) !== watcher) return
          const name = filename === null ? null : filename.toString()
          if (name?.endsWith('.lock') || name === '.DS_Store') return
          this.options.onChange()
          // Only what comes or goes can be a folder.
          if (event !== 'change' || !name) this.later(folder, name || null)
        },
      )
    } catch (error) {
      if (isGone(error)) return null
      throw error
    }
    this.watchers.set(folder, watcher)
    watcher.on('error', (error) => {
      if (this.closed || this.watchers.get(folder) !== watcher) return
      if (!isGone(error)) {
        this.fail(error)
        return
      }
      this.drop(folder)
      this.options.onChange()
      // It may be there again already.
      this.look(folder)
    })
    return watcher
  }

  /** Ends the watches of `folder` and of all below it. */
  private drop(folder: string): void {
    const below = folder + path.sep
    for (const [at, watcher] of this.watchers) {
      if (at !== folder && !at.startsWith(below)) continue
      this.watchers.delete(at)
      try {
        watcher.close()
      } catch {
        // It ended by itself.
      }
    }
  }

  private later(folder: string, name: string | null): void {
    if (this.closed) return
    const names = this.waiting.get(folder)
    if (name === null) this.waiting.set(folder, null)
    else if (names) names.add(name)
    else if (names === undefined) this.waiting.set(folder, new Set([name]))
    if (!this.looking) void this.lookAll()
  }

  private async lookAll(): Promise<void> {
    this.looking = true
    try {
      while (!this.closed) {
        const [next] = this.waiting
        if (!next) break
        const [folder, names] = next
        this.waiting.delete(folder)
        await this.lookInto(folder, names)
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    } finally {
      this.looking = false
    }
  }

  private async lookInto(folder: string, names: ReadonlySet<string> | null): Promise<void> {
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
      if (isGone(error)) return []
      throw error
    })
    const folders = new Set(
      entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(folder, entry.name)),
    )
    // The folder above a root holds more than refs.
    const { roots } = this.options
    const ours = (at: string): boolean => this.watchers.has(folder) || roots.includes(at)
    for (const at of [...this.watchers.keys()]) {
      if (path.dirname(at) === folder && ours(at) && !folders.has(at)) this.drop(at)
    }
    for (const at of folders) {
      if (this.closed) return
      if (!ours(at)) continue
      // One that an event was about may be a new folder in the place of the one watched.
      const told = names === null || names.has(path.basename(at))
      if (!told && this.watchers.has(at)) continue
      if (await this.follow(at)) this.options.onChange()
    }
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.close()
    this.options.onError(error)
  }
}

export function tooMany(max: number): Error {
  return new Error(`More than ${max} folders of refs to watch`)
}

export function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}
