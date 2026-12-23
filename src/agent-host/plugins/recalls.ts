// The recalls of malicious plugins on this host: the last good list, kept on disk for when the
// Marketplace cannot be reached, and when it is asked for again. What the list names is found here;
// the request says nothing of what is installed.

import path from 'node:path'
import type { MarketRecalls } from '@shared/market-publish'
import type { PluginRecallList } from '@shared/plugin-recalls'
import { JsonFile, type LogFn } from '../storage'
import { readRecallList } from './recall-match'

export const RECALLS_EVERY_MS = 60 * 60_000
/** After an attempt that did not reach the Marketplace, as when a laptop wakes up offline. */
export const RECALLS_RETRY_MS = 5 * 60_000
/** Before an install or a turn-on a list this young is new enough. */
const FRESH_MS = 60_000
/** How long an install or a turn-on waits for the list before the last one decides. */
export const RECALLS_WAIT_MS = 3_000

export interface RecallsFile {
  version: 1
  etag: string | null
  list: PluginRecallList | null
}

export function emptyRecallsFile(): RecallsFile {
  return { version: 1, etag: null, list: null }
}

export function parseRecallsFile(data: Record<string, unknown>): RecallsFile {
  const list = readRecallList(data.list)
  const etag = typeof data.etag === 'string' && list ? data.etag : null
  return { version: 1, etag, list }
}

export function recallsPath(userDataPath: string): string {
  return path.join(userDataPath, 'state', 'plugin-recalls.json')
}

export function recallsFile(userDataPath: string, log: LogFn): JsonFile<RecallsFile> {
  return new JsonFile<RecallsFile>({
    file: recallsPath(userDataPath),
    version: 1,
    migrations: {},
    parse: parseRecallsFile,
    empty: emptyRecallsFile,
    compact: true,
    log,
  })
}

export interface RecallsDeps {
  file: Pick<JsonFile<RecallsFile>, 'load' | 'save' | 'flush'>
  /** Asks the Marketplace, unless the list is still the one `etag` names. */
  fetch(etag: string | null): Promise<MarketRecalls>
  /** Whether the Marketplace may be asked: not in Local mode with the catalog off. */
  allowed(): boolean
  /**
   * Holds the list against what is installed, after every answer: what could not be stopped the
   * last time is tried again. Not waited for, since an install waits for `fresh` in the same queue.
   */
  apply(list: PluginRecallList): void
  log: LogFn
  now?: () => number
}

export class PluginRecalls {
  private data: RecallsFile = emptyRecallsFile()
  private reading: Promise<void> | null = null
  private loading: Promise<void> | null = null
  private asking: Promise<boolean> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private askedAt = -Infinity
  /** When a wait for the list last ran out. */
  private waitedAt = -Infinity
  private failure = ''
  private stopped = false
  private readonly now: () => number

  constructor(private readonly deps: RecallsDeps) {
    this.now = deps.now ?? Date.now
  }

  /** The last good list; null until one was read, which is not the same as an empty one. */
  list(): PluginRecallList | null {
    return this.data.list
  }

  /** Reads the kept list, asks for a newer one and goes on asking every hour. */
  start(): void {
    this.stopped = false
    void this.refresh()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  /** Asks now, and plans the next time. */
  async refresh(): Promise<void> {
    await this.load()
    const reached = await this.ask()
    if (this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(
      () => void this.refresh(),
      reached ? RECALLS_EVERY_MS : RECALLS_RETRY_MS,
    )
    this.timer.unref?.()
  }

  /** Before a plugin is installed or turned on: the latest list, or the last one after a moment. */
  async fresh(): Promise<void> {
    await this.load()
    const since = this.now() - Math.max(this.askedAt, this.waitedAt)
    if (since < FRESH_MS || !this.deps.allowed()) return
    let limit: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.ask(),
      new Promise<void>((resolve) => {
        limit = setTimeout(() => {
          // The next step of the same install does not wait for the same slow answer again.
          this.waitedAt = this.now()
          resolve()
        }, RECALLS_WAIT_MS)
      }),
    ])
    clearTimeout(limit)
  }

  /**
   * Reads the kept list without applying it, for what has to know it before the first plugin
   * starts. One that cannot be read counts as none.
   */
  read(): Promise<void> {
    this.reading ??= this.deps.file
      .load()
      .catch((error: unknown) => {
        this.deps.log('warn', `Could not read the kept recalls: ${(error as Error).message}`)
        return emptyRecallsFile()
      })
      .then((data) => {
        this.data = data
      })
    return this.reading
  }

  private load(): Promise<void> {
    this.loading ??= this.read().then(() => {
      if (this.data.list) this.deps.apply(this.data.list)
    })
    return this.loading
  }

  /** Whether the Marketplace answered, or must not be asked; one request at a time. */
  private ask(): Promise<boolean> {
    if (!this.deps.allowed()) return Promise.resolve(true)
    this.asking ??= this.request().finally(() => {
      this.asking = null
    })
    return this.asking
  }

  private async request(): Promise<boolean> {
    try {
      const answer = await this.deps.fetch(this.data.etag)
      this.askedAt = this.now()
      if (answer.changed) {
        const list = readRecallList(answer.list, this.data.list)
        if (!list) throw new Error('the answer is not a list of recalls')
        this.data = { version: 1, etag: answer.etag, list }
        this.deps.file.save(this.data)
      }
      this.failure = ''
      if (this.data.list) this.deps.apply(this.data.list)
      return true
    } catch (error) {
      const message = (error as Error).message
      // Once for each reason: an hour offline is no news in the log.
      if (message !== this.failure) {
        this.deps.log('info', `The plugin recalls stay as they were: ${message}`)
      }
      this.failure = message
      const { failure } = error as { failure?: { status: number | null } }
      return typeof failure?.status === 'number'
    }
  }
}
