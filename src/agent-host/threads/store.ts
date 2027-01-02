// The host's side of the thread database: a promise API over the thread worker, which owns the
// SQLite file, so no query runs on the event loop that streams the sessions.

import path from 'node:path'
import type { Worker } from 'node:worker_threads'
import type { OutlineTitle } from '@shared/agent-host'
import {
  isThreadEntry,
  stripLegacyBotContextFromEntry,
  type SessionUsage,
  type ThreadEntry,
} from '@shared/thread'
import type { ArtifactState } from '@shared/artifacts'
import type { ArtifactCall, ArtifactCallName, ArtifactCalls } from '../artifacts/model'
import type { RuntimeCall, RuntimeCallName, RuntimeCalls } from '../artifacts/runtime/calls'
import { translate, type HostMessage } from '../i18n'
import { recordHostDbTiming } from '../perf'
import type { RoutineCall, RoutineCallName, RoutineCalls } from '../routines/calls'
import type { TaskCall, TaskCallName, TaskCalls } from '../workflow/model'
import type { AutoFixCall, AutoFixCallName, AutoFixCalls } from '../autofix/calls'
import type { BotRecordCall, BotRecordCallName, BotRecordCalls } from '../bots/records/calls'
import type { CoreProgram } from '../core/program'
import { CORE_INDEX_FILE, CoreSearch, indexedWrite } from '../search/core-search'
import type { FindAnswer, SearchAnswer } from '../search/reads'
import type { Snippet, SnippetPick } from '../search/index'
import type { LogFn } from '../storage'
import type {
  ImageMode,
  PageWindowOptions,
  PositionedEntry,
  StoredBlob,
  StoredEntry,
  StoredHistory,
  StoredOutline,
  StoredOutputs,
  StoredSession,
  StoredThread,
  StoredWindow,
  ThreadHead,
  ThreadPage,
  ThreadPageWindow,
  ThreadWrite,
  WriteMarks,
} from './model'
import { coreThreadWorker } from './core-worker'
import type { StoredOrigin } from './origins'
import type { SentRefsPage } from './sent-refs'
import type {
  EncodedThreadLoad,
  ThreadDbStatus,
  ThreadErrorCode,
  ThreadReply,
  ThreadRequest,
  ThreadWorkerData,
  ThreadWorkerStorageOptions,
} from './protocol'

/** What the store needs of a worker, so tests can run the service in their own thread. */
export interface ThreadWorker {
  postMessage(request: ThreadRequest): void
  onMessage(listener: (reply: ThreadReply) => void): void
  /** Called once when the worker stops, with the error that stopped it, if any. */
  onExit(listener: (error: Error | null) => void): void
  terminate(): Promise<unknown>
}

export type ThreadWorkerFactory = (data: ThreadWorkerData) => ThreadWorker

export function nodeThreadWorker(worker: Worker): ThreadWorker {
  return {
    postMessage: (request) => worker.postMessage(request),
    onMessage: (listener) => worker.on('message', listener),
    onExit: (listener) => {
      let failure: Error | null = null
      worker.on('error', (error) => {
        failure = error
      })
      worker.on('exit', (code) =>
        listener(failure ?? (code === 0 ? null : new Error(`exited with code ${code}`))),
      )
    },
    terminate: () => worker.terminate(),
  }
}

export class ThreadStoreError extends Error {
  /** The message in English, for agents and logs; `message` is in the user's language. */
  readonly english: string

  constructor(
    message: string,
    readonly code: ThreadErrorCode | null,
    readonly data?: ArtifactState,
    text?: HostMessage,
  ) {
    super(text ? translate(text) : message)
    this.english = message
    this.name = 'ThreadStoreError'
  }
}

export interface ThreadStoreOptions {
  file: string
  /** Where artifact versions keep their HTML; without it no artifact can be written. */
  contentDir?: string
  createWorker: ThreadWorkerFactory
  log: LogFn
  /** How long closing waits for the worker to fold the WAL before stopping it. */
  closeTimeoutMs?: number
  /** Defer initial search index reconcile until `setSearchExcludedSessions` provides exclusions. */
  deferSearchIndex?: boolean
  /** `kettu-core`, which then keeps the database and the search index instead of the workers. */
  core?: CoreProgram
  /** Optional storage format settings (default keeps legacy writes for upgrade compatibility). */
  storage?: ThreadWorkerStorageOptions
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  op: string
  enqueuedAt: number
  sentAt: number
}

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never
type Request = WithoutId<ThreadRequest>

const utf8Decoder = new TextDecoder()
const EMPTY_CHUNK = new Uint8Array(0)

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/**
 * Parses and checks a whole thread the worker sent as UTF-8 JSON chunks, releasing each chunk once
 * parsed. It yields between chunks, so a long thread never holds the host's event loop at once.
 */
