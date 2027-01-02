// The thread worker's work, apart from the worker itself so tests can run it in their own thread.

import path from 'node:path'
import type { ArtifactCall } from '../artifacts/model'
import { BotRecordsService } from '../bots/records/service'
import { INDEX_FILE, SearchIndex } from '../search/index'
import { Indexer, type IndexerOptions } from '../search/indexer'
import { IndexReads } from '../search/reads'
import { startWalFolding, type WalFoldingOptions } from '../wal'
import { ThreadDb, ThreadDbError } from './db'
import { DiffCompactor, type DiffCompactorOptions } from './diff-compactor'
import type { WriteMarks } from './model'
import type { ThreadReply, ThreadRequest, ThreadWorkerData } from './protocol'
import { prepareTransferable } from './transfer'

/** How long after the start the media files a crash left behind are removed. */
const BLOB_SWEEP_DELAY_MS = 60_000
/** How long after its last request a worker lets its page caches go, also while the host works. */
const CACHE_IDLE_MS = 30_000

/**
 * Opens the database at `file`, reports how with a `ready` reply, and returns the handler that
 * answers each request in the order it arrives.
 */
export function startThreadService(
  {
    file,
    contentDir,
    reader,
    storage,
    deferSearchIndex,
    excludedSearchSessions,
    searchInCore,
    coordinateSearchReader,
    suspendSearchReader,
  }: ThreadWorkerData,
  reply: (message: ThreadReply, transfer?: readonly ArrayBuffer[]) => void,
  now?: () => number,
  indexing?: IndexerOptions,
  compaction?: DiffCompactorOptions,
  walFolding?: WalFoldingOptions,
): (request: ThreadRequest) => void {
  const log = (level: 'info' | 'warn' | 'error', message: string): void =>
    reply({ type: 'log', level, message })
  let db: ThreadDb | null = null
  try {
    db = reader
      ? ThreadDb.openReader(file, log, storage)
      : ThreadDb.open(file, log, now, contentDir, storage)
    reply({ type: 'ready', status: db.status })
  } catch (error) {
    log('error', `Could not open the thread database: ${(error as Error).message}`)
    reply({ type: 'ready', status: 'unavailable' })
  }
  // The search index lives beside the database: the writer keeps it current, and each worker
  // answers searches from it.
  const indexFile = path.join(path.dirname(file), INDEX_FILE)
  let indexer: Indexer | null = null
  let reads: IndexReads | null = null
  let diffCompactor: DiffCompactor | null = null
  let stopWalFolding: (() => void) | null = null
  let blobSweep: ReturnType<typeof setTimeout> | null = null
  let closed = false
  let nextReaderToken = 1
  const readerAcks = new Map<number, () => void>()
  const controlSearchReader = (action: 'suspend' | 'resume'): Promise<void> => {
    if (!coordinateSearchReader || closed) return Promise.resolve()
    const token = nextReaderToken++
    return new Promise<void>((resolve) => {
      readerAcks.set(token, resolve)
      reply({ type: 'searchReader', action, token })
    })
  }
  const openSearch = (threads: ThreadDb, excluded: string[] | undefined): void => {
    try {
      if (!reader) {
        const index = SearchIndex.open(indexFile, log)
        SearchIndex.removeObsolete(path.dirname(file))
        const indexerOptions: IndexerOptions = {
          ...indexing,
          ...(excluded !== undefined ? { excludedSessionIds: excluded } : {}),
          beforeRebuild: async () => {
            await indexing?.beforeRebuild?.()
            await controlSearchReader('suspend')
          },
          afterRebuild: async () => {
            await controlSearchReader('resume')
            await indexing?.afterRebuild?.()
          },
        }
        indexer = new Indexer(threads, index, indexFile, log, indexerOptions)
        if (!deferSearchIndex || excluded !== undefined) indexer.start()
      }
      reads = new IndexReads(indexFile, threads, log, indexer)
      if (reader && suspendSearchReader) reads.suspend()
    } catch (error) {
      log('error', `Search is unavailable, its index did not open: ${(error as Error).message}`)
    }
  }
  if (db) {
    if (!searchInCore) openSearch(db, excludedSearchSessions)
    if (!reader) {
      diffCompactor = new DiffCompactor(db, log, compaction)
      diffCompactor.start()
      const writer = db
      blobSweep = setTimeout(() => {
        try {
          const removed = writer.sweepBlobs()
          if (removed > 0) log('info', `Removed ${removed} media files no session names`)
        } catch (error) {
          log('warn', `Could not sweep the media files: ${(error as Error).message}`)
        }
      }, BLOB_SWEEP_DELAY_MS)
      blobSweep.unref()
      stopWalFolding = startWalFolding(
        {
          'thread database': (minBytes) => writer.foldWal(minBytes),
          'search index': (minBytes) => indexer?.current()?.foldWal(minBytes),
        },
        log,
        walFolding,
      )
    }
  }
  let recoveries = db?.recoveries ?? 0
  const bots = reader ? null : new BotRecordsService(path.dirname(file), log)
  const shrinkCaches = (): void => {
    if (closed) return
    db?.shrinkMemory()
    if (reads) reads.shrinkMemory()
    else indexer?.current()?.shrinkMemory()
    bots?.shrinkMemory()
  }
  const cacheIdle = setTimeout(shrinkCaches, CACHE_IDLE_MS)
  cacheIdle.unref()
  return (request) => {
    if (request.op === 'searchReaderAck') {
      const resolve = readerAcks.get(request.token)
      readerAcks.delete(request.token)
      resolve?.()
      return
    }
    if (request.op === 'shrinkMemory') {
      shrinkCaches()
      // The host asks only while no agent works, which is when this thread may collect too.
      globalThis.gc?.()
      reply({ type: 'result', id: request.id, value: null })
      return
    }
    cacheIdle.refresh()
    if (request.op === 'bots') {
      reply(
        bots?.answer(request.id, request.call) ?? {
          type: 'error',
          id: request.id,
          message: 'The Bots database is read by the thread writer',
          code: 'unavailable',
        },
      )
      return
    }
    if (request.op === 'close') bots?.close()
    if (!db) {
      reply({
        type: 'error',
        id: request.id,
        message: 'The thread database is not open',
        code: 'unavailable',
        text: { key: 'threadDb.notOpen' },
      })
      return
    }
    if (request.op === 'openSearchIndex') {
      if (!indexer) openSearch(db, request.excludedSessionIds)
      reply({ type: 'result', id: request.id, value: null })
      return
    }
    if (request.op === 'rebuildSearchIndex') {
      if (!indexer) {
        reply({
          type: 'error',
          id: request.id,
          message: 'The search index is not open',
          code: 'unavailable',
          text: { key: 'threadDb.searchNotOpen' },
        })
        return
      }
      void indexer.rebuild(request.excludedSessionIds).then(
        () => {
          reply({ type: 'result', id: request.id, value: null })
        },
        (error: unknown) => {
          const known = error instanceof ThreadDbError ? error : null
          reply({
            type: 'error',
            id: request.id,
            message: (error as Error).message,
            code: known?.code ?? null,
            ...(known?.data ? { data: known.data } : {}),
            ...(known?.text ? { text: known.text } : {}),
          })
        },
      )
      return
    }
    if (request.op === 'close') {
      closed = true
      for (const resolve of readerAcks.values()) resolve()
      readerAcks.clear()
      stopWalFolding?.()
      if (blobSweep) clearTimeout(blobSweep)
      clearTimeout(cacheIdle)
    }
    try {
      const answered = run(db, request, indexer, reads, diffCompactor)
      reply(
        {
          type: 'result',
          id: request.id,
          value: answered.value,
          ...(answered.encoding ? { encoding: answered.encoding } : {}),
        },
        answered.transfer,
      )
    } catch (error) {
      const known = error instanceof ThreadDbError ? error : null
      reply({
        type: 'error',
        id: request.id,
        message: (error as Error).message,
        code: known?.code ?? null,
        ...(known?.data ? { data: known.data } : {}),
        ...(known?.text ? { text: known.text } : {}),
      })
    }
    if (db.recoveries !== recoveries) {
      recoveries = db.recoveries
      indexer?.recovered()
      diffCompactor?.recovered()
      reply({ type: 'recovered' })
    }
  }
}

