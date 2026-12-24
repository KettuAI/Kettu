// Looks now and then whether the refs or the state of a repository changed, for when its folders
// cannot be watched. Git writes a ref by renaming a file into its folder, which gives the folder a
// new time, so only the folders are looked at and never the refs in them.

import type { BigIntStats } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

const POLL_MS = 5_000
/** The wait is at least this many times what the last look took. */
const REST = 20
const AT_ONCE = 32
/** Changes this close to a look can have the time of the ones before it. */
const FINE_MS = 50
const COARSE_MS = 2_000
const SECOND_NS = 1_000_000_000n

export interface RefPollOptions {
  /** Folders of refs, each of which may be missing. */
  roots: readonly string[]
  /** Single files and folders. */
  files: readonly string[]
  everyMs?: number
  /** `files` are the ones that changed. */
  onChange(change: { refs: boolean; files: readonly string[] }): void
}

interface Seen {
  stamp: string
  /** Whether a later change would certainly show. */
  sure: boolean
}

export class RefPoll {
  private readonly seen = new Map<string, Seen>()
  private folders = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<void> = Promise.resolve()
  private closed = false

  constructor(private readonly options: RefPollOptions) {}

  /** How many folders of refs there are. */
  get size(): number {
    return this.folders.size
  }

  /** Notes how everything is now, and looks again from then on. */
  async start(): Promise<void> {
    await this.look(false)
    this.next(0)
  }

  /** Looks once more, now. */
  async now(): Promise<void> {
    await this.look(true)
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
  }

  private next(tookMs: number): void {
    if (this.closed) return
    this.timer = setTimeout(
      () => {
        const from = performance.now()
        void this.look(true).then(() => this.next(performance.now() - from))
      },
      Math.max(this.options.everyMs ?? POLL_MS, tookMs * REST),
    )
    this.timer.unref()
  }

  private look(tell: boolean): Promise<void> {
    this.running = this.running.then(() => this.compare(tell))
    return this.running
  }

  private async compare(tell: boolean): Promise<void> {
    if (this.closed) return
    const files = await this.changed(this.options.files)
    let refs = false
    const found = new Set<string>()
    let folders: readonly string[] = [...new Set([...this.options.roots, ...this.folders])]
    while (folders.length > 0 && !this.closed) {
      const changed = await this.changed(folders)
      if (changed.length > 0) refs = true
      for (const folder of folders) {
        if (this.seen.get(folder)?.stamp) found.add(folder)
        else if (!this.options.roots.includes(folder)) this.seen.delete(folder)
      }
      const below = await inParts(changed, foldersIn)
      folders = [...new Set(below.flat())].filter(
        (folder) => !this.folders.has(folder) && !found.has(folder),
      )
    }
    this.folders = found
    if (tell && !this.closed && (refs || files.length > 0)) this.options.onChange({ refs, files })
  }

  private async changed(paths: readonly string[]): Promise<string[]> {
    const told = await inParts(paths, async (at) => {
      const now = await stampOf(at)
      const before = this.seen.get(at)
      if (before?.stamp !== now.stamp) {
        this.seen.set(at, now)
        return true
      }
      // Told once more, and only once: a drive's clock can be ahead of this one for good.
      if (before.sure) return false
      before.sure = true
      return true
    })
    return paths.filter((_, i) => told[i])
  }
}

async function stampOf(at: string): Promise<Seen> {
  let info: BigIntStats
  try {
    info = await stat(at, { bigint: true })
  } catch {
    return { stamp: '', sure: true }
  }
  const { dev, ino, size, mtimeNs, ctimeNs } = info
  const coarse = mtimeNs % SECOND_NS === 0n && ctimeNs % SECOND_NS === 0n
  const age = Date.now() - Number((mtimeNs > ctimeNs ? mtimeNs : ctimeNs) / 1_000_000n)
  return {
    stamp: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`,
    sure: age > (coarse ? COARSE_MS : FINE_MS),
  }
}

async function foldersIn(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(folder, entry.name))
}

/** Asks for a few at a time, so the look leaves the disk to others. */
async function inParts<T>(
  items: readonly string[],
  ask: (item: string) => Promise<T>,
): Promise<T[]> {
  const all: T[] = []
  for (let i = 0; i < items.length; i += AT_ONCE) {
    all.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(ask))))
  }
  return all
}
