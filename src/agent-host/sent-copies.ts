// The copies of attachments that links sent to an agent point to, in attachments/sent/, named by
// SHA-256 and extension, so sessions that sent the same file share one. A copy stays as long as a
// session refers to it and goes with the last one that does; one that none refers to goes a while
// after it was last sent. When what refers to them cannot be told, all stay.

import { mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { mapLimit } from './map-limit'
import type { LoadStatus, LogFn } from './storage'
import { notifyStorageWrite } from './storage'
import type { SentRefsPage } from './threads/sent-refs'

/** Once the host is up, so the sweep never slows a start. */
const SWEEP_DELAY_MS = 30_000
const STAT_LIMIT = 8
const COPY_NAME = /^([0-9a-f]{64})(?:\.[a-z0-9]+)?$/

/** What the sessions hold beside their stored threads. */
export interface SessionSentRefs {
  /** How the session list was read; the messages kept for a composer count with it. */
  status: LoadStatus
  /** Named by what is not stored yet: threads in memory, queued and returned messages. */
  hashes: ReadonlySet<string>
  /** The sessions whose messages only a stored thread can tell. */
  stored: ReadonlySet<string>
}

export interface SentRefSources {
  threads: { sentRefs(after: string | null): Promise<SentRefsPage> } | null
  sessions: () => SessionSentRefs
}

export interface SentCopiesOptions {
  dir: string
  maxAgeMs: number
  log: LogFn
  now: () => number
  /** The copies that drafts point to, as after an edit of a sent message. */
  drafts: () => ReadonlySet<string>
}

export class SentCopies {
  private sources: SentRefSources | null = null
  /** Who sent each copy since the host started; null for a workflow task. */
  private readonly sentTo = new Map<string, Set<string | null>>()
  private readonly locks = new Map<string, Promise<void>>()
  /** Named by a deleted session, and not looked at yet. */
  private leaving = new Set<string>()
  private work: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly options: SentCopiesOptions) {}

  use(sources: SentRefSources): void {
    this.sources = sources
  }

  /** Removes the old copies nothing refers to, once, a while from now. */
  start(delayMs = SWEEP_DELAY_MS): void {
    this.timer ??= setTimeout(() => void this.sweep(), delayMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.sources = null
  }

  /** Writes a copy that `sessionId` sends, and returns its path. */
  async write(name: string, data: Uint8Array, sessionId: string | null): Promise<string> {
    const { dir, now } = this.options
    const file = path.join(dir, name)
    const hash = hashOf(name)
    // Before the bytes are there: the message that names them is stored only later.
    if (hash) {
      const senders = this.sentTo.get(hash) ?? new Set()
      this.sentTo.set(hash, senders.add(sessionId))
    }
    await this.locked(hash ?? name, async () => {
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(file, data, { mode: 0o600 })
        notifyStorageWrite(file, true)
      } catch (error) {
        notifyStorageWrite(file, false, error)
        throw error
      }
      const at = new Date(now())
      await utimes(file, at, at)
    })
    return file
  }

  /** The sessions are deleted, and their threads, which named `hashes`, with them. */
  sessionsRemoved(sessionIds: readonly string[], hashes: readonly string[]): Promise<void> {
    for (const hash of hashes) this.leaving.add(hash)
    for (const [hash, senders] of this.sentTo) {
      for (const sessionId of sessionIds) if (senders.delete(sessionId)) this.leaving.add(hash)
      if (senders.size === 0) this.sentTo.delete(hash)
    }
    return this.leaving.size === 0 ? this.work : this.enqueue(() => this.removeLeaving())
  }

  sweep(): Promise<void> {
    return this.enqueue(async () => {
      const cutoff = this.options.now() - this.options.maxAgeMs
      const old = (
        await mapLimit(await this.names(), STAT_LIMIT, async (name) =>
          (await this.sentBefore(name, cutoff)) ? [name] : [],
        )
      ).flat()
      if (old.length === 0) return
      const refs = await this.references()
      // A list that is not there says nothing of the sessions these were sent in.
      if (!refs || refs.status === 'missing') return
      await this.remove(old, refs.hashes, cutoff)
    })
  }

  private async removeLeaving(): Promise<void> {
    // Several deletions in a row are one look at the threads.
    const leaving = this.leaving
    if (leaving.size === 0) return
    this.leaving = new Set()
    const names = (await this.names()).filter((name) => leaving.has(hashOf(name)!))
    if (names.length === 0) return
    const refs = await this.references()
    if (refs) await this.remove(names, refs.hashes, null)
  }

  private async remove(
    names: readonly string[],
    held: ReadonlySet<string>,
    cutoff: number | null,
  ): Promise<void> {
    for (const name of names) {
      const hash = hashOf(name)!
      if (held.has(hash)) continue
      await this.locked(hash, async () => {
        // Sent again meanwhile.
        if (this.sentTo.has(hash)) return
        if (cutoff !== null && !(await this.sentBefore(name, cutoff))) return
        const file = path.join(this.options.dir, name)
        await rm(file, { force: true }).catch((error: unknown) =>
          this.options.log('warn', `Could not remove ${file}: ${(error as Error).message}`),
        )
      })
    }
  }

  /** Every copy something refers to, or null when that cannot be told. */
  private async references(): Promise<{ hashes: Set<string>; status: LoadStatus } | null> {
    const sources = this.sources
    if (!sources?.threads) return null
    try {
      // Around the read of the stored threads: a thread may be stored and leave memory during it,
      // and a fork may join.
      const before = sources.sessions()
      if (before.status === 'corrupt' || before.status === 'newer') return null
      const hashes = new Set(before.hashes)
      const stored = new Set<string>()
      let after: string | null = null
      do {
        const page: SentRefsPage = await sources.threads.sentRefs(after)
        for (const hash of page.hashes) hashes.add(hash)
        for (const sessionId of page.sessionIds) stored.add(sessionId)
        after = page.after
      } while (after !== null)
      const now = sources.sessions()
      // Its thread is gone, as after the database was damaged, but the session is still there.
      for (const sessionId of before.stored) {
        if (!stored.has(sessionId) && now.stored.has(sessionId)) return null
      }
      for (const hash of now.hashes) hashes.add(hash)
      for (const hash of this.options.drafts()) hashes.add(hash)
      return { hashes, status: before.status }
    } catch (error) {
      this.options.log(
        'warn',
        `Sent files stay, since their sessions could not be read: ${(error as Error).message}`,
      )
      return null
    }
  }

  private enqueue(run: () => Promise<void>): Promise<void> {
    this.work = this.work.then(run).catch((error: unknown) => {
      this.options.log('warn', `Could not clear sent files: ${(error as Error).message}`)
    })
    return this.work
  }

  private async names(): Promise<string[]> {
    const entries = await readdir(this.options.dir, { withFileTypes: true }).catch(() => [])
    return entries.filter((e) => e.isFile() && hashOf(e.name) !== null).map((e) => e.name)
  }

  private sentBefore(name: string, cutoff: number): Promise<boolean> {
    return stat(path.join(this.options.dir, name)).then(
      (info) => info.mtimeMs < cutoff,
      () => false,
    )
  }

  private async locked(key: string, run: () => Promise<void>): Promise<void> {
    const turn = (this.locks.get(key) ?? Promise.resolve()).then(run)
    const settled = turn.catch(() => {})
    this.locks.set(key, settled)
    try {
      await turn
    } finally {
      if (this.locks.get(key) === settled) this.locks.delete(key)
    }
  }
}

function hashOf(name: string): string | null {
  return COPY_NAME.exec(name)?.[1] ?? null
}