interface RunResult {
  value: unknown
  encoding?: 'thread-load'
  transfer?: readonly ArrayBuffer[]
}

function run(
  db: ThreadDb,
  request: Exclude<
    ThreadRequest,
    | { op: 'openSearchIndex' }
    | { op: 'rebuildSearchIndex' }
    | { op: 'bots' }
    | { op: 'searchReaderAck' }
    | { op: 'shrinkMemory' }
  >,
  indexer: Indexer | null,
  reads: IndexReads | null,
  diffCompactor: DiffCompactor | null,
): RunResult {
  switch (request.op) {
    case 'load':
      return encodedResult(db.loadEncoded(request.sessionId))
    case 'window':
      return encodedResult(db.windowEncoded(request.sessionId, request.linkless))
    case 'blob': {
      // 大于阈值的二进制附件使用 Transferable 零拷贝回传宿主线程。
      const blob = db.blob(request.sessionId, request.hash)
      if (!blob) return { value: null }
      const { view, transfer } = prepareTransferable(blob.data)
      return {
        value: transfer ? { ...blob, data: view } : blob,
        ...(transfer ? { transfer: [transfer] } : {}),
      }
    }
    default:
      return { value: runPlain(db, request, indexer, reads, diffCompactor) }
  }
}

// 大线程条目以分片原始 JSON UTF-8 + Transferable 零拷贝回传，避免 worker 解析、巨型单块拼接与 Structured Clone 双重编解码。
function encodedResult(loaded: ReturnType<ThreadDb['loadEncoded']>): RunResult {
  if (!loaded) return { value: null }
  if (loaded.kind === 'parsed') return { value: loaded.thread }
  const transfers: ArrayBuffer[] = []
  const seen = new Set<ArrayBuffer>()
  const entryChunks = loaded.payload.entryChunks.map((chunk) => {
    const { view, transfer } = prepareTransferable(chunk)
    if (transfer && !seen.has(transfer)) {
      seen.add(transfer)
      transfers.push(transfer)
    }
    return view
  })
  return {
    value: { ...loaded.payload, entryChunks },
    encoding: 'thread-load',
    ...(transfers.length > 0 ? { transfer: transfers } : {}),
  }
}

