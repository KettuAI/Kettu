// The host's side of the usage database: a promise API over the usage worker.
// The worker shuts down gracefully after an idle period and respawns transparently on demand so
// its isolated V8 heap does not stay resident when usage queries and scans are inactive.

import type { Worker } from 'node:worker_threads'
import type { AgentId, TurnUsage } from '@shared/thread'
import type { ClockRequest, ScanProgress, TokenParts } from '@shared/usage'
import { isDiskFullText } from '../disk-full'
import { t } from '../i18n'
import { recordHostDbTiming } from '../perf'
import { notifyStorageWrite, type LogFn } from '../storage'
import type {
  BucketPage,
  BucketQuery,
  DbSummary,
  DbSummaryFilter,
  SourceMap,
  SourceStats,
  UsageDbStatus,
} from './db'
import type { UsageRow } from './model'
import type { ScanRequest, UsageReply, UsageRequest } from './protocol'
import type { ScanOutcome } from './service'

/** What the store needs of a worker, so tests can run the service in their own thread. */
export interface UsageWorker {
  postMessage(request: UsageRequest): void
  onMessage(listener: (reply: UsageReply) => void): void
  /** Called once when the worker stops, with the error that stopped it, if any. */
  onExit(listener: (error: Error | null) => void): void
  terminate(): Promise<unknown>
}

export type UsageWorkerFactory = (file: string) => UsageWorker

export function nodeUsageWorker(worker: Worker): UsageWorker {
  return {
    postMessage: (request) => worker.postMessage(request),
    onMessage: (listener) => worker.on('message', listener),
    onExit: (listener) => {
      let failure: Error | null = null
      worker.on('error', (error) => {
        failure = error
      })
      worker.on('exit', (code) =>
        listener(
          failure ??
            (code === 0 ? null : new Error(t('git.failure.exitCode', { code: String(code) }))),
        ),
      )
    },
    terminate: () => worker.terminate(),
  }
}

/** Default idle period (2.5 min) before the usage worker exits to free its V8 isolate. */
export const DEFAULT_USAGE_WORKER_IDLE_MS = 150_000

export interface UsageStoreOptions {
  file: string
  createWorker: UsageWorkerFactory
  log: LogFn
  onChanged(): void
  onProgress(progress: ScanProgress | null): void
  /** How the database opened after the worker restarted, or `unavailable` once it stays stopped. */
  onStatus(status: UsageDbStatus): void
  /** How long closing waits for the worker to fold the WAL before stopping it. */
  closeTimeoutMs?: number
  /**
   * Idle duration (ms) with zero in-flight requests before gracefully terminating the worker.
   * Defaults to 150 s; set `null` or `<= 0` to keep the worker resident.
   */
  idleTimeoutMs?: number | null
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  op: string
  enqueuedAt: number
  sentAt: number
}

/** How many times a worker that stopped on its own is started again. */
const RESTARTS = 2
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never

export class UsageStore {
  /** How the database opened; `unavailable` when the worker never got that far. */
  readonly ready: Promise<UsageDbStatus>
  /** How many notices of changed rows came; one follows every change. */
  changes = 0
  private settleReady: (status: UsageDbStatus) => void = () => {}
  private worker: UsageWorker | null = null
  private readonly retiring = new WeakSet<UsageWorker>()
  private closeReply: { worker: UsageWorker; id: number; resolve: () => void } | null = null
  private restarts = 0
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private stopped: string | null = null
  private closing: Promise<void> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleDeadline: number | null = null
  private suspending: Promise<void> | null = null
  private spawning: Promise<UsageWorker> | null = null
  private readonly idleTimeoutMs: number

  constructor(private readonly options: UsageStoreOptions) {
    this.idleTimeoutMs =
      options.idleTimeoutMs === undefined
        ? DEFAULT_USAGE_WORKER_IDLE_MS
        : (options.idleTimeoutMs ?? 0)
    this.ready = new Promise((resolve) => {
      this.settleReady = resolve
    })
    this.worker = this.startWorker()
  }

  /** Whether the usage worker thread is currently live. */
  get workerActive(): boolean {
    return this.worker !== null
  }

