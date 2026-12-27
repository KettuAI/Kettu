// Archiving, restoring and deleting a thread in Codex. "Not found" is no answer by itself: Codex
// says it of a thread it is still unloading too, so where the thread is decides.

import { stat } from 'node:fs/promises'
import { AgentRequestError, type UpstreamSync } from '../connection'
import { t } from '../i18n'
import { findCodexRollout } from '../model-requests/codex'
import type { ThreadReadResponse, ThreadResponse } from './protocol'

export const METHOD_NOT_FOUND = -32601
// A thread Kettu let go of a moment ago and app-server still unloads, until `thread/closed`.
export const CLOSING = /is closing; retry/i
export const CLOSING_WAIT_MS = 10_000
// `thread/closed` can come before the refusal, so it is not waited for alone.
export const CLOSING_RETRY_MS = 200
export const NOT_ARCHIVED = /not archived|already unarchived/i
const ALREADY_ARCHIVED = /already archived/i
const THREAD_ARCHIVED =
  /(?:\b(?:session|thread)\b[^.\n]{0,128}\bis\s+(?:already\s+)?archived\b|\bcannot\s+resume\s+(?:an?\s+)?archived\s+(?:session|thread)\b)/i
const UNSUPPORTED_RPC_METHOD =
  /\bmethod not found\b|\bunknown method\b|\bunhandled method\b|\bnot supported(?:\s+yet)?\b|\bunsupported\b|\bnot implemented\b/i

const NO_ROLLOUT = /no rollout found/i
const THREAD_NOT_FOUND =
  /no rollout found|thread not loaded|unknown thread|\bthread\s+(?:\S+\s+)?not found/i
/** How long to wait before each new try at a thread Codex has but did not find. */
const RETRY_WAITS_MS = [300, 1_000, 2_000]
/** The same for a thread that is nowhere, which waiting rarely brings back. */
const MISSING_WAIT_MS = 200
const RETRIES_WITHIN_MS = 5_000

export function isClosingError(error: unknown): boolean {
  return error instanceof AgentRequestError && CLOSING.test(error.message)
}

export function isArchivedThreadError(error: unknown): boolean {
  return (
    error instanceof AgentRequestError &&
    error.kind === 'agent_error' &&
    !NOT_ARCHIVED.test(error.message) &&
    THREAD_ARCHIVED.test(error.message)
  )
}

export function isUnsupportedRpcError(error: unknown): boolean {
  return (
    error instanceof AgentRequestError &&
    error.kind === 'agent_error' &&
    (error.code === METHOD_NOT_FOUND || UNSUPPORTED_RPC_METHOD.test(error.message))
  )
}

type LifecycleMethod = 'thread/archive' | 'thread/unarchive' | 'thread/delete'
type ThreadPlace = 'active' | 'archived' | 'missing' | 'unknown'

export interface ThreadLifecycleHost {
  readonly isClosed: boolean
  call<T>(method: string, params?: unknown): Promise<T>
  /** Settles when Codex says it closed the thread, after `ms`, or when `signal` aborts. */
  closedOrAfter(threadId: string, ms: number, signal?: AbortSignal): Promise<void>
  noteHeld?(threadId: string, error: unknown): void
  codexHome(): string | null
  log(message: string): void
}

const placeOf = (file: string): ThreadPlace =>
  file.split(/[\\/]/).includes('archived_sessions') ? 'archived' : 'active'

/** What `work` gives, or null when it fails or `until` passes first. */
async function within<T>(until: number, work: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, until - Date.now()))
  })
  try {
    return await Promise.race([work.catch(() => null), late])
  } finally {
    clearTimeout(timer)
  }
}

export class ThreadLifecycle {
  /** What this Codex process refused as unknown, skipped from then on. */
  private readonly unsupported = new Set<LifecycleMethod>()

  constructor(private readonly host: ThreadLifecycleHost) {}