export async function decodeThreadLoad(
  payload: EncodedThreadLoad,
  log: LogFn,
): Promise<StoredThread | null> {
  const entries: PositionedEntry[] = []
  const chunks = payload.entryChunks
  for (let c = 0; c < chunks.length; c++) {
    if (c > 0) await yieldToLoop()
    const chunk = chunks[c]!
    chunks[c] = EMPTY_CHUNK
    let parsed: unknown
    try {
      parsed = JSON.parse(utf8Decoder.decode(chunk))
    } catch {
      log('error', `Thread database: Entries of session ${payload.sessionId} do not parse`)
      return null
    }
    if (!Array.isArray(parsed)) {
      log('error', `Thread database: Entries of session ${payload.sessionId} do not parse`)
      return null
    }
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i] as Partial<PositionedEntry> | null | undefined
      if (!item || typeof item.pos !== 'number' || !isThreadEntry(item.entry)) {
        log(
          'error',
          `Thread database: Entry ${String(item?.pos ?? entries.length)} of session ${payload.sessionId} does not parse`,
        )
        return null
      }
      const cleaned = stripLegacyBotContextFromEntry(item.entry)
      entries.push(
        cleaned !== item.entry ? { pos: item.pos, entry: cleaned } : (item as PositionedEntry),
      )
    }
  }
  if (entries.length !== payload.entryCount) {
    log('error', `Thread database: Entries of session ${payload.sessionId} do not parse`)
    return null
  }
  return {
    ...payload.window,
    ...(payload.costCleared && { costCleared: true }),
    head: payload.head,
    session: payload.session,
    entries,
    setAside: payload.setAside,
  }
}

/** 属于纯只读查询的各域操作集合，可安全路由至 reader worker（需等待对应域在途写入完成）。 */
const ARTIFACT_READ_OPS: ReadonlySet<ArtifactCallName> = new Set([
  'list',
  'get',
  'versions',
  'threads',
  'hiddenIds',
  'briefs',
])
const RUNTIME_READ_OPS: ReadonlySet<RuntimeCallName> = new Set([
  'declaration',
  'dataGet',
  'dataList',
  'dataQuery',
  'dataCollections',
  'consentOf',
  'consents',
])
const ROUTINE_READ_OPS: ReadonlySet<RoutineCallName> = new Set(['page', 'stats', 'active'])
const TASK_READ_OPS: ReadonlySet<TaskCallName> = new Set(['all'])
const AUTOFIX_READ_OPS: ReadonlySet<AutoFixCallName> = new Set(['get', 'all', 'active'])
const SEARCH_READ_OPS: ReadonlySet<Request['op']> = new Set(['search', 'find', 'snippets'])

type DomainKind = 'artifact' | 'runtime' | 'routine' | 'task' | 'autofix'

/** A worker that stops more often than this within a minute is not started again. */
const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 60_000
/** How long closing waits for the program's search index, ahead of the workers. */
const MOST_CORE_CLOSE_MS = 1_000

type SlotKind = 'writer' | 'reader'

interface QueuedRead {
  request: Request
  enqueuedAt: number
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/** One worker and the requests it has yet to answer. */
interface Slot {
  kind: SlotKind
  worker: ThreadWorker
  pending: Map<number, Pending>
  /** How the database opened in it; `unavailable` when it never got that far. */
  ready: Promise<ThreadDbStatus>
  /** Replaced or stopped by the store, so its exit is no failure. */
  retired: boolean
  /** Whether a reader slot currently has its search index handle suspended. */
  searchSuspended: boolean
}

/**
 * Two workers own the file: the writer, which every write and full load goes to, and a reader
 * beside it, so a page read never waits behind them. A read of a session waits only for that
 * session's writes in flight, so it sees them. A worker that stops is started again.
 */
export class ThreadStore {
  /** How the database opened; `unavailable` when the worker never got that far. */
  readonly ready: Promise<ThreadDbStatus>
  private writer: Slot
  /** The reader once it opened the file; until then, and without one, the writer reads. */
  private reader: Slot | null = null
  /** A reader that is not ready yet, but may have the files open. */
  private starting: Slot | null = null
  /** Priority queues for reader requests so page/tail reads jump ahead of search/find/outline. */
  private readonly readerHighQueue: QueuedRead[] = []
  private readonly readerNormalQueue: QueuedRead[] = []
  /** Active `rebuildSearchIndex` calls; while > 0, queued search-DB reads wait until rebuild finishes. */
  private searchRebuildDepth = 0
  /** Whether the writer requested the reader to keep its search index handle closed during rebuild. */
  private searchReaderSuspended = false
  /** Remembered search exclusion set so writer restarts preserve archived bot_work exclusions. */
  private searchExcluded: Set<string> | null = null
  /** Whether the program keeps the search index, and its service once the file is open. */
  private searchInCore: boolean
  private coreSearch: CoreSearch | null = null
  private coreReady: Promise<void> | null = null
  /** Counts the reader's starts, so only the latest becomes the reader. */
  private readerStarts = 0
  private readonly restarts: Record<SlotKind, number[]> = { writer: [], reader: [] }
  private readonly inflight = new Set<Promise<unknown>>()
  /** Each session's writes in flight, which a read of the session waits for. */
  private readonly writes = new Map<string, Set<Promise<unknown>>>()
  /** 非会话表各域的在途写集合，用于保证只读查询分流至 reader 时的写后读一致性。 */
  private readonly domainWrites = new Map<DomainKind, Set<Promise<unknown>>>()
  private nextId = 1
  /** Why requests fail at once: the writer stopped for good, or the store closed. */
  private stopped: string | null = null
  private closing: Promise<void> | null = null

  constructor(private readonly options: ThreadStoreOptions) {
    this.searchInCore = options.core !== undefined
    this.writer = this.spawn('writer')
    this.ready = this.writer.ready
    if (options.core) this.coreReady = this.startCoreSearch(options.core)
    void this.startReader()
  }

