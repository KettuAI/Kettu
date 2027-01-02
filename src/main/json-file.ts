import { readFile, rename } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { replaceFile, replaceFileIfChanged } from './atomic-write'
import type { Logger } from './log'

export type JsonReadResult =
  | { kind: 'missing' }
  | { kind: 'ok'; value: unknown }
  /** It was read and is not JSON. */
  | { kind: 'unreadable'; reason: string }
  /** It is there but could not be read, which says nothing of what it holds: never replace it. */
  | { kind: 'failed'; reason: string }

/** The waits between tries of a read that fails, about a second in all. */
const READ_RETRY_MS = [50, 100, 150, 300, 400]

/** Says a file could not be read, to those that cannot go on without what it holds. */
export class UnreadFileError extends Error {
  constructor(path: string, reason: string) {
    super(`Could not read ${path}: ${reason}`)
    this.name = 'UnreadFileError'
  }
}

/** Strips a single leading UTF-8 BOM (U+FEFF) written by editors such as Windows Notepad. */
export function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Reads and parses a JSON file. A missing file is not an error; a malformed one is reported. A
 * read that fails, as while another program holds the file, is tried again for about a second.
 */
export async function readJsonFile(path: string): Promise<JsonReadResult> {
  let text: string
  for (let attempt = 0; ; attempt++) {
    try {
      text = await readFile(path, 'utf8')
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
      const wait = READ_RETRY_MS[attempt]
      if (wait === undefined) return { kind: 'failed', reason: (error as Error).message }
      await sleep(wait)
    }
  }
  try {
    return { kind: 'ok', value: JSON.parse(stripUtf8Bom(text)) as unknown }
  } catch (error) {
    return { kind: 'unreadable', reason: `Invalid JSON: ${(error as Error).message}` }
  }
}

/** Moves a file that failed to parse or validate aside, as `<name>.corrupt-<timestamp>.json`. */
export async function quarantineFile(path: string, now = Date.now()): Promise<string> {
  const extension = extname(path)
  const target = join(dirname(path), `${basename(path, extension)}.corrupt-${now}${extension}`)
  await rename(path, target)
  return target
}

const RENAME_RETRIES = 5

/**
 * Writes through a temporary file of its own, fsync and rename, so a crash mid-write keeps the
 * previous file. Writes of one file take turns. With `mode`, as 0o600 for a file only the user may
 * read, the file has it before any data does.
 */
export function writeFileAtomic(path: string, data: string, mode?: number): Promise<void> {
  return replaceFile(path, data, renameWithRetry, mode)
}

/** A save that changes nothing leaves the file alone, and counts as one that reached the disk. */
const writeStateFile = (path: string, data: string): Promise<void> =>
  replaceFileIfChanged(path, data, renameWithRetry)

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      // Windows refuses the rename while a scanner or indexer briefly holds the target open.
      const code = (error as NodeJS.ErrnoException).code
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!transient || attempt >= RENAME_RETRIES) throw error
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
    }
  }
}

const MAX_RETRY_MS = 60_000
const DEFAULT_FLUSH_RETRY_DELAY_MS = 100

export interface JsonFileFlushOptions {
  /** Additional attempts after an initial write failure before rejecting (default `0`). */
  retries?: number
  /** Base wait in milliseconds before retrying a failed flush (default `100`, doubles each retry). */
  retryDelayMs?: number
  /** Optional wall-clock budget in milliseconds for flush retries; stops retrying once elapsed. */
  timeoutMs?: number
}

/** Bounded retry budget used when flushing persisted stores during app or daemon shutdown. */
export const EXIT_FLUSH_OPTIONS: Readonly<JsonFileFlushOptions> = {
  retries: 3,
  retryDelayMs: 100,
  timeoutMs: 1_500,
}

export interface ExitFlushTarget {
  name: string
  flush: () => Promise<void>
}

/**
 * Runs every shutdown flush to completion so one failing store never cuts short another store's
 * write, logs each failure explicitly, and rejects with an `AggregateError` when any target
 * failed to persist.
 */
export async function flushBeforeExit(
  targets: readonly ExitFlushTarget[],
  log: Logger,
): Promise<void> {
  const results = await Promise.allSettled(
    targets.map((target) => Promise.resolve().then(() => target.flush())),
  )
  const failed: Array<{ name: string; reason: unknown }> = []
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      const name = targets[index]!.name
      log.error(`Could not flush ${name} before exit`, result.reason)
      failed.push({ name, reason: result.reason })
    }
  }
  if (failed.length > 0) {
    const names = failed.map((entry) => entry.name).join(', ')
    throw new AggregateError(
      failed.map((entry) => entry.reason),
      `Could not flush state before exit: ${names}`,
    )
  }
}

type WriteOutcome =
  { ok: true; generation: number } | { ok: false; generation: number; error: unknown }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Debounces writes of one JSON file and serializes them, so only the latest value lands. A write
 * that fails is kept and tried again, each wait twice the last, until it lands or a newer value
 * replaces it.
 */