  get unarchiveUnsupported(): boolean {
    return this.unsupported.has('thread/unarchive')
  }

  /** Whether `error` says Codex has no such method, which is remembered. */
  noteUnsupported(method: LifecycleMethod, error: unknown): boolean {
    if (!isUnsupportedRpcError(error)) return false
    this.unsupported.add(method)
    this.host.log(`Codex does not support ${method}: ${(error as Error).message}`)
    return true
  }

  /** Runs a thread-scoped operation, waiting for `thread/closed` and retrying while closing. */
  async run<T>(
    threadId: string,
    fn: () => Promise<T>,
    options?: {
      until?: number
      signal?: AbortSignal
      shouldRetry?: () => boolean
      beforeRetry?: () => Promise<void>
    },
  ): Promise<T> {
    const until = options?.until ?? Date.now() + CLOSING_WAIT_MS
    for (;;) {
      options?.signal?.throwIfAborted()
      try {
        return await fn()
      } catch (error) {
        if (
          !isClosingError(error) ||
          this.host.isClosed ||
          options?.signal?.aborted ||
          options?.shouldRetry?.() === false ||
          Date.now() >= until
        ) {
          throw error
        }
        await this.host.closedOrAfter(threadId, CLOSING_RETRY_MS, options?.signal)
        options?.signal?.throwIfAborted()
        if (this.host.isClosed || options?.shouldRetry?.() === false) throw error
        if (options?.beforeRetry) {
          await options.beforeRetry()
          options?.signal?.throwIfAborted()
          if (this.host.isClosed || options?.shouldRetry?.() === false) throw error
        }
      }
    }
  }

  /**
   * `thread/resume`, retrying once via `thread/unarchive` if Codex reports the thread is still
   * archived, and retrying while app-server finishes closing the thread for up to `CLOSING_WAIT_MS`.
   */
  async resume(
    params: { threadId: string } & Record<string, unknown>,
    until = Date.now() + CLOSING_WAIT_MS,
    signal?: AbortSignal,
  ): Promise<ThreadResponse> {
    let unarchiveAttempted = false
    for (;;) {
      signal?.throwIfAborted()
      try {
        return await this.host.call<ThreadResponse>('thread/resume', params)
      } catch (error) {
        this.host.noteHeld?.(params.threadId, error)
        if (
          !unarchiveAttempted &&
          !this.host.isClosed &&
          !signal?.aborted &&
          !this.unarchiveUnsupported &&
          isArchivedThreadError(error)
        ) {
          unarchiveAttempted = true
          this.host.log(
            `Codex thread/resume reported archived thread ${params.threadId}; unarchiving and retrying once`,
          )
          try {
            await this.call('thread/unarchive', params.threadId, undefined, until, signal)
          } catch (unarchiveError) {
            if (this.noteUnsupported('thread/unarchive', unarchiveError)) throw error
            if (!(
              unarchiveError instanceof AgentRequestError &&
              NOT_ARCHIVED.test(unarchiveError.message)
            )) {
              this.host.log(
                `Codex thread/unarchive retry failed for ${params.threadId}: ${(unarchiveError as Error).message}`,
              )
              throw unarchiveError
            }
          }
          continue
        }
        if (
          !isClosingError(error) ||
          this.host.isClosed ||
          signal?.aborted ||
          Date.now() >= until
        ) {
          throw error
        }
        await this.host.closedOrAfter(params.threadId, CLOSING_RETRY_MS, signal)
      }
    }
  }

  /** Asks Codex once, retrying only while it finishes closing the thread. */
  call<T>(
    method: string,
    threadId: string,
    extra?: Record<string, unknown>,
    until = Date.now() + CLOSING_WAIT_MS,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.run(
      threadId,
      () => this.host.call<T>(method, extra ? { threadId, ...extra } : { threadId }),
      { until, signal },
    )
  }

  async archive(threadId: string): Promise<UpstreamSync> {
    return this.toggle('thread/archive', threadId, ALREADY_ARCHIVED)
  }