  /** Has the program open the index once the writer has the file at this version. */
  private async startCoreSearch(program: CoreProgram): Promise<void> {
    const status = await this.ready
    if (this.closing || !this.searchInCore) return
    const { file, log, deferSearchIndex } = this.options
    if (status === 'ok' || status === 'created' || status === 'recovered') {
      const search = new CoreSearch(program, {
        file: path.join(path.dirname(file), CORE_INDEX_FILE),
        threads: file,
        excluded: this.searchExcluded ? [...this.searchExcluded] : deferSearchIndex ? null : [],
        log,
        failed: () => this.searchInWorkers(),
      })
      if (search.isOpen) {
        this.coreSearch = search
        return
      }
    }
    this.searchInWorkers()
  }

  /** The writer keeps an index from now on, which it brings up to what was written meanwhile. */
  private searchInWorkers(): void {
    this.coreSearch = null
    if (!this.searchInCore) return
    this.searchInCore = false
    if (this.closing || this.stopped) return
    void this.request<null>({
      op: 'openSearchIndex',
      ...(this.searchExcluded ? { excludedSessionIds: [...this.searchExcluded] } : {}),
    }).catch(() => undefined) // The writer has stopped, and the next one opens it at once.
  }

  private spawn(kind: SlotKind): Slot {
    let settleReady: (status: ThreadDbStatus) => void = () => {}
    const ready = new Promise<ThreadDbStatus>((resolve) => {
      settleReady = resolve
    })
    const { file, contentDir, core, createWorker, deferSearchIndex, storage } = this.options
    const data: ThreadWorkerData =
      kind === 'writer'
        ? {
            file,
            contentDir: contentDir ?? null,
            ...(storage ? { storage } : {}),
            coordinateSearchReader: true,
            ...(this.searchInCore ? { searchInCore: true } : {}),
            ...(this.searchExcluded !== null
              ? { excludedSearchSessions: [...this.searchExcluded] }
              : deferSearchIndex
                ? { deferSearchIndex: true }
                : {}),
          }
        : {
            file,
            contentDir: null,
            reader: true,
            ...(storage ? { storage } : {}),
            ...(this.searchReaderSuspended ? { suspendSearchReader: true } : {}),
          }
    const inNode = (): ThreadWorker => createWorker(data)
    const worker = (core && coreThreadWorker(core, data, inNode)) ?? inNode()
    const slot: Slot = {
      kind,
      worker,
      pending: new Map(),
      ready,
      retired: false,
      searchSuspended: kind === 'reader' && this.searchReaderSuspended,
    }
    worker.onMessage((reply) => {
      switch (reply.type) {
        case 'ready':
          settleReady(reply.status)
          break
        case 'recovered':
          // The reader still has the damaged file open.
          this.restartReader()
          this.coreSearch?.recovered()
          break
        case 'searchReader':
          void this.handleSearchReaderControl(slot, reply.action, reply.token)
          break
        case 'log':
          this.options.log(reply.level, `Thread database: ${reply.message}`)
          break
        case 'result': {
          const pending = this.settle(slot, reply.id, true)
          if (reply.encoding === 'thread-load') {
            decodeThreadLoad(reply.value as EncodedThreadLoad, this.options.log).then(
              (thread) => pending?.resolve(thread),
              (error: unknown) => pending?.reject(error as Error),
            )
          } else {
            pending?.resolve(reply.value)
          }
          break
        }
        case 'error':
          this.settle(slot, reply.id, false)?.reject(
            new ThreadStoreError(reply.message, reply.code, reply.data, reply.text),
          )
          break
      }
    })
    worker.onExit((error) => {
      settleReady('unavailable')
      if (slot.retired || this.closing) return
      this.exited(slot, error)
    })
    return slot
  }

  /** Starts the reader once the writer has the file at this version, which it then opens. */
  private async startReader(): Promise<void> {
    const start = ++this.readerStarts
    const writer = this.writer
    const status = await writer.ready
    if (status !== 'ok' && status !== 'created' && status !== 'recovered') return
    if (this.closing || this.stopped || start !== this.readerStarts) return
    const slot = (this.starting = this.spawn('reader'))
    const opened = await slot.ready
    if (
      opened !== 'ok' ||
      this.closing ||
      this.stopped ||
      slot.retired ||
      start !== this.readerStarts
    ) {
      void this.retire(slot)
      return
    }
    while (slot.searchSuspended !== this.searchReaderSuspended) {
      const suspending = this.searchReaderSuspended
      await this.send<null>(
        slot,
        suspending ? { op: 'closeSearchReader', suspend: true } : { op: 'resumeSearchReader' },
      ).catch(() => undefined)
      if (this.closing || this.stopped || slot.retired || start !== this.readerStarts) {
        void this.retire(slot)
        return
      }
      slot.searchSuspended = suspending
    }
    this.reader = slot
    this.starting = null
    this.drainReaderQueue()
  }

  private async handleSearchReaderControl(
    writer: Slot,
    action: 'suspend' | 'resume',
    token: number,
  ): Promise<void> {
    if (writer !== this.writer || writer.retired || this.closing || this.stopped) return
    const suspending = action === 'suspend'
    this.searchReaderSuspended = suspending
    const reader = this.reader
    if (reader && !reader.retired) {
      if (suspending) {
        await this.sendReader<null>({ op: 'closeSearchReader', suspend: true })
          .then(() => {
            if (this.searchReaderSuspended) reader.searchSuspended = true
          })
          .catch(() => undefined)
      } else {
        await this.sendReader<null>({ op: 'resumeSearchReader' })
          .then(() => {
            if (!this.searchReaderSuspended) reader.searchSuspended = false
          })
          .catch(() => undefined)
      }
    }
    if (writer !== this.writer || writer.retired || this.closing || this.stopped) return
    writer.worker.postMessage({ id: 0, op: 'searchReaderAck', token })
  }