function runPlain(
  db: ThreadDb,
  request: Exclude<
    ThreadRequest,
    | { op: 'load' }
    | { op: 'window' }
    | { op: 'blob' }
    | { op: 'openSearchIndex' }
    | { op: 'rebuildSearchIndex' }
    | { op: 'bots' }
    | { op: 'searchReaderAck' }
    | { op: 'shrinkMemory' }
  >,
  indexer: Indexer | null,
  reads: IndexReads | null,
  diffCompactor: DiffCompactor | null,
): unknown {
  switch (request.op) {
    case 'page':
      return db.page(
        request.sessionId,
        request.before,
        request.from,
        request.images,
        request.digest,
      )
    case 'pageWindow':
      return db.pageWindow(
        request.sessionId,
        request.before,
        request.options,
        request.images,
        request.digest,
      )
    case 'tail':
      return db.tail(request.sessionId, request.from, request.images, request.digest)
    case 'entry':
      return db.entry(request.sessionId, request.entryId, request.images)
    case 'head':
      return db.head(request.sessionId)
    case 'latestTurnReply':
      return db.latestTurnReply(request.sessionId)
    case 'titleEntries':
      return db.titleEntries(request.sessionId)
    case 'byKind':
      return db.byKind(request.sessionId, request.kind)
    case 'history':
      return db.history(request.sessionId, request.before, request.limit, request.cutAt)
    case 'write': {
      const mark = (): number | null => db.threadState(request.sessionId)?.updatedAt ?? null
      const before = mark()
      const normalized = db.writeNormalized(request.sessionId, request.change)
      if (indexer) {
        indexer.written(
          request.sessionId,
          normalized ? { ...request.change, entries: normalized } : request.change,
          before,
        )
        return null
      }
      const after = mark()
      return after === null ? null : ({ before, after } satisfies WriteMarks)
    }
    case 'remove': {
      const sent = db.remove(request.sessionIds)
      indexer?.removed(request.sessionIds)
      return sent
    }
    case 'sentRefs':
      return db.sentRefs(request.after)
    case 'mentions':
      return db.mentions(request.sessionId, request.text)
    case 'outline':
      return db.outline(request.sessionId)
    case 'usages':
      return db.usages(request.sessionIds)
    case 'search':
      if (!reads)
        throw new ThreadDbError('The search index is not open', 'unavailable', undefined, {
          key: 'threadDb.searchNotOpen',
        })
      return reads.find(request.words)
    case 'find':
      if (!reads)
        throw new ThreadDbError('The search index is not open', 'unavailable', undefined, {
          key: 'threadDb.searchNotOpen',
        })
      return reads.findIn(request.sessionId, request.words, request.limit, request.messagesOnly)
    case 'snippets':
      if (!reads)
        throw new ThreadDbError('The search index is not open', 'unavailable', undefined, {
          key: 'threadDb.searchNotOpen',
        })
      return reads.snippets(request.words, request.picks)
    case 'outputs':
      return db.outputs(request.sessionId, request.accountId ?? null)
    case 'setOutlineTitles':
      return db.setOutlineTitles(request.sessionId, request.titles)
    case 'origins':
      return db.origins(request.sessionId)
    case 'putOrigin':
      db.putOrigin(request.sessionId, request.origin)
      return null
    case 'routine':
      return db.routine(request.call)
    case 'task':
      return db.task(request.call)
    case 'autofix':
      return db.autofix(request.call)
    case 'artifact':
      return artifact(db, request.call)
    case 'runtime':
      return db.runtime(request.call)
    case 'closeSearchReader':
      if (request.suspend) reads?.suspend()
      else reads?.close()
      return null
    case 'resumeSearchReader':
      reads?.resume()
      return null
    case 'setSearchExcluded':
      indexer?.setExcluded(request.sessionIds, true)
      return null
    case 'excludeSearchSessions':
      indexer?.exclude(request.sessionIds)
      return null
    case 'includeSearchSessions':
      indexer?.include(request.sessionIds)
      return null
    case 'close':
      diffCompactor?.stop()
      // The threads first: the index is made again from them.
      db.close()
      indexer?.stop()
      reads?.close()
      return null
  }
}