  async unarchive(threadId: string): Promise<UpstreamSync> {
    return this.toggle('thread/unarchive', threadId, NOT_ARCHIVED)
  }

  async delete(threadId: string): Promise<UpstreamSync> {
    return this.settle('thread/delete', threadId)
  }

  private async toggle(
    method: LifecycleMethod,
    threadId: string,
    already: RegExp,
  ): Promise<UpstreamSync> {
    if (this.unsupported.has(method)) return
    try {
      return await this.settle(method, threadId)
    } catch (error) {
      if (this.noteUnsupported(method, error)) return
      if (error instanceof AgentRequestError && already.test(error.message)) return
      throw error
    }
  }

  /**
   * Runs `method`. When Codex does not find the thread, a thread already where it should be is
   * done; any other is tried again, loaded anew when Codex has it unarchived. One that stays
   * unfound is `missing` only when no rollout of it is left, and an error otherwise.
   */
  private async settle(method: LifecycleMethod, threadId: string): Promise<UpstreamSync> {
    let refused = await this.attempt(method, threadId)
    if (!refused) return
    const until = Date.now() + RETRIES_WITHIN_MS
    let loaded = false
    for (let tries = 0; ; tries++) {
      const place = await this.place(threadId, until)
      if (method === 'thread/archive' && place === 'archived') return
      if (method === 'thread/unarchive' && place === 'active') return
      const gone = place === 'missing' || (place === 'unknown' && NO_ROLLOUT.test(refused.message))
      const wait = gone ? MISSING_WAIT_MS : RETRY_WAITS_MS[tries]
      const spent =
        tries >= RETRY_WAITS_MS.length || wait === undefined || Date.now() + wait >= until
      if (spent || this.host.isClosed) {
        // Nothing listens to a thread loaded only for this.
        if (loaded && !this.host.isClosed) {
          void this.host.call('thread/unsubscribe', { threadId }).catch(() => {})
        }
        this.host.log(
          `Codex ${method} did not find thread ${threadId} (${place}, ${tries} retries): ${refused.message}`,
        )
        if (gone) return 'missing'
        // Without the code of an unknown session, which callers take as nothing left to do.
        throw new AgentRequestError('agent_error', t('codex.threadNotFound'))
      }
      await new Promise((resolve) => setTimeout(resolve, wait))
      if (place === 'active') {
        const load = this.host.call('thread/resume', { threadId, excludeTurns: true })
        if ((await within(until, load)) !== null) loaded = true
      }
      refused = await this.attempt(method, threadId, until)
      if (!refused) return
    }
  }

  /** The refusal of a thread Codex did not find; null once it did as asked. */
  private async attempt(
    method: LifecycleMethod,
    threadId: string,
    until?: number,
  ): Promise<AgentRequestError | null> {
    try {
      await this.call(method, threadId, undefined, until)
      return null
    } catch (error) {
      if (
        error instanceof AgentRequestError &&
        error.kind === 'agent_error' &&
        !isUnsupportedRpcError(error) &&
        THREAD_NOT_FOUND.test(error.message)
      ) {
        return error
      }
      throw error
    }
  }

  /** Where Codex keeps the thread: its answer, checked against the rollout files on this disk. */
  private async place(threadId: string, until: number): Promise<ThreadPlace> {
    const read = await within(
      until,
      this.call<ThreadReadResponse>('thread/read', threadId, undefined, until),
    )
    const told = read?.thread?.path ?? null
    // Codex names the file of a thread it has not written yet, so the file has to be there.
    if (told && (await stat(told).catch(() => null))) return placeOf(told)
    const home = this.host.codexHome()
    if (home && (await stat(home).catch(() => null))) {
      const file = await findCodexRollout(home, threadId)
      return file ? placeOf(file) : 'missing'
    }
    return told ? placeOf(told) : 'unknown'
  }
}