  private restartReader(): void {
    if (this.reader) void this.retire(this.reader)
    this.reader = null
    this.failReaderQueues(new ThreadStoreError('The thread reader was replaced', 'unavailable'))
    void this.startReader()
  }

  private retire(slot: Slot): Promise<unknown> {
    if (this.starting === slot) this.starting = null
    slot.retired = true
    this.fail(slot, new ThreadStoreError('The thread reader was replaced', 'unavailable'))
    return slot.worker.terminate()
  }

  /** A worker stopped on its own: its requests fail, and it starts again unless it keeps stopping. */
  private exited(slot: Slot, error: Error | null): void {
    slot.retired = true
    const reason = `The thread ${slot.kind} stopped${error ? `: ${error.message}` : ''}`
    this.options.log('error', reason)
    this.fail(slot, new ThreadStoreError(reason, 'unavailable'))
    if (slot === this.reader) {
      this.reader = null
      this.failReaderQueues(new ThreadStoreError(reason, 'unavailable'))
    }
    const now = Date.now()
    const recent = this.restarts[slot.kind].filter((at) => now - at < RESTART_WINDOW_MS)
    if (recent.length >= MAX_RESTARTS) {
      this.options.log('error', `The thread ${slot.kind} keeps stopping; it is not started again`)
      if (slot.kind === 'writer') this.stop(reason)
      else if (this.reader === slot) this.reader = null
      return
    }
    this.restarts[slot.kind] = [...recent, now]
    this.options.log('warn', `Starting the thread ${slot.kind} again`)
    if (slot.kind === 'writer') {
      this.searchReaderSuspended = false
      if (this.reader?.searchSuspended) {
        const reader = this.reader
        void this.sendReader<null>({ op: 'resumeSearchReader' })
          .then(() => {
            if (!this.searchReaderSuspended) reader.searchSuspended = false
          })
          .catch(() => undefined)
      }
      this.writer = this.spawn('writer')
      // What the one before wrote last may not have been answered.
      void this.writer.ready.then(() => this.coreSearch?.recovered())
      if (!this.reader) void this.startReader()
    } else {
      this.restartReader()
    }
  }

  private settle(slot: Slot, id: number, ok: boolean): Pending | undefined {
    const pending = slot.pending.get(id)
    slot.pending.delete(id)
    if (pending) {
      const now = performance.now()
      recordHostDbTiming(
        'threads',
        `${slot.kind}.${pending.op}`,
        now - pending.enqueuedAt,
        Math.max(0, pending.sentAt - pending.enqueuedAt),
        ok,
      )
    }
    if (slot.kind === 'reader') this.drainReaderQueue()
    return pending
  }

  private fail(slot: Slot, error: ThreadStoreError): void {
    for (const pending of slot.pending.values()) pending.reject(error)
    slot.pending.clear()
  }

  private failReaderQueues(error: ThreadStoreError): void {
    const queued = [...this.readerHighQueue, ...this.readerNormalQueue]
    this.readerHighQueue.length = 0
    this.readerNormalQueue.length = 0
    for (const item of queued) item.reject(error)
  }

  private hasReadyNormalRead(): boolean {
    if (this.searchRebuildDepth === 0) return this.readerNormalQueue.length > 0
    return this.readerNormalQueue.some((item) => !SEARCH_READ_OPS.has(item.request.op))
  }

  private shiftReadyNormalRead(): QueuedRead | undefined {
    if (this.searchRebuildDepth === 0) return this.readerNormalQueue.shift()
    const index = this.readerNormalQueue.findIndex((item) => !SEARCH_READ_OPS.has(item.request.op))
    if (index < 0) return undefined
    return this.readerNormalQueue.splice(index, 1)[0]
  }

  private drainReaderQueue(): void {
    const reader = this.reader
    if (!reader || this.stopped) return
    while (this.reader === reader && reader.pending.size === 0) {
      const next = this.readerHighQueue.shift() ?? this.shiftReadyNormalRead()
      if (!next) return
      this.send(reader, next.request, next.enqueuedAt).then(next.resolve, next.reject)
    }
  }

  private sendReader<T>(request: Request): Promise<T> {
    const reader = this.reader
    if (!reader) return Promise.reject(new ThreadStoreError('Reader unavailable', 'unavailable'))
    if (this.stopped) return Promise.reject(new ThreadStoreError(this.stopped, 'unavailable'))
    const pauseSearch = this.searchRebuildDepth > 0 && SEARCH_READ_OPS.has(request.op)
    if (
      !pauseSearch &&
      reader.pending.size === 0 &&
      this.readerHighQueue.length === 0 &&
      !this.hasReadyNormalRead()
    ) {
      return this.send<T>(reader, request)
    }
    const queue =
      request.op === 'page' ||
      request.op === 'pageWindow' ||
      request.op === 'tail' ||
      request.op === 'closeSearchReader' ||
      request.op === 'resumeSearchReader'
        ? this.readerHighQueue
        : this.readerNormalQueue
    return new Promise<T>((resolve, reject) => {
      queue.push({
        request,
        enqueuedAt: performance.now(),
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      this.drainReaderQueue()
    })
  }

  private stop(reason: string): void {
    this.stopped = reason
    const error = new ThreadStoreError(reason, 'unavailable')
    this.fail(this.writer, error)
    if (this.reader) this.fail(this.reader, error)
    this.failReaderQueues(error)
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    const done = (): void => {
      this.inflight.delete(promise)
    }
    this.inflight.add(promise)
    promise.then(done, done)
    return promise
  }

  private send<T>(slot: Slot, request: Request, enqueuedAt = performance.now()): Promise<T> {
    if (this.stopped) return Promise.reject(new ThreadStoreError(this.stopped, 'unavailable'))
    return this.post(slot, request, enqueuedAt)
  }

  private post<T>(slot: Slot, request: Request, enqueuedAt = performance.now()): Promise<T> {
    const id = this.nextId++
    const sentAt = performance.now()
    const promise = new Promise<T>((resolve, reject) => {
      slot.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        op: request.op,
        enqueuedAt,
        sentAt,
      })
    })
    slot.worker.postMessage({ ...request, id } as ThreadRequest)
    return promise
  }