  private startWorker(): UsageWorker {
    const { options } = this
    const worker = options.createWorker(options.file)
    worker.onMessage((reply) => {
      if (this.closeReply && this.closeReply.worker === worker) {
        if (
          (reply.type === 'result' || reply.type === 'error') &&
          reply.id === this.closeReply.id
        ) {
          const resolve = this.closeReply.resolve
          this.closeReply = null
          resolve()
          return
        }
      }
      if (this.retiring.has(worker)) return
      switch (reply.type) {
        case 'ready':
          if (this.restarts > 0 || reply.status === 'unavailable' || reply.status === 'newer') {
            options.onStatus(reply.status)
          }
          this.settleReady(reply.status)
          if (this.worker === worker && this.pending.size === 0) {
            this.scheduleIdle()
          }
          break
        case 'log':
          options.log(reply.level, `Usage: ${reply.message}`)
          if (reply.level === 'error' && isDiskFullText(reply.message)) {
            notifyStorageWrite(options.file, false, new Error(reply.message))
          }
          break
        case 'progress':
          options.onProgress(reply.progress)
          break
        case 'changed':
          this.changes++
          notifyStorageWrite(options.file, true)
          options.onChanged()
          break
        case 'result':
          this.settle(reply.id, true)?.resolve(reply.value)
          break
        case 'error': {
          const error = new Error(reply.message)
          if (isDiskFullText(reply.message)) notifyStorageWrite(options.file, false, error)
          this.settle(reply.id, false)?.reject(error)
          break
        }
      }
    })
    worker.onExit((error) => {
      if (this.closeReply && this.closeReply.worker === worker) {
        const resolve = this.closeReply.resolve
        this.closeReply = null
        resolve()
      }
      if (this.retiring.has(worker)) {
        if (this.closing) this.settleReady('unavailable')
        return
      }
      if (this.closing) {
        this.settleReady('unavailable')
        return
      }
      if (this.worker === worker) this.worker = null
      this.idleDeadline = null
      this.clearIdleTimer()
      const reason = error
        ? t('usage.workerStoppedWith', { error: error.message })
        : t('usage.workerStopped')
      // What it was doing is lost; the next scan reads from the cursors it committed.
      this.failPending(reason)
      options.onProgress(null)
      if (this.restarts < RESTARTS) {
        this.restarts++
        options.log('warn', `${reason}; starting it again`)
        this.worker = this.startWorker()
        return
      }
      options.log('error', reason)
      this.stop(reason)
      this.settleReady('unavailable')
      options.onStatus('unavailable')
    })
    return worker
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private scheduleIdle(reset = true): void {
    if (
      this.idleTimeoutMs <= 0 ||
      this.closing ||
      this.stopped ||
      !this.worker ||
      this.suspending ||
      this.pending.size > 0
    ) {
      return
    }
    this.clearIdleTimer()
    const now = Date.now()
    if (reset || this.idleDeadline === null) {
      this.idleDeadline = now + this.idleTimeoutMs
    }
    const delay = Math.max(0, this.idleDeadline - now)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      void this.suspendIdleWorker()
    }, delay)
    this.idleTimer.unref?.()
  }

  private suspendIdleWorker(): Promise<void> {
    if (this.closing || this.stopped || !this.worker || this.suspending || this.pending.size > 0) {
      return Promise.resolve()
    }
    this.idleDeadline = null
    const worker = this.worker
    this.worker = null
    this.retiring.add(worker)
    this.suspending = this.stopWorkerGracefully(worker).finally(() => {
      this.suspending = null
    })
    return this.suspending
  }

  private async stopWorkerGracefully(worker: UsageWorker): Promise<void> {
    const closeId = this.nextId++
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const closed = new Promise<void>((resolve) => {
        this.closeReply = { worker, id: closeId, resolve }
        try {
          worker.postMessage({ id: closeId, op: 'close' })
        } catch {
          if (this.closeReply?.id === closeId) this.closeReply = null
          resolve()
        }
      })
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.options.closeTimeoutMs ?? 2_000)
        timer.unref?.()
      })
      const outcome = await Promise.race([closed, timeout])
      if (outcome === 'timeout') {
        if (this.closeReply?.id === closeId) this.closeReply = null
        this.options.log('warn', 'The usage database did not close in time; stopping its worker')
      }
    } finally {
      if (timer) clearTimeout(timer)
      if (this.closeReply?.id === closeId) this.closeReply = null
    }
    await worker.terminate().catch(() => undefined)
  }

  private ensureWorker(): Promise<UsageWorker> {
    if (this.worker && !this.suspending) return Promise.resolve(this.worker)
    if (this.spawning) return this.spawning
    this.spawning = (async () => {
      if (this.suspending) await this.suspending
      if (this.stopped || this.closing) {
        throw new Error(this.stopped ?? 'The usage store is closed')
      }
      if (!this.worker) {
        this.restarts = 0
        this.worker = this.startWorker()
      }
      return this.worker
    })().finally(() => {
      this.spawning = null
    })
    return this.spawning
  }

  private settle(id: number, ok: boolean): Pending | undefined {
    const pending = this.pending.get(id)
    this.pending.delete(id)
    if (pending) {
      const now = performance.now()
      recordHostDbTiming(
        'usage',
        pending.op,
        now - pending.enqueuedAt,
        Math.max(0, pending.sentAt - pending.enqueuedAt),
        ok,
      )
    }
    if (this.pending.size === 0) this.scheduleIdle(this.idleDeadline === null)
    return pending
  }

  private stop(reason: string): void {
    this.idleDeadline = null
    this.clearIdleTimer()
    this.stopped = reason
    this.failPending(reason)
  }

  private failPending(reason: string): void {
    for (const pending of this.pending.values()) pending.reject(new Error(reason))
    this.pending.clear()
  }

  private request<T>(
    request: WithoutId<UsageRequest>,
    options?: { resetIdle?: boolean },
  ): Promise<T> {
    if (this.stopped || this.closing) {
      return Promise.reject(new Error(this.stopped ?? 'The usage store is closed'))
    }
    if (options?.resetIdle !== false) this.idleDeadline = null
    this.clearIdleTimer()
    const id = this.nextId++
    const enqueuedAt = performance.now()
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        op: request.op,
        enqueuedAt,
        sentAt: enqueuedAt,
      })
    })
    if (this.worker && !this.suspending) {
      this.worker.postMessage({ ...request, id } as UsageRequest)
    } else {
      void this.ensureWorker().then(
        (worker) => {
          const entry = this.pending.get(id)
          if (!entry) return
          entry.sentAt = performance.now()
          worker.postMessage({ ...request, id } as UsageRequest)
        },
        (error: unknown) => {
          this.settle(id, false)?.reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    }
    return promise
  }

  write(rows: UsageRow[]): Promise<number> {
    return this.request({ op: 'write', rows })
  }

  summary(
    dayStarts: number[],
    from: number,
    to: number,
    sources: SourceMap,
    clock?: ClockRequest,
    filter?: DbSummaryFilter,
  ): Promise<DbSummary> {
    return this.request({ op: 'summary', dayStarts, from, to, sources, clock, filter })
  }

  projects(): Promise<string[]> {
    return this.request({ op: 'projects' })
  }

  buckets(query: BucketQuery): Promise<BucketPage> {
    return this.request({ op: 'buckets', query })
  }

  totals(
    from: number,
    to: number,
    sources: SourceMap,
  ): Promise<(TokenParts & { agentId: AgentId })[]> {
    return this.request({ op: 'totals', from, to, sources })
  }

  sessionTurnUsage(
    sessionId: string,
    turnEntryIds?: readonly string[],
  ): Promise<Record<string, TurnUsage>> {
    if (turnEntryIds !== undefined && turnEntryIds.length === 0) return Promise.resolve({})
    return this.request({
      op: 'sessionTurnUsage',
      sessionId,
      ...(turnEntryIds !== undefined ? { turnEntryIds: [...turnEntryIds] } : {}),
    })
  }

  subagentTurnUsage(agentId: AgentId, acpSessionId: string): Promise<TurnUsage | null> {
    if (!agentId || !acpSessionId.trim()) return Promise.resolve(null)
    return this.request({
      op: 'subagentTurnUsage',
      agentId,
      acpSessionId,
    })
  }

  stats(): Promise<SourceStats[]> {
    return this.request({ op: 'stats' })
  }

  /** Reads what is new in the agents' logs; waits for a scan already running. */
  scan(request: ScanRequest): Promise<ScanOutcome> {
    return this.request({ op: 'scan', ...request })
  }

  /** Stops the scan in progress, which then resolves as cancelled. */
  cancel(): Promise<void> {
    if (!this.worker || this.suspending) return Promise.resolve()
    return this.request({ op: 'cancel' })
  }

  removeLogs(agentId: AgentId, includeAdded?: boolean): Promise<void> {
    return this.request({
      op: 'removeLogs',
      agentId,
      ...(includeAdded !== undefined ? { includeAdded } : {}),
    })
  }

  clearRecord(): Promise<void> {
    return this.request({ op: 'clearRecord' })
  }

  /** Shrinks SQLite page cache only when the worker is already running; never wakes an idle one. */
  async shrinkMemory(): Promise<void> {
    if (!this.worker || this.suspending || this.closing || this.stopped) return
    await this.request<null>({ op: 'shrinkMemory' }, { resetIdle: false }).catch(() => undefined)
  }

  /** Stops any scan, folds the WAL into the file and stops the worker. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.clearIdleTimer()
      if (this.suspending) await this.suspending
      const worker = this.worker
      this.worker = null
      if (worker) {
        this.retiring.add(worker)
        if (!this.stopped) {
          await this.stopWorkerGracefully(worker)
        } else {
          await worker.terminate().catch(() => undefined)
        }
      }
      this.stop('The usage store is closed')
    })()
    return this.closing
  }
}