export class JsonFileWriter {
  private pending: { value: unknown; generation: number } | null = null
  private generation = 0
  private persistedGeneration = 0
  private timer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private failures = 0
  private running: Promise<WriteOutcome> | null = null
  private held = false

  constructor(
    private readonly path: string,
    private readonly log: Logger,
    private readonly delayMs = 500,
    private readonly retryMs = 5_000,
    private readonly writeFile: (path: string, data: string) => Promise<void> = writeStateFile,
  ) {}

  /** True while a scheduled or failed value has not yet been confirmed on disk. */
  get hasPending(): boolean {
    return this.pending !== null || this.running !== null
  }

  /** Saves nothing from now on, as the file holds what could not be read. */
  hold(): void {
    this.held = true
  }

  release(): void {
    this.held = false
  }

  schedule(value: unknown): void {
    if (this.held) return
    this.generation++
    this.pending = { value, generation: this.generation }
    if (this.timer) clearTimeout(this.timer)
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.timer = setTimeout(() => {
      this.timer = null
      void this.drain()
    }, this.delayMs)
  }

  /**
   * Writes any pending value at once and resolves only when nothing is left to write.
   * Rejects with the write error if the latest value fails to persist (after any bounded retries
   * configured in `options`), while keeping the pending value queued for background retry.
   */
  async flush(options: JsonFileFlushOptions = {}): Promise<void> {
    const maxRetries = Math.max(0, options.retries ?? 0)
    const baseRetryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_FLUSH_RETRY_DELAY_MS)
    const deadline =
      options.timeoutMs !== undefined ? Date.now() + Math.max(0, options.timeoutMs) : null
    let retriesUsed = 0

    for (;;) {
      if (this.timer) {
        clearTimeout(this.timer)
        this.timer = null
      }
      let outcome: WriteOutcome
      if (this.running) {
        outcome = await this.running
      } else {
        const entry = this.pending
        if (!entry) return
        this.pending = null
        if (this.retryTimer) {
          clearTimeout(this.retryTimer)
          this.retryTimer = null
        }
        outcome = await this.startWrite(entry)
      }
      if (!outcome.ok && outcome.generation === this.generation) {
        if (this.pending === null || retriesUsed >= maxRetries) {
          throw outcome.error
        }
        const delay = baseRetryDelayMs * 2 ** retriesUsed
        const remaining = deadline !== null ? deadline - Date.now() : null
        if (remaining !== null && remaining <= 0) {
          throw outcome.error
        }
        retriesUsed++
        if (this.retryTimer) {
          clearTimeout(this.retryTimer)
          this.retryTimer = null
        }
        const waitMs = remaining !== null ? Math.min(delay, remaining) : delay
        if (waitMs > 0) await sleep(waitMs)
      }
    }
  }

  private async drain(): Promise<void> {
    while (this.running) await this.running
    const entry = this.pending
    if (!entry) return
    this.pending = null
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    await this.startWrite(entry)
    if (this.pending && !this.timer && !this.retryTimer) await this.drain()
  }

  private startWrite(entry: { value: unknown; generation: number }): Promise<WriteOutcome> {
    let payload: string
    try {
      payload = `${JSON.stringify(entry.value, null, 2)}\n`
    } catch (error) {
      this.log.error(`Could not write ${this.path}`, error)
      return Promise.resolve({ ok: false, generation: entry.generation, error })
    }
    const run = Promise.resolve()
      .then(() => this.writeFile(this.path, payload))
      .then(
        (): WriteOutcome => {
          if (entry.generation > this.persistedGeneration) {
            this.persistedGeneration = entry.generation
          }
          this.failures = 0
          if (this.pending && this.pending.generation <= this.persistedGeneration) {
            this.pending = null
          }
          if (this.retryTimer && !this.pending) {
            clearTimeout(this.retryTimer)
            this.retryTimer = null
          }
          return { ok: true, generation: entry.generation }
        },
        (error: unknown): WriteOutcome => {
          this.log.error(`Could not write ${this.path}`, error)
          const nonRetryable =
            typeof error === 'object' &&
            error !== null &&
            (error as { retryable?: unknown }).retryable === false
          // Kept for the next try, unless a later value replaced it or the error is non-retryable.
          if (
            !nonRetryable &&
            entry.generation === this.generation &&
            entry.generation > this.persistedGeneration
          ) {
            this.pending ??= entry
            this.retryLater()
          }
          return { ok: false, generation: entry.generation, error }
        },
      )
      .finally(() => {
        if (this.running === run) this.running = null
      })
    this.running = run
    return run
  }

  private retryLater(): void {
    if (this.timer || this.retryTimer) return
    const delay = Math.min(this.retryMs * 2 ** this.failures, MAX_RETRY_MS)
    this.failures++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.drain()
    }, delay)
    this.retryTimer.unref?.()
  }
}