  /** A request of the writer, in the order of the others. */
  private request<T>(request: Request): Promise<T> {
    return this.track(this.send<T>(this.writer, request))
  }

  /** A write of these sessions, which their reads wait for. */
  private sessionWrite<T>(
    request: Request,
    sessionIds: readonly string[],
    committed?: (answer: T) => void,
  ): Promise<T> {
    const answered = this.request<T>(request)
    // Those that wait for the write find the program told of it.
    const promise = committed
      ? answered.then((answer) => {
          committed(answer)
          return answer
        })
      : answered
    for (const sessionId of sessionIds) {
      let writes = this.writes.get(sessionId)
      if (!writes) this.writes.set(sessionId, (writes = new Set()))
      writes.add(promise)
    }
    const done = (): void => {
      for (const sessionId of sessionIds) {
        const writes = this.writes.get(sessionId)
        writes?.delete(promise)
        if (writes?.size === 0) this.writes.delete(sessionId)
      }
    }
    promise.then(done, done)
    return promise
  }

  /** 记录指定非会话域的在途写操作，使同域后续只读请求仅等待本域写完成而不被全库写入阻塞。 */
  private domainWrite<T>(domain: DomainKind, request: Request): Promise<T> {
    const promise = this.request<T>(request)
    let writes = this.domainWrites.get(domain)
    if (!writes) this.domainWrites.set(domain, (writes = new Set()))
    writes.add(promise)
    const done = (): void => {
      const current = this.domainWrites.get(domain)
      current?.delete(promise)
      if (current?.size === 0) this.domainWrites.delete(domain)
    }
    promise.then(done, done)
    return promise
  }

  /** 将非会话域只读查询分流至 reader，仅等待依赖域上的在途写操作完成。 */
  private readDomain<T>(domains: readonly DomainKind[], request: Request): Promise<T> {
    let writes: Set<Promise<unknown>> | undefined
    for (const domain of domains) {
      const pending = this.domainWrites.get(domain)
      if (!pending || pending.size === 0) continue
      writes ??= new Set()
      for (const write of pending) writes.add(write)
    }
    return this.readAfter(request, writes)
  }

  /** A read of a session, by the reader after the session's writes in flight. */
  private read<T>(request: Request, sessionId: string): Promise<T> {
    return this.readAfter(request, this.writes.get(sessionId))
  }

  /** A read of every session, by the reader after all the writes in flight. */
  private readAll<T>(request: Request): Promise<T> {
    return this.readAfter(request, this.allWrites())
  }

  private allWrites(): Set<Promise<unknown>> {
    const writes = new Set<Promise<unknown>>()
    for (const pending of this.writes.values()) for (const write of pending) writes.add(write)
    return writes
  }

  /** A question to the search index after these writes, for the workers when the program failed. */
  private readIndex<T>(
    ask: (search: CoreSearch) => Promise<T | null>,
    request: Request,
    writes: ReadonlySet<Promise<unknown>> | undefined,
  ): Promise<T> {
    if (!this.searchInCore) return this.readAfter(request, writes)
    const read = async (): Promise<T> => {
      await Promise.allSettled([this.coreReady, ...(writes ?? [])])
      const answer = this.coreSearch && (await ask(this.coreSearch))
      return answer ?? this.readAfter<T>(request, undefined)
    }
    return this.track(read())
  }

  private readAfter<T>(
    request: Request,
    writes: ReadonlySet<Promise<unknown>> | undefined,
  ): Promise<T> {
    const read = async (): Promise<T> => {
      if (writes) await Promise.allSettled([...writes])
      const reader = this.reader
      if (!reader) return this.send<T>(this.writer, request)
      try {
        return await this.sendReader<T>(request)
      } catch (error) {
        // The writer answers what the reader could not: it recovers a damaged file.
        const code = error instanceof ThreadStoreError ? error.code : null
        if (code !== 'unavailable' && code !== 'corrupt') throw error
        return this.send<T>(this.writer, request)
      }
    }
    return this.track(read())
  }

  /**
   * The page ending below `before`, or the latest page; with `from`, reaching back to the turn
   * holding it. Null when the session has no thread. Its images are references unless `images`
   * says `inline`.
   */
  page(
    sessionId: string,
    before: number | null = null,
    from: number | null = null,
    images: ImageMode = 'refs',
    digest = false,
  ): Promise<ThreadPage | null> {
    return this.read(
      { op: 'page', sessionId, before, from, images, ...(digest ? { digest: true } : {}) },
      sessionId,
    )
  }

