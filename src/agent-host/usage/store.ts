// The host's side of the usage database: a promise API over the usage worker.

import type { Worker } from 'node:worker_threads'
import type { AgentId, TurnUsage } from '@shared/thread'
import type {
  ClockRequest,
  GatewayRequestLogPage,
  GatewayUsageSummary,
  ProviderUsageCardStats,
  ScanProgress,
  TokenParts,
  UsageAgentId,
  UsageScope,
} from '@shared/usage'
import { isDiskFullText } from '../disk-full'
import { t } from '../i18n'
import { notifyStorageWrite, type LogFn } from '../storage'
import type {
  DbSummary,
  DbSummaryFilter,
  GatewayRequestsQuery,
  GatewaySummaryParams,
  SourceMap,
  SourceStats,
  UsageDbStatus,
} from './db'
import type { GatewayRequestRecord } from '@shared/gateway'
import type { ProviderPricingInfo } from './provider-pricing'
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
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

/** How many times a worker that stopped on its own is started again. */
const RESTARTS = 2
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never

export class UsageStore {
  /** How the database opened; `unavailable` when the worker never got that far. */
  readonly ready: Promise<UsageDbStatus>
  private settleReady: (status: UsageDbStatus) => void = () => {}
  private worker: UsageWorker
  private restarts = 0
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private stopped: string | null = null
  private closing: Promise<void> | null = null
  private lastPricing: ProviderPricingInfo[] | null = null

  constructor(private readonly options: UsageStoreOptions) {
    this.ready = new Promise((resolve) => {
      this.settleReady = resolve
    })
    this.worker = this.startWorker()
  }

  private startWorker(): UsageWorker {
    const { options } = this
    const worker = options.createWorker(options.file)
    worker.onMessage((reply) => {
      switch (reply.type) {
        case 'ready':
          if (this.lastPricing && reply.status !== 'newer' && reply.status !== 'unavailable') {
            void this.setProviderPricing(this.lastPricing).catch(() => {})
          }
          if (this.restarts > 0) options.onStatus(reply.status)
          this.settleReady(reply.status)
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
          notifyStorageWrite(options.file, true)
          options.onChanged()
          break
        case 'result':
          this.settle(reply.id)?.resolve(reply.value)
          break
        case 'error': {
          const error = new Error(reply.message)
          if (isDiskFullText(reply.message)) notifyStorageWrite(options.file, false, error)
          this.settle(reply.id)?.reject(error)
          break
        }
      }
    })
    worker.onExit((error) => {
      if (this.closing) {
        this.settleReady('unavailable')
        return
      }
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

  private settle(id: number): Pending | undefined {
    const pending = this.pending.get(id)
    this.pending.delete(id)
    return pending
  }

  private stop(reason: string): void {
    this.stopped = reason
    this.failPending(reason)
  }

  private failPending(reason: string): void {
    for (const pending of this.pending.values()) pending.reject(new Error(reason))
    this.pending.clear()
  }

  private request<T>(request: WithoutId<UsageRequest>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error(this.stopped))
    const id = this.nextId++
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    })
    this.worker.postMessage({ ...request, id } as UsageRequest)
    return promise
  }

  write(rows: UsageRow[]): Promise<number> {
    return this.request({ op: 'write', rows })
  }

  writeGateway(records: GatewayRequestRecord[]): Promise<number> {
    return this.request({ op: 'writeGateway', records })
  }

  setProviderPricing(providers: ProviderPricingInfo[]): Promise<void> {
    this.lastPricing = providers
    return this.request({ op: 'setProviderPricing', providers })
  }

  scanGateway(gatewayDir: string): Promise<boolean> {
    return this.request({ op: 'scanGateway', gatewayDir })
  }

  summary(
    dayStarts: number[],
    from: number,
    to: number,
    sources: SourceMap,
    clock?: ClockRequest,
    filter?: DbSummaryFilter,
    scope?: UsageScope,
  ): Promise<DbSummary> {
    return this.request({ op: 'summary', dayStarts, from, to, sources, scope, clock, filter })
  }

  providersOverview(
    monthFrom: number,
    monthTo: number,
    todayFrom: number,
    todayTo: number,
  ): Promise<ProviderUsageCardStats[]> {
    return this.request({ op: 'providersOverview', monthFrom, monthTo, todayFrom, todayTo })
  }

  gatewaySummary(params: GatewaySummaryParams): Promise<GatewayUsageSummary> {
    return this.request({ op: 'gatewaySummary', ...params })
  }

  gatewayRequests(query: GatewayRequestsQuery): Promise<GatewayRequestLogPage> {
    return this.request({ op: 'gatewayRequests', ...query })
  }

  projects(): Promise<string[]> {
    return this.request({ op: 'projects' })
  }

  totals(
    from: number,
    to: number,
    sources: SourceMap,
  ): Promise<(TokenParts & { agentId: UsageAgentId })[]> {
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

  stats(): Promise<SourceStats[]> {
    return this.request({ op: 'stats' })
  }

  /** Reads what is new in the agents' logs; waits for a scan already running. */
  scan(request: ScanRequest): Promise<ScanOutcome> {
    return this.request({ op: 'scan', ...request })
  }

  /** Stops the scan in progress, which then resolves as cancelled. */
  cancel(): Promise<void> {
    return this.request({ op: 'cancel' })
  }

  removeLogs(agentId: AgentId): Promise<void> {
    return this.request({ op: 'removeLogs', agentId })
  }

  clearRecord(): Promise<void> {
    return this.request({ op: 'clearRecord' })
  }

  /** Stops any scan, folds the WAL into the file and stops the worker. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      if (!this.stopped) {
        const closed = this.request<null>({ op: 'close' }).catch((error: unknown) => {
          this.options.log('warn', `Closing the usage database failed: ${(error as Error).message}`)
        })
        let timer: ReturnType<typeof setTimeout> | null = null
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.options.closeTimeoutMs ?? 2_000)
        })
        const outcome = await Promise.race([closed, timeout])
        if (timer) clearTimeout(timer)
        if (outcome === 'timeout') {
          this.options.log('warn', 'The usage database did not close in time; stopping its worker')
        }
      }
      this.stop('The usage store is closed')
      await this.worker.terminate()
    })()
    return this.closing
  }
}