function artifact(db: ThreadDb, call: ArtifactCall): unknown {
  switch (call.name) {
    case 'list':
      return db.listArtifacts(call.params)
    case 'get':
      return db.getArtifact(call.params)
    case 'versions':
      return db.artifactVersions(call.params)
    case 'create':
      return db.createArtifact(call.params)
    case 'write':
      return db.writeArtifact(call.params)
    case 'restore':
      return db.restoreArtifact(call.params)
    case 'rename':
      db.renameArtifact(call.params)
      return null
    case 'delete':
      return db.deleteArtifact(call.params)
    case 'undelete':
      return db.undeleteArtifact(call.params.id, call.params.accountId ?? null)
    case 'erase':
      db.eraseArtifact(call.params.id, call.params.accountId ?? null)
      return null
    case 'purge':
      return db.purgeArtifacts(call.params.before)
    case 'threads':
      return db.artifactThreads(call.params)
    case 'addThread':
      return db.addThread(call.params)
    case 'reply':
      return db.replyThread(call.params)
    case 'resolve':
      return db.resolveThread(call.params)
    case 'deleteThread':
      return db.deleteThread(call.params)
    case 'deleteComment':
      return db.deleteComment(call.params)
    case 'editComment':
    case 'markThreadChanged':
    case 'commentBatches':
    case 'activeCommentBatches':
    case 'startCommentBatch':
    case 'settleCommentBatch':
    case 'promoteCommentBatch':
    case 'dismissCommentBatch':
      return db.commentBatchCall(call)
    case 'see':
      return db.seeArtifact(call.params)
    case 'markSent':
      return db.markThreadsSent(call.params)
    case 'reanchor':
      return db.reanchorThreads(call.params)
    case 'claimOwners':
      return db.claimArtifactOwners(call.params.owners)
    case 'hiddenIds':
      return db.hiddenArtifactIds(call.params.accountId)
    case 'briefs':
      return db.artifactBriefs()
  }
}