  /**
   * A bounded window of entries starting at or around `options.from` / `options.entryId` and
   * strictly below `before`. Null when the session has no thread.
   */
  pageWindow(
    sessionId: string,
    before: number,
    options: PageWindowOptions,
    images: ImageMode = 'refs',
    digest = false,
  ): Promise<ThreadPageWindow | null> {
    return this.read(
      { op: 'pageWindow', sessionId, before, options, images, ...(digest ? { digest: true } : {}) },
      sessionId,
    )
  }

  /** Everything from `from` on; null when the session has no thread. */
  tail(
    sessionId: string,
    from: number,
    images: ImageMode = 'refs',
    digest = false,
  ): Promise<ThreadPage | null> {
    return this.read(
      { op: 'tail', sessionId, from, images, ...(digest ? { digest: true } : {}) },
      sessionId,
    )
  }

  /** One entry by its id; null when the session has no thread, or the thread no such entry. */
  entry(
    sessionId: string,
    entryId: string,
    images: ImageMode = 'refs',
  ): Promise<StoredEntry | null> {
    return this.read({ op: 'entry', sessionId, entryId, images }, sessionId)
  }

  /** 仅读取单条会话头与 StoredSession（走 reader 单行查询），避免全量 load。 */
  head(sessionId: string): Promise<(ThreadHead & { session: StoredSession }) | null> {
    return this.read({ op: 'head', sessionId }, sessionId)
  }

  /** 仅倒序读取最新一轮非空回复（走 reader），避免全量 load。 */
  latestTurnReply(sessionId: string): Promise<{ head: ThreadHead; reply: string | null } | null> {
    return this.read({ op: 'latestTurnReply', sessionId }, sessionId)
  }

  /** 仅读取用于重新生成标题的首轮与最近若干轮对话条目（走 reader），跳过工具输出。 */
  titleEntries(sessionId: string): Promise<{ head: ThreadHead; entries: ThreadEntry[] } | null> {
    return this.read({ op: 'titleEntries', sessionId }, sessionId)
  }

  /** A session's entries of one kind, newest first, without the rest of the thread. */
  byKind(
    sessionId: string,
    kind: ThreadEntry['kind'],
  ): Promise<{ head: ThreadHead; entries: PositionedEntry[] } | null> {
    return this.read({ op: 'byKind', sessionId, kind }, sessionId)
  }

  /** `limit` turns ending before turn `before`, read without the rest of the thread. */
  history(
    sessionId: string,
    before: number | null,
    limit: number,
    cutAt: string | null = null,
  ): Promise<StoredHistory | null> {
    return this.read({ op: 'history', sessionId, before, limit, cutAt }, sessionId)
  }

  /** The whole thread; null when the session has none, or part of it does not parse. */
  load(sessionId: string): Promise<StoredThread | null> {
    return this.request({ op: 'load', sessionId })
  }

  /**
   * The thread from where its recent turns start, with only the small entries before that, read
   * by the reader; null when the session has none, or part of what is read does not parse.
   */
  window(sessionId: string, linkless = false): Promise<StoredWindow | null> {
    return this.read({ op: 'window', sessionId, linkless }, sessionId)
  }

  write(sessionId: string, change: ThreadWrite): Promise<void> {
    const indexed = this.searchInCore ? indexedWrite(change) : null
    // 写入失败后上层会话重试逻辑会重读 `change.blobs`，故 host -> worker 方向保留结构化安全拷贝，不 detach 其缓冲区。
    return this.sessionWrite<WriteMarks | null>(
      { op: 'write', sessionId, change },
      [sessionId],
      (marks) => {
        if (marks && indexed) this.coreSearch?.written(sessionId, indexed, marks)
      },
    ).then(() => undefined)
  }

  /** Drops the sessions' threads; answers the sent copies of attachments they referred to. */
  remove(sessionIds: readonly string[]): Promise<string[] | void> {
    if (this.searchExcluded) {
      for (const sessionId of sessionIds) this.searchExcluded.delete(sessionId)
    }
    return this.sessionWrite({ op: 'remove', sessionIds: [...sessionIds] }, sessionIds, () =>
      this.coreSearch?.removed(sessionIds),
    )
  }

  /** The sent copies of attachments the sessions after `after` refer to, a page at a time. */
  sentRefs(after: string | null): Promise<SentRefsPage> {
    return this.readAll({ op: 'sentRefs', after })
  }

  /** The bytes a session keeps under this hash; null when it keeps none. */
  blob(sessionId: string, hash: string): Promise<StoredBlob | null> {
    return this.read({ op: 'blob', sessionId, hash }, sessionId)
  }

  /** Whether an agent or user entry of the stored thread holds `text`. */
  mentions(sessionId: string, text: string): Promise<boolean> {
    return this.read({ op: 'mentions', sessionId, text }, sessionId)
  }

  /** The sessions with a message that holds every word, most recently changed first. */
  search(words: readonly string[]): Promise<SearchAnswer> {
    return this.readIndex(
      (core) => core.search(words),
      { op: 'search', words: [...words] },
      this.allWrites(),
    )
  }

  /**
   * The messages of one session that hold every word, oldest first, newest `limit` at most;
   * `messagesOnly` leaves out tool calls, thoughts and cards before they are counted.
   */
  find(
    sessionId: string,
    words: readonly string[],
    limit: number,
    messagesOnly = false,
  ): Promise<FindAnswer> {
    return this.readIndex(
      (core) => core.find(sessionId, words, limit, messagesOnly),
      {
        op: 'find',
        sessionId,
        words: [...words],
        limit,
        ...(messagesOnly ? { messagesOnly } : {}),
      },
      this.writes.get(sessionId),
    )
  }

  /** The text around the first word in each message picked. */
  snippets(words: readonly string[], picks: readonly SnippetPick[]): Promise<Snippet[]> {
    return this.readIndex(
      (core) => core.snippets(words, picks),
      { op: 'snippets', words: [...words], picks: [...picks] },
      this.allWrites(),
    )
  }

  /** The user messages of the stored thread, with their titles; null when it has none. */
  outline(sessionId: string): Promise<StoredOutline | null> {
    return this.read({ op: 'outline', sessionId }, sessionId)
  }

  /** The stored usage of each requested session, read after any writes in flight for them. */
  usages(sessionIds: readonly string[]): Promise<Record<string, SessionUsage | null>> {
    if (sessionIds.length === 0) return Promise.resolve({})
    const unique = [...new Set(sessionIds)]
    const writes = new Set<Promise<unknown>>()
    for (const sessionId of unique) {
      const pending = this.writes.get(sessionId)
      if (pending) for (const write of pending) writes.add(write)
    }
    return this.readAfter(
      { op: 'usages', sessionIds: unique },
      writes.size > 0 ? writes : undefined,
    )
  }

  /** What the stored thread made; null when there is none. */
  outputs(sessionId: string, accountId: string | null = null): Promise<StoredOutputs | null> {
    return this.read({ op: 'outputs', sessionId, accountId }, sessionId)
  }

  /** Stores outline titles; false when the session has no stored thread to keep them with. */
  setOutlineTitles(sessionId: string, titles: OutlineTitle[]): Promise<boolean> {
    return this.sessionWrite({ op: 'setOutlineTitles', sessionId, titles }, [sessionId])
  }

  /** Who sent the messages Kettu marked in a session, in the order they were added. */
  origins(sessionId: string): Promise<StoredOrigin[]> {
    return this.read({ op: 'origins', sessionId }, sessionId)
  }

  /** Keeps who sent a message Kettu marked, so a thread rebuilt from the agent's history has it. */
  putOrigin(sessionId: string, origin: StoredOrigin): Promise<void> {
    return this.sessionWrite({ op: 'putOrigin', sessionId, origin }, [sessionId])
  }

  /** A call on the artifact records, which share the database. */
  artifact<K extends ArtifactCallName>(
    name: K,
    params: ArtifactCalls[K]['params'],
  ): Promise<ArtifactCalls[K]['result']> {
    // TypeScript cannot pair a generic name with its params inside the union.
    const request: Request = { op: 'artifact', call: { name, params } as ArtifactCall }
    return ARTIFACT_READ_OPS.has(name)
      ? this.readDomain(['artifact'], request)
      : this.domainWrite('artifact', request)
  }

  /** A call on the artifacts' declarations, data and consents, which share the database. */
  runtime<K extends RuntimeCallName>(
    name: K,
    params: RuntimeCalls[K]['params'],
  ): Promise<RuntimeCalls[K]['result']> {
    const request: Request = { op: 'runtime', call: { name, params } as RuntimeCall }
    // artifact 的 create/write/restore/delete/erase/purge 也会同步写入或级联删除 runtime 表，故只读需等待两域在途写。
    return RUNTIME_READ_OPS.has(name)
      ? this.readDomain(['runtime', 'artifact'], request)
      : this.domainWrite('runtime', request)
  }

  /** A call on the routine runs, which share the database. */
  routine<K extends RoutineCallName>(
    name: K,
    params: RoutineCalls[K]['params'],
  ): Promise<RoutineCalls[K]['result']> {
    const request: Request = { op: 'routine', call: { name, params } as RoutineCall }
    return ROUTINE_READ_OPS.has(name)
      ? this.readDomain(['routine'], request)
      : this.domainWrite('routine', request)
  }

  /** A call on the workflow tasks, which share the database. */
  task<K extends TaskCallName>(
    name: K,
    params: TaskCalls[K]['params'],
  ): Promise<TaskCalls[K]['result']> {
    const request: Request = { op: 'task', call: { name, params } as TaskCall }
    return TASK_READ_OPS.has(name)
      ? this.readDomain(['task'], request)
      : this.domainWrite('task', request)
  }

  /** A call on the PR AutoFix watch table, which shares the database. */
  autofix<K extends AutoFixCallName>(
    name: K,
    params: AutoFixCalls[K]['params'],
  ): Promise<AutoFixCalls[K]['result']> {
    const request: Request = { op: 'autofix', call: { name, params } as AutoFixCall }
    return AUTOFIX_READ_OPS.has(name)
      ? this.readDomain(['autofix'], request)
      : this.domainWrite('autofix', request)
  }

  /** A call on the Bots' chats, requests and webhook calls, in a database of their own. */
  bots<K extends BotRecordCallName>(
    name: K,
    params: BotRecordCalls[K]['params'],
  ): Promise<BotRecordCalls[K]['result']> {
    return this.request({ op: 'bots', call: { name, params } as BotRecordCall })
  }

  /** Settles once every request made so far is answered, whatever the answer. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.inflight])
  }

  /**
   * Sets the authoritative list of session IDs excluded from the derived search index (such as
   * archived `bot_work` sessions) and starts a deferred search indexer on first sync.
   */
  setSearchExcludedSessions(sessionIds: readonly string[]): Promise<void> {
    this.searchExcluded = new Set(sessionIds)
    if (this.searchInCore) {
      this.coreSearch?.setExcluded(sessionIds)
      return Promise.resolve()
    }
    return this.request<null>({
      op: 'setSearchExcluded',
      sessionIds: [...this.searchExcluded],
    }).then(() => undefined)
  }

  /** Marks sessions as excluded from the derived search index and removes their indexed rows. */
  excludeSearchSessions(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return Promise.resolve()
    this.searchExcluded ??= new Set()
    for (const sessionId of sessionIds) this.searchExcluded.add(sessionId)
    if (this.searchInCore) {
      this.coreSearch?.exclude(sessionIds)
      return Promise.resolve()
    }
    return this.request<null>({ op: 'excludeSearchSessions', sessionIds: [...sessionIds] }).then(
      () => undefined,
    )
  }

  /** Re-includes previously excluded sessions so they are indexed again in the background. */
  includeSearchSessions(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return Promise.resolve()
    if (this.searchExcluded) {
      for (const sessionId of sessionIds) this.searchExcluded.delete(sessionId)
    }
    if (this.searchInCore) {
      this.coreSearch?.include(sessionIds)
      return Promise.resolve()
    }
    return this.request<null>({ op: 'includeSearchSessions', sessionIds: [...sessionIds] }).then(
      () => undefined,
    )
  }

  /**
   * Rebuilds and compacts the derived search index online without modifying threads.db.
   * Closes the reader worker's read-only search handle first so Windows can unlink the old file.
   */
  async rebuildSearchIndex(excludedSessionIds?: readonly string[]): Promise<void> {
    if (excludedSessionIds !== undefined) {
      this.searchExcluded = new Set(excludedSessionIds)
    }
    const excluded = this.searchExcluded ? [...this.searchExcluded] : undefined
    await this.coreReady
    if (await this.coreSearch?.rebuild(excluded)) return
    this.searchRebuildDepth++
    try {
      if (this.reader) {
        await this.sendReader<null>({ op: 'closeSearchReader' }).catch(() => undefined)
      }
      await this.request<null>({
        op: 'rebuildSearchIndex',
        ...(excluded !== undefined ? { excludedSessionIds: excluded } : {}),
      })
    } finally {
      this.searchRebuildDepth--
      if (this.searchRebuildDepth === 0) this.drainReaderQueue()
    }
  }

  /** Releases unused SQLite page caches on open writer and reader workers while idle. */
  async shrinkMemory(): Promise<void> {
    if (this.stopped || this.closing) return
    const tasks: Promise<unknown>[] = []
    this.coreSearch?.shrinkMemory()
    if (!this.writer.retired) {
      tasks.push(this.send<null>(this.writer, { op: 'shrinkMemory' }).catch(() => undefined))
    }
    const reader = this.reader
    if (reader && !reader.retired) {
      tasks.push(this.send<null>(reader, { op: 'shrinkMemory' }).catch(() => undefined))
    }
    if (tasks.length > 0) await Promise.all(tasks)
  }

  /** Waits for the requests in flight, folds the WAL into the file and stops the workers. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      const reader = this.reader
      this.reader = null
      if (reader) reader.retired = true
      const starting = this.starting && this.retire(this.starting)
      this.writer.retired = true
      const slots = reader ? [reader, this.writer] : [this.writer]
      if (!this.stopped) {
        this.stopped = 'The thread store is closed'
        if (this.coreSearch) await this.closeCoreSearch(this.coreSearch)
        // Post close to the reader first so an idle reader releases its snapshot ahead of the
        // writer's WAL checkpoint, while bounding both workers under one timeout window.
        const closing = slots.map((slot) => this.closeSlot(slot))
        this.failReaderQueues(new ThreadStoreError('The thread store is closed', 'unavailable'))
        await Promise.all(
          slots.map(async (slot, index) => {
            await closing[index]
            this.fail(slot, new ThreadStoreError('The thread store is closed', 'unavailable'))
            await slot.worker.terminate()
          }),
        )
        await starting
        return
      }
      this.stop('The thread store is closed')
      void this.coreSearch?.close()
      if (reader)
        this.fail(reader, new ThreadStoreError('The thread store is closed', 'unavailable'))
      await Promise.all([starting, ...slots.map((slot) => slot.worker.terminate())])
    })()
    return this.closing
  }

  /**
   * Once it was told of the last writes, and ahead of the writer, so that the writer's is the last
   * connection and folds the WAL. What it does not get done it finds when it starts again.
   */
  private async closeCoreSearch(search: CoreSearch): Promise<void> {
    const closed = Promise.allSettled(this.allWrites()).then(() => search.close())
    await this.inTime(closed, 'The search index', MOST_CORE_CLOSE_MS)
  }

  private async closeSlot(slot: Slot): Promise<void> {
    const closed = this.post<null>(slot, { op: 'close' }).catch((error: unknown) => {
      this.options.log('warn', `Closing the thread database failed: ${(error as Error).message}`)
    })
    await this.inTime(closed, `The thread ${slot.kind}`)
  }

  private async inTime(
    closed: Promise<unknown>,
    what: string,
    most = this.options.closeTimeoutMs ?? 2_000,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), most)
    })
    const outcome = await Promise.race([closed, timeout])
    if (timer) clearTimeout(timer)
    if (outcome === 'timeout')
      this.options.log('warn', `${what} did not close in time; stopping it`)
  }
}
