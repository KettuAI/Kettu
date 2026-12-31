import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { SearchIndex } from '../search/index'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadDb } from './db'
import { EMPTY_SESSION, type ThreadWrite } from './model'
import type { ThreadReply, ThreadWorkerData } from './protocol'
import { startThreadService } from './service'
import { decodeThreadLoad, ThreadStore, type ThreadWorker } from './store'
import { detachableBuffer, prepareTransferable, TRANSFER_THRESHOLD_BYTES } from './transfer'

const dirs: string[] = []
const stores: ThreadStore[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Holds the close timeouts still until a test moves the clock; the workers run on setImmediate. */
function holdTimeouts(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
}

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-thread-store-'))
  dirs.push(dir)
  return path.join(dir, 'threads.db')
}

const user = (id: string): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text: id }],
})
const change = (...ids: string[]): ThreadWrite => ({
  head: { agentId: 'fake-agent', acpSessionId: 'acp' },
  entries: ids.map((id, pos) => ({ pos, entry: user(id) })),
})

/** The worker, whose exit a test can cause as a crash would. */
interface Crashable extends ThreadWorker {
  crash(): void
}

function crashable(worker: ThreadWorker): Crashable {
  let exit: ((error: Error | null) => void) | null = null
  let gone = false
  return {
    postMessage: (request) => {
      if (!gone) worker.postMessage(request)
    },
    onMessage: (listener) => worker.onMessage((reply) => !gone && listener(reply)),
    onExit: (listener) => {
      exit = listener
      worker.onExit((error) => !gone && listener(error))
    },
    terminate: () => worker.terminate(),
    crash: () => {
      gone = true
      void worker.terminate()
      exit?.(new Error('exited with code 1'))
    },
  }
}

/** A worker that answers in order, as a thread does, and holds a full load until `release`. */
function busy(worker: ThreadWorker, held: Promise<void>): ThreadWorker {
  let queue = Promise.resolve()
  return {
    ...worker,
    postMessage: (request) => {
      queue = queue.then(async () => {
        if (request.op === 'load') await held
        worker.postMessage(request)
      })
    },
  }
}

function open(createWorker: (data: ThreadWorkerData) => ThreadWorker): ThreadStore {
  const store = new ThreadStore({ file: tempFile(), createWorker, log: () => {} })
  stores.push(store)
  return store
}

it('starts one reader on demand and retires it without consuming crash retries', async () => {
  const logs: string[] = []
  const reads: string[] = []
  let started = 0
  let terminated = 0
  const store = new ThreadStore({
    file: tempFile(),
    readerIdleTimeoutMs: 100,
    log: (_level, message) => logs.push(message),
    createWorker(data) {
      const inner = inThreadWorker(data)
      if (!data.reader) return inner
      started++
      return {
        ...inner,
        postMessage(request) {
          reads.push(request.op)
          inner.postMessage(request)
        },
        async terminate() {
          terminated++
          await inner.terminate()
        },
      }
    },
  })
  stores.push(store)
  await store.ready
  await store.write('one', change('first'))
  await store.shrinkMemory()
  await store.rebuildSearchIndex()
  expect(started).toBe(0)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })

  for (let cycle = 1; cycle <= 5; cycle++) {
    await Promise.all([store.head('one'), store.tail('one', 0)])
    await new Promise((resolve) => setImmediate(resolve))
    expect(started).toBe(cycle)
    const page = store.page('one')
    expect(reads.at(-1)).toBe('page')
    vi.advanceTimersByTime(100)
    expect(terminated).toBe(cycle - 1)
    expect((await page)?.entries[0]?.id).toBe('first')
    vi.advanceTimersByTime(60)
    await store.shrinkMemory()
    vi.advanceTimersByTime(40)
    expect(terminated).toBe(cycle)
    await store.shrinkMemory()
    expect(started).toBe(cycle)
  }
  expect(logs).toEqual([])
})

async function retiringReader(): Promise<{
  store: ThreadStore
  events: string[]
  writerExit: Promise<void>
  release(): void
  suspend(): void
}> {
  holdTimeouts()
  const events: string[] = []
  const gate = Promise.withResolvers<void>()
  const writer = Promise.withResolvers<(reply: ThreadReply) => void>()
  const writerExit = Promise.withResolvers<void>()
  const store = new ThreadStore({
    file: tempFile(),
    readerIdleTimeoutMs: 50,
    closeTimeoutMs: 100,
    log: (level, message) => {
      if (level === 'error') events.push(message)
    },
    createWorker(data) {
      const inner = inThreadWorker(data, { startDelayMs: 60_000, retryMs: 200, sliceRestMs: 0 })
      const kind = data.reader ? 'reader' : 'writer'
      events.push(`${kind}:start`)
      return {
        onMessage(listener) {
          if (!data.reader) writer.resolve(listener)
          inner.onMessage(listener)
        },
        onExit: inner.onExit,
        postMessage(request) {
          if (request.op === 'searchReaderAck' && !request.ok)
            events.push(`failed:${request.error}`)
          else events.push(`${kind}:${request.op}`)
          inner.postMessage(request)
        },
        async terminate() {
          if (data.reader) await gate.promise
          await inner.terminate()
          events.push(`${kind}:exit`)
          if (!data.reader) writerExit.resolve()
        },
      }
    },
  })
  stores.push(store)
  await store.ready
  await store.head('one')
  await new Promise((resolve) => setImmediate(resolve))
  await store.search(['one'])
  expect(events).toContain('reader:search')
  events.length = 0
  vi.advanceTimersByTime(50)
  const emit = await writer.promise
  return {
    store,
    events,
    writerExit: writerExit.promise,
    release: gate.resolve,
    suspend: () => emit({ type: 'searchReader', action: 'suspend', token: 1 }),
  }
}

it('defers the search rebuild ack until the idle reader exits without blocking writer reads', async () => {
  const { store, events, release, suspend } = await retiringReader()
  try {
    suspend()
    await store.head('one')
    expect(events).toEqual(['writer:head'])
  } finally {
    release()
  }
  await new Promise((resolve) => setImmediate(resolve))
  expect(events).toEqual(['writer:head', 'reader:exit', 'writer:searchReaderAck'])
})

it('does not finish close while an idle reader still holds its database handles', async () => {
  const { store, events, writerExit, release } = await retiringReader()
  const closing = store.close().then(() => events.push('closed'))
  try {
    await writerExit
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).not.toContain('closed')
  } finally {
    release()
    await closing
  }
  expect(events.slice(-2)).toEqual(['reader:exit', 'closed'])
})

it('fails the pending rebuild token exactly once when the reader exit times out', async () => {
  const { store, events, release, suspend } = await retiringReader()
  try {
    suspend()
    const failed = expect(store.rebuildSearchIndex()).rejects.toThrow('did not stop in time')
    await vi.advanceTimersByTimeAsync(100)
    await failed
    expect(events).toEqual(['failed:The retiring thread reader did not stop in time'])
  } finally {
    release()
  }
  await new Promise((resolve) => setImmediate(resolve))
  expect(events).toEqual(['failed:The retiring thread reader did not stop in time', 'reader:exit'])
})

it('retries automatic index repair after a retirement timeout without unlinking the live index', async () => {
  const { store, events, release } = await retiringReader()
  const remove = vi.spyOn(SearchIndex, 'remove')
  vi.spyOn(SearchIndex.prototype, 'apply').mockImplementationOnce(() => {
    throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 })
  })
  try {
    await store.write('one', change('recover-after-timeout'))
    await vi.advanceTimersByTimeAsync(0)
    await store.shrinkMemory()
    await vi.advanceTimersByTimeAsync(100)
    await store.shrinkMemory()
    expect(events).toContain('failed:The retiring thread reader did not stop in time')
    expect(events).toContainEqual(expect.stringContaining('Could not make the search index again'))
    expect(remove).not.toHaveBeenCalled()
  } finally {
    release()
  }
  await new Promise((resolve) => setImmediate(resolve))
  expect(events).not.toContain('writer:searchReaderAck')
  vi.advanceTimersByTime(200)
  vi.useRealTimers()
  await vi.waitFor(async () => {
    expect(remove).toHaveBeenCalledTimes(1)
    const found = await store.search(['recover-after-timeout'])
    expect(found.candidates.map((hit) => hit.sessionId)).toEqual(['one'])
  })
})

it('serves cold reads on the writer and closes a reader still opening', async () => {
  const operations: string[] = []
  let readers = 0
  const store = open((data) => {
    const inner = inThreadWorker(data)
    if (data.reader) readers++
    return {
      ...inner,
      onMessage(listener) {
        inner.onMessage((reply) => {
          if (data.reader && reply.type === 'ready') return
          listener(reply)
        })
      },
      postMessage(request) {
        operations.push(`${data.reader ? 'reader' : 'writer'}:${request.op}`)
        inner.postMessage(request)
      },
    }
  })
  await store.ready
  await Promise.all([store.head('one'), store.tail('two', 0)])
  expect(readers).toBe(1)
  expect(operations).toEqual(['writer:head', 'writer:tail'])
  await store.close()
  expect(operations.slice(-2)).toEqual(['reader:close', 'writer:close'])
})

it('starts its workers again after they exit, and answers the requests after that', async () => {
  const workers: Crashable[] = []
  const store = open((data) => {
    const worker = crashable(inThreadWorker(data))
    workers.push(worker)
    return worker
  })
  await store.ready
  await store.write('s1', change('u0'))
  expect((await store.page('s1'))?.entries.map((e) => e.id)).toEqual(['u0'])
  for (const worker of [...workers]) worker.crash()
  await store.write('s1', change('u0', 'u1'))
  expect((await store.page('s1'))?.entries.map((e) => e.id)).toEqual(['u0', 'u1'])
  expect((await store.load('s1'))?.entries).toHaveLength(2)
})

it('answers a page read while a full load is still running', async () => {
  let release = (): void => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const store = open((data) => busy(inThreadWorker(data), held))
  await store.ready
  await store.write('s1', change('u0'))
  await store.write('s2', change('v0'))
  const load = store.load('s1')
  // The load is held until `release`, so a page read that waited for it would never answer.
  expect(await store.page('s2')).toMatchObject({ entries: [{ id: 'v0' }] })
  release()
  expect((await load)?.entries).toHaveLength(1)
})

it('lets the event loop run between the chunks of a thread it decodes', async () => {
  const chunk = (from: number): Uint8Array =>
    new TextEncoder().encode(
      JSON.stringify([0, 1].map((i) => ({ pos: from + i, entry: user(`u${from + i}`) }))),
    )
  const order: string[] = []
  const decoded = decodeThreadLoad(
    {
      sessionId: 's1',
      head: { agentId: 'fake-agent', acpSessionId: 'acp' },
      session: EMPTY_SESSION,
      entryChunks: [chunk(0), chunk(2), chunk(4)],
      entryCount: 6,
      setAside: [],
    },
    () => {},
  ).then((thread) => {
    order.push('decoded')
    return thread
  })
  setImmediate(() => order.push('other work'))
  expect((await decoded)?.entries.map((item) => item.entry.id)).toEqual([
    'u0',
    'u1',
    'u2',
    'u3',
    'u4',
    'u5',
  ])
  expect(order).toEqual(['other work', 'decoded'])
})

it('reads what a write of the same session sent before it stored', async () => {
  const store = open((data) => inThreadWorker(data))
  await store.ready
  await store.write('s1', change('u0'))
  void store.write('s1', change('u0', 'u1'))
  expect((await store.page('s1'))?.entries.map((e) => e.id)).toEqual(['u0', 'u1'])
})

it('searches what was written through the reader, and reads the text around a match', async () => {
  const store = open((data) => inThreadWorker(data, { startDelayMs: 0, sliceRestMs: 0 }))
  await store.ready
  void store.write('s1', change('find me', 'other'))
  void store.write('s2', change('nothing'))
  let answer = await store.search(['find'])
  for (let tries = 0; answer.candidates.length === 0 && tries < 500; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    answer = await store.search(['find'])
  }
  expect(answer.candidates.map((c) => [c.sessionId, c.pos, c.matches])).toEqual([['s1', 0, 1]])
  const [snippet] = await store.snippets(['find'], [{ sessionId: 's1', pos: 0 }])
  expect(snippet).toMatchObject({ entryId: 'find me', role: 'user', snippet: 'find me' })
})

it('reads stored usages after pending writes for those sessions settle', async () => {
  const store = open((data) => inThreadWorker(data))
  await store.ready
  const usage = {
    used: 5_000,
    size: 128_000,
    cost: { amount: 0.15, currency: 'USD' },
    tokens: {
      total: 10_000,
      input: 8_000,
      output: 2_000,
      thought: null,
      cacheRead: null,
      cacheWrite: null,
    },
  }
  void store.write('s1', {
    ...change('u0'),
    session: {
      title: null,
      config: [],
      commands: [],
      usage,
      subagent: null,
      context: null,
      sideChat: null,
      speed: null,
      lastRequest: null,
    },
  })
  expect(await store.usages(['s1', 's-missing'])).toEqual({
    s1: { ...usage, cost: { amount: 0.15, currency: 'USD', source: 'reported' } },
    's-missing': null,
  })
  // 缺失协议层费用时通过 worker 通道聚合 turn_end.usage.costUsd 兜底
  void store.write('s2', {
    head: { agentId: 'antigravity', acpSessionId: 'acp-2' },
    session: {
      title: null,
      config: [],
      commands: [],
      usage: { ...usage, cost: null },
      subagent: null,
      context: null,
      sideChat: null,
      speed: null,
      lastRequest: null,
    },
    entries: [
      { pos: 0, entry: { kind: 'user', id: 'u0', content: [{ type: 'text', text: 'hi' }] } },
      {
        pos: 1,
        entry: {
          kind: 'turn_end',
          id: 'e1',
          stopReason: 'end_turn',
          durationMs: 500,
          usage: {
            models: [
              {
                model: 'gemini-4-neon',
                input: 1000,
                output: 500,
                cacheRead: 0,
                cacheWrite: 0,
                costUsd: 0.32,
              },
            ],
            costUsd: 0.32,
          },
        },
      },
    ],
  })
  expect(await store.usages(['s2'])).toEqual({
    s2: {
      ...usage,
      cost: { amount: 0.32, currency: 'USD', source: 'estimated' },
    },
  })
  expect(await store.usages([])).toEqual({})
})

it('closes reader and writer workers in parallel and rejects new requests during close', async () => {
  holdTimeouts()
  const closeOrder: ('reader' | 'writer')[] = []
  let releaseReaderClose = (): void => {}
  const readerHeld = new Promise<void>((resolve) => {
    releaseReaderClose = resolve
  })
  let readerReadyResolve = (): void => {}
  const readerReady = new Promise<void>((resolve) => {
    readerReadyResolve = resolve
  })
  const logs: string[] = []
  const store = new ThreadStore({
    file: tempFile(),
    closeTimeoutMs: 500,
    log: (_level, message) => logs.push(message),
    createWorker: (data) => {
      const inner = inThreadWorker(data)
      const kind = data.reader ? 'reader' : 'writer'
      return {
        ...inner,
        onMessage: (listener) =>
          inner.onMessage((reply) => {
            if (kind === 'reader' && reply.type === 'ready') readerReadyResolve()
            listener(reply)
          }),
        postMessage: (request) => {
          if (request.op === 'close') {
            closeOrder.push(kind)
            if (kind === 'reader') {
              // Reader close only completes once writer has also received close, proving parallelism.
              void readerHeld.then(() => inner.postMessage(request))
              return
            }
            releaseReaderClose()
          }
          inner.postMessage(request)
        },
      }
    },
  })
  stores.push(store)
  await store.ready
  await store.head('s1')
  await readerReady
  // Wait one tick so ThreadStore assigns `this.reader` after `slot.ready` resolves.
  await new Promise((resolve) => setImmediate(resolve))

  const closing = store.close()
  await expect(store.write('s1', change('after-close'))).rejects.toThrow(
    'The thread store is closed',
  )
  await closing
  expect(closeOrder).toEqual(['reader', 'writer'])
  expect(logs).toEqual([])
})

it('terminates a fast reader while waiting on a hung writer and bounds double hangs to one timeout', async () => {
  holdTimeouts()
  let readerReadyResolve = (): void => {}
  const readerReady = new Promise<void>((resolve) => {
    readerReadyResolve = resolve
  })
  const terminated: ('reader' | 'writer')[] = []
  const logs: string[] = []
  let readerTerminatedResolve = (): void => {}
  const readerTerminated = new Promise<void>((resolve) => {
    readerTerminatedResolve = resolve
  })
  const store = new ThreadStore({
    file: tempFile(),
    closeTimeoutMs: 80,
    log: (_level, message) => logs.push(message),
    createWorker: (data) => {
      const inner = inThreadWorker(data)
      const kind = data.reader ? 'reader' : 'writer'
      return {
        ...inner,
        onMessage: (listener) =>
          inner.onMessage((reply) => {
            if (kind === 'reader' && reply.type === 'ready') readerReadyResolve()
            listener(reply)
          }),
        postMessage: (request) => {
          // Writer ignores close so it hits closeTimeoutMs; reader closes immediately.
          if (request.op === 'close' && kind === 'writer') return
          inner.postMessage(request)
        },
        terminate: async () => {
          terminated.push(kind)
          await inner.terminate()
          if (kind === 'reader') readerTerminatedResolve()
        },
      }
    },
  })
  stores.push(store)
  await store.ready
  await store.head('s1')
  await readerReady
  await new Promise((resolve) => setImmediate(resolve))

  const closing = store.close()
  // The clock has not moved, so the reader stops without waiting for the writer's timeout.
  await readerTerminated
  expect(terminated).toEqual(['reader'])
  expect(logs).toEqual([])
  await vi.advanceTimersByTimeAsync(80)
  await closing
  expect(terminated).toEqual(['reader', 'writer'])
  expect(logs).toContain('The thread writer did not close in time; stopping it')

  // When both workers hang on close, both time out under one closeTimeoutMs window.
  let reader2ReadyResolve = (): void => {}
  const reader2Ready = new Promise<void>((resolve) => {
    reader2ReadyResolve = resolve
  })
  const bothLogs: string[] = []
  const bothTerminated: ('reader' | 'writer')[] = []
  const closeReceived: ('reader' | 'writer')[] = []
  const store2 = new ThreadStore({
    file: tempFile(),
    closeTimeoutMs: 180,
    log: (_level, message) => bothLogs.push(message),
    createWorker: (data) => {
      const inner = inThreadWorker(data)
      const kind = data.reader ? 'reader' : 'writer'
      return {
        ...inner,
        onMessage: (listener) =>
          inner.onMessage((reply) => {
            if (kind === 'reader' && reply.type === 'ready') reader2ReadyResolve()
            listener(reply)
          }),
        postMessage: (request) => {
          if (request.op === 'close') {
            closeReceived.push(kind)
            return
          }
          inner.postMessage(request)
        },
        terminate: async () => {
          bothTerminated.push(kind)
          await inner.terminate()
        },
      }
    },
  })
  stores.push(store2)
  await store2.ready
  await store2.head('s1')
  await reader2Ready
  await new Promise((resolve) => setImmediate(resolve))

  const closing2 = store2.close()
  await vi.advanceTimersByTimeAsync(179)
  expect(bothLogs).toEqual([])
  // One window ends both waits; timeouts one after the other would leave the writer waiting here.
  await vi.advanceTimersByTimeAsync(1)
  expect(closeReceived).toEqual(['reader', 'writer'])
  expect(bothLogs).toContain('The thread reader did not close in time; stopping it')
  expect(bothLogs).toContain('The thread writer did not close in time; stopping it')
  await closing2
  expect(bothTerminated).toHaveLength(2)
})

describe('Transferable 零拷贝辅助与大线程/Blob 回传', () => {
  it('detachableBuffer 与 prepareTransferable 避开小于 16KB 及共享底层缓冲（含 Node Buffer 切片）', () => {
    const small = new Uint8Array(TRANSFER_THRESHOLD_BYTES - 1)
    expect(detachableBuffer(small)).toBeNull()
    expect(prepareTransferable(small)).toEqual({ view: small, transfer: null })

    const exactOwned = new Uint8Array(TRANSFER_THRESHOLD_BYTES)
    exactOwned[0] = 0xab
    expect(detachableBuffer(exactOwned)).toBe(exactOwned.buffer)
    const direct = prepareTransferable(exactOwned)
    expect(direct.view).toBe(exactOwned)
    expect(direct.transfer).toBe(exactOwned.buffer)

    // 模拟从大池切片出的 Node Buffer 视图（byteOffset > 0）：不得直接 detach 外部缓冲，而是安全复制。
    const pool = new ArrayBuffer(TRANSFER_THRESHOLD_BYTES + 256)
    const slicedBuffer = Buffer.from(pool, 64, TRANSFER_THRESHOLD_BYTES)
    slicedBuffer[0] = 0x5c
    expect(detachableBuffer(slicedBuffer)).toBeNull()
    const copied = prepareTransferable(slicedBuffer)
    expect(copied.transfer).not.toBeNull()
    expect(copied.transfer).not.toBe(pool)
    expect(copied.view[0]).toBe(0x5c)
    expect(copied.view.byteOffset).toBe(0)
    expect(copied.view.byteLength).toBe(TRANSFER_THRESHOLD_BYTES)

    // SharedArrayBuffer 不可直接 transfer，需安全复制为普通 ArrayBuffer。
    const sab = new SharedArrayBuffer(TRANSFER_THRESHOLD_BYTES)
    const sabView = new Uint8Array(sab)
    sabView[1] = 0x77
    expect(detachableBuffer(sabView)).toBeNull()
    const fromSab = prepareTransferable(sabView)
    expect(fromSab.transfer).toBeInstanceOf(ArrayBuffer)
    expect(fromSab.view[1]).toBe(0x77)
  })

  it('op: blob（>=16KB）与大线程 op: load 均走 Transferable 零拷贝且结果与 ThreadDb.load 100% 一致', async () => {
    const file = tempFile()
    const observedTransfers: { op: string; encoding?: string; count: number }[] = []

    const createObservedWorker = (data: ThreadWorkerData): ThreadWorker => {
      let onMessage: ((reply: ThreadReply) => void) | null = null
      let onExit: ((error: Error | null) => void) | null = null
      let handle: ReturnType<typeof startThreadService> | null = null
      let stopped = false
      const pendingOps = new Map<number, string>()
      setImmediate(() => {
        if (stopped) return
        handle = startThreadService(data, (reply, transfer) => {
          if (reply.type === 'result') {
            const op = pendingOps.get(reply.id) ?? ''
            pendingOps.delete(reply.id)
            observedTransfers.push({
              op,
              encoding: reply.encoding,
              count: transfer?.length ?? 0,
            })
          }
          const cloned = structuredClone(
            reply,
            transfer?.length ? { transfer: [...transfer] } : undefined,
          )
          setImmediate(() => {
            if (!stopped) onMessage?.(cloned)
          })
        })
      })
      return {
        postMessage: (request) => {
          pendingOps.set(request.id, request.op)
          const copy = structuredClone(request)
          setImmediate(() => {
            if (!stopped) handle?.(copy)
          })
        },
        onMessage: (listener) => {
          onMessage = listener
        },
        onExit: (listener) => {
          onExit = listener
        },
        terminate: async () => {
          if (stopped) return
          stopped = true
          handle?.({ id: 0, op: 'close' })
          onExit?.(null)
        },
      }
    }

    const store = new ThreadStore({ file, createWorker: createObservedWorker, log: () => {} })
    stores.push(store)
    await store.ready

    // 1) 写入大小两个 blob，验证 blob 读回时仅 >=16KB 触发 Transferable，且 write 不会 detach 调用方持有的 blob。
    const largeHash = 'a'.repeat(64)
    const smallHash = 'b'.repeat(64)
    const missingHash = 'c'.repeat(64)
    const largeBlobBytes = new Uint8Array(24 * 1024)
    largeBlobBytes.fill(0x3a)
    const smallBlobBytes = new Uint8Array(128)
    smallBlobBytes.fill(0x1f)

    // 构造超过 16KB 的大线程：包含普通长文本、legacy bot context、图片 blob 引用、音频内联及缺失 blob 引用。
    const largeAudioBytes = Buffer.alloc(36 * 1024, 0x42)
    const largeAudioBase64 = largeAudioBytes.toString('base64')
    const legacyPreamble = [
      '<kettu-bot-context>',
      'You are Kettu Bot "Dev".',
      '</kettu-bot-context>',
      'Actual user question',
    ].join('\n')

    const entries: ThreadWrite['entries'] = [
      {
        pos: 0,
        entry: {
          kind: 'user',
          id: 'u-legacy',
          content: [{ type: 'text', text: legacyPreamble }],
        },
      },
      {
        pos: 1,
        entry: {
          kind: 'user',
          id: 'u-media',
          content: [
            { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: largeHash } },
            { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: missingHash } },
            {
              type: 'ref',
              ref: {
                kind: 'audio',
                mimeType: 'audio/mp3',
                data: largeAudioBase64,
                size: largeAudioBytes.byteLength,
                name: null,
              },
            },
          ],
        },
      },
    ]
    const pad = 'x'.repeat(1_200)
    for (let i = 0; i < 20; i++) {
      entries.push({
        pos: i + 2,
        entry: {
          kind: 'agent',
          id: `a-${i}`,
          markdown: `reply-${i}-${pad}`,
          attachments: [],
          streaming: false,
        },
      })
    }

    const writeChange: ThreadWrite = {
      head: { agentId: 'fake-agent', acpSessionId: 'acp-big' },
      entries,
      setAside: [{ pos: 99, entry: user('aside-1') }],
      blobs: [
        { hash: largeHash, mime: 'image/png', data: largeBlobBytes },
        { hash: smallHash, mime: 'image/png', data: smallBlobBytes },
      ],
    }

    await store.write('big-session', writeChange)
    // 确认 write() 后调用方持有的 blobs 缓冲未被 detach，失败重试仍可安全读取。
    expect(largeBlobBytes.byteLength).toBe(24 * 1024)
    expect(largeBlobBytes[0]).toBe(0x3a)

    const gotLarge = await store.blob('big-session', largeHash)
    expect(gotLarge?.data.byteLength).toBe(24 * 1024)
    expect(gotLarge?.data[0]).toBe(0x3a)
    expect(observedTransfers.findLast((item) => item.op === 'blob')?.count).toBe(1)

    const gotSmall = await store.blob('big-session', smallHash)
    expect(gotSmall?.data.byteLength).toBe(128)
    expect(observedTransfers.findLast((item) => item.op === 'blob')?.count).toBe(0)

    const loaded = await store.load('big-session')
    const lastLoad = observedTransfers.findLast((item) => item.op === 'load')
    expect(lastLoad).toEqual({ op: 'load', encoding: 'thread-load', count: 1 })

    // 与直接 ThreadDb.load() 的结果逐字段深度比对，确保 100% 等价。
    const directDb = ThreadDb.open(file, () => {})
    try {
      const expected = directDb.load('big-session')
      expect(loaded).toEqual(expected)
      // 同时显式断言 legacy 剥离、缺失图片降级与音频还原均已生效。
      expect(loaded?.entries[0]?.entry).toEqual({
        kind: 'user',
        id: 'u-legacy',
        content: [{ type: 'text', text: 'Actual user question' }],
      })
      expect(loaded?.entries[1]?.entry).toMatchObject({
        kind: 'user',
        content: [
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: largeHash } },
          { type: 'ref', ref: { kind: 'unsupported', label: 'image/png' } },
          {
            type: 'ref',
            ref: {
              kind: 'audio',
              mimeType: 'audio/mp3',
              data: largeAudioBase64,
              size: largeAudioBytes.byteLength,
              name: null,
            },
          },
        ],
      })
    } finally {
      directDb.close()
    }

    // 破坏大线程中的一条 JSON，确认 raw UTF-8 路径同样返回 null（与旧逻辑一致）。
    const rawSql = new DatabaseSync(file)
    try {
      rawSql
        .prepare("UPDATE entries SET json = '{broken-json' WHERE session_id = ? AND pos = 5")
        .run('big-session')
    } finally {
      rawSql.close()
    }
    expect(await store.load('big-session')).toBeNull()
  })

  it('只读 artifact.list 在 writer 被长 load 阻塞时走 reader 立即返回，且写后读保持强一致', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-thread-store-art-'))
    dirs.push(dir)
    let releaseLoad = (): void => {}
    const heldLoad = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })
    const store = new ThreadStore({
      file: path.join(dir, 'threads.db'),
      contentDir: path.join(dir, 'content'),
      createWorker: (data) => busy(inThreadWorker(data), heldLoad),
      log: () => {},
    })
    stores.push(store)
    await store.ready

    await store.write('s-big', change('u0'))
    await store.artifact('create', {
      id: 'art_read_split_1',
      project: '/p',
      sessionId: 's-big',
      title: 'Demo',
      files: [{ path: 'index.html', data: new TextEncoder().encode('<h1>ok</h1>') }],
      pages: 1,
      note: null,
      at: 1_000,
      type: null,
    })

    // 写后立即读必须看到刚创建的 artifact（域级写后读屏障）。
    const before = await store.artifact('list', { project: null, deleted: false })
    expect(before.map((item) => item.id)).toContain('art_read_split_1')

    // 占住 writer 执行长 load，期间 artifact.list 走 reader 必须立即返回而不被阻塞。
    const slowLoad = store.load('s-big')
    const listed = await store.artifact('list', { project: null, deleted: false })
    expect(listed.map((item) => item.id)).toContain('art_read_split_1')

    releaseLoad()
    expect((await slowLoad)?.entries).toHaveLength(1)
  })

  it('rebuilds the derived search index online across writer and reader workers without losing search', async () => {
    const store = open((data) => inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 }))
    await store.ready

    await store.write('s-keep', change('alpha-searchable-token'))
    await store.write('s-temp', change('beta-removed-token'))
    await store.remove(['s-temp'])

    // Trigger reader search first so IndexReads holds an open read-only handle on search-3.db.
    const before = await store.search(['alpha-searchable-token'])
    expect(before.candidates.map((c) => c.sessionId)).toEqual(['s-keep'])

    await store.rebuildSearchIndex()

    const after = await store.search(['alpha-searchable-token'])
    expect(after.candidates.map((c) => c.sessionId)).toEqual(['s-keep'])
    expect((await store.search(['beta-removed-token'])).candidates).toEqual([])
  })

  it('dispatches high-priority page/tail reader requests ahead of queued normal reads', async () => {
    const dispatched: string[] = []
    let releaseFirst = (): void => {}
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let heldFirst = false

    const store = open((data) => {
      const inner = inThreadWorker(data)
      if (!data.reader) return inner
      return {
        ...inner,
        postMessage(request) {
          dispatched.push(request.op)
          if (!heldFirst && request.op === 'outline') {
            heldFirst = true
            void firstGate.then(() => inner.postMessage(request))
            return
          }
          inner.postMessage(request)
        },
      }
    })
    await store.ready
    await store.write('s-prio', change('priority-token'))
    // Wait until the background reader worker is opened and attached.
    await vi.waitFor(async () => {
      dispatched.length = 0
      await store.head('s-prio')
      expect(dispatched).toEqual(['head'])
    })
    dispatched.length = 0

    // Occupy the reader with one in-flight outline read, then queue normal and high reads behind it.
    const pFirst = store.outline('s-prio')
    const pOutline2 = store.outline('s-prio')
    const pSearch = store.search(['priority-token'])
    await Promise.resolve()
    const pPage = store.page('s-prio')
    const pTail = store.tail('s-prio', 0)

    await vi.waitFor(() => expect(dispatched).toEqual(['outline']))
    releaseFirst()
    await Promise.all([pFirst, pOutline2, pSearch, pPage, pTail])

    expect(dispatched).toEqual(['outline', 'page', 'tail', 'outline', 'search'])
  })

  it('pauses queued search, find, and snippets reads on the reader while rebuildSearchIndex runs', async () => {
    const events: string[] = []
    let releaseOutline = (): void => {}
    const outlineGate = new Promise<void>((resolve) => {
      releaseOutline = resolve
    })
    let releaseRebuild = (): void => {}
    const rebuildGate = new Promise<void>((resolve) => {
      releaseRebuild = resolve
    })
    let holdOutline = false
    let holdRebuild = false

    const store = open((data) => {
      const inner = inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 })
      return {
        ...inner,
        postMessage(request) {
          events.push(`${data.reader ? 'reader' : 'writer'}:${request.op}`)
          if (data.reader && holdOutline && request.op === 'outline') {
            holdOutline = false
            void outlineGate.then(() => inner.postMessage(request))
            return
          }
          if (!data.reader && holdRebuild && request.op === 'rebuildSearchIndex') {
            holdRebuild = false
            void rebuildGate.then(() => inner.postMessage(request))
            return
          }
          inner.postMessage(request)
        },
      }
    })
    await store.ready
    await store.write('s-rebuild', change('rebuild-barrier-token'))
    // Ensure reader is attached before starting the sequencing test.
    await vi.waitFor(async () => {
      events.length = 0
      await store.head('s-rebuild')
      expect(events).toEqual(['reader:head'])
    })
    events.length = 0

    holdOutline = true
    holdRebuild = true

    // 1. Occupy reader with an in-flight outline, queue search + snippets behind it, then start rebuild.
    const pOutline = store.outline('s-rebuild')
    const pSearch = store.search(['rebuild-barrier-token'])
    const pSnippets = store.snippets(
      ['rebuild-barrier-token'],
      [{ sessionId: 's-rebuild', pos: 0 }],
    )
    const pRebuild = store.rebuildSearchIndex()

    // Wait for initial outline to occupy the reader, then release it.
    await vi.waitFor(() => expect(events).toContain('reader:outline'))
    releaseOutline()

    // closeSearchReader must run on the reader BEFORE writer:rebuildSearchIndex, while search/snippets stay paused.
    await vi.waitFor(() => expect(events).toContain('writer:rebuildSearchIndex'))
    expect(events.indexOf('reader:closeSearchReader')).toBeGreaterThan(
      events.indexOf('reader:outline'),
    )
    expect(events.indexOf('reader:closeSearchReader')).toBeLessThan(
      events.indexOf('writer:rebuildSearchIndex'),
    )
    expect(events).not.toContain('reader:search')
    expect(events).not.toContain('reader:snippets')

    // Non-search reads (page) still proceed on the reader during rebuild, while new find calls also pause.
    const pFind = store.find('s-rebuild', ['rebuild-barrier-token'], 10)
    const pageDuringRebuild = await store.page('s-rebuild')
    expect(pageDuringRebuild?.entries).toHaveLength(1)
    expect(events).toContain('reader:page')
    expect(events).not.toContain('reader:search')
    expect(events).not.toContain('reader:find')
    expect(events).not.toContain('reader:snippets')

    // Once writer finishes rebuildSearchIndex, paused search/snippets/find resume and succeed.
    releaseRebuild()
    const [, searchRes, snippetsRes, findRes] = await Promise.all([
      pOutline,
      pSearch,
      pSnippets,
      pFind,
      pRebuild,
    ])
    expect(searchRes.candidates.map((c) => c.sessionId)).toEqual(['s-rebuild'])
    expect(snippetsRes.length).toBeGreaterThanOrEqual(0)
    expect(findRes.matches).toHaveLength(1)
    expect(events.indexOf('reader:search')).toBeGreaterThan(
      events.indexOf('writer:rebuildSearchIndex'),
    )
    expect(events.indexOf('reader:snippets')).toBeGreaterThan(
      events.indexOf('writer:rebuildSearchIndex'),
    )
    expect(events.indexOf('reader:find')).toBeGreaterThan(
      events.indexOf('writer:rebuildSearchIndex'),
    )
  })

  it('serves pageWindow through the high-priority reader queue with bounded older/newer cursors', async () => {
    const store = new ThreadStore({
      file: tempFile(),
      createWorker: inThreadWorker,
      log: () => {},
    })
    stores.push(store)
    expect(await store.ready).toBe('created')

    const ids = Array.from({ length: 200 }, (_, i) => `u${i}`)
    await store.write('s-win', change(...ids))

    const win = await store.pageWindow('s-win', 150, { from: 0, alignTurn: true })
    expect(win).not.toBeNull()
    expect(win!.entries[0]!.id).toBe('u0')
    expect(win!.older).toBeNull()
    expect(win!.newer).toBe(win!.entries.length)

    const byId = await store.pageWindow('s-win', 150, { entryId: 'u80', alignTurn: true })
    expect(byId).not.toBeNull()
    expect(byId!.entries[0]!.id).toBe('u80')
    expect(byId!.older).toBe(80)
  })

  it('preserves search exclusions across rebuilds and writer restarts, supports find fallback, and reclaims freed space', async () => {
    const writers: Crashable[] = []
    const file = tempFile()
    const store = new ThreadStore({
      file,
      deferSearchIndex: true,
      createWorker: (data) => {
        const inner = inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 })
        if (data.reader) return inner
        const writer = crashable(inner)
        writers.push(writer)
        return writer
      },
      log: () => {},
    })
    stores.push(store)
    expect(await store.ready).toBe('created')

    await store.write('s-user', change('shared-keep-token'))
    await store.write('s-bot-work', change('shared-keep-token', 'only-in-bot-work-token'))
    await store.setSearchExcludedSessions(['s-bot-work'])

    await vi.waitFor(async () => {
      const res = await store.search(['shared-keep-token'])
      expect(res.candidates.map((c) => c.sessionId)).toEqual(['s-user'])
    })
    expect((await store.search(['only-in-bot-work-token'])).candidates).toEqual([])

    // In-session find still works on the excluded thread via threads.db fallback.
    const found = await store.find('s-bot-work', ['only-in-bot-work-token'], 10)
    expect(found.matches).toHaveLength(1)

    // Rebuilding search index preserves exclusions.
    await store.rebuildSearchIndex()
    expect((await store.search(['shared-keep-token'])).candidates.map((c) => c.sessionId)).toEqual([
      's-user',
    ])

    // Simulate writer worker crash & restart: remembered exclusions must still apply on respawn.
    expect(writers).toHaveLength(1)
    writers[0]!.crash()
    await vi.waitFor(() => expect(writers).toHaveLength(2))
    await store.rebuildSearchIndex()
    expect((await store.search(['shared-keep-token'])).candidates.map((c) => c.sessionId)).toEqual([
      's-user',
    ])
  })

  it('persists and search-indexes entries whose id was null through the thread service (#8539)', async () => {
    const store = open(inThreadWorker)
    expect(await store.ready).toBe('created')

    await store.write('s-null-service', {
      head: { agentId: 'claude-code', acpSessionId: 'acp-null' },
      entries: [
        {
          pos: 0,
          entry: {
            kind: 'agent',
            id: null as unknown as string,
            markdown: 'SEARCHABLE_REPAIRED_NULL_ENTRY_TOKEN',
            attachments: [],
            streaming: false,
          },
        },
      ],
      setAside: [
        {
          pos: 1,
          entry: {
            kind: 'agent',
            id: null as unknown as string,
            markdown: 'SET_ASIDE_REPAIRED_TOKEN',
            attachments: [],
            streaming: false,
          },
        },
      ],
    })

    const loaded = await store.load('s-null-service')
    expect(loaded?.entries[0]?.entry).toMatchObject({
      kind: 'agent',
      id: 'recovered:0',
      markdown: 'SEARCHABLE_REPAIRED_NULL_ENTRY_TOKEN',
    })
    expect(loaded?.setAside[0]?.entry).toMatchObject({
      kind: 'agent',
      id: 'recovered:aside:1',
      markdown: 'SET_ASIDE_REPAIRED_TOKEN',
    })

    const found = await store.search(['searchable_repaired_null_entry_token'])
    expect(found.candidates.map((c) => c.sessionId)).toEqual(['s-null-service'])
  })

  it('suspends the reader worker before damaged-index rebuild, keeps searches safe during lock failure, and resumes after retry (#11753)', async () => {
    const events: string[] = []
    const store = open((data) => {
      const inner = inThreadWorker(data, { startDelayMs: 60_000, retryMs: 40, sliceRestMs: 0 })
      return {
        ...inner,
        postMessage(request) {
          events.push(`${data.reader ? 'reader' : 'writer'}:${request.op}`)
          inner.postMessage(request)
        },
      }
    })
    await store.ready
    await store.write('s-one', change('store-recovery-alpha'))

    // Wait for the reader worker to attach and open search-*.db read-only.
    await vi.waitFor(async () => {
      events.length = 0
      const res = await store.search(['store-recovery-alpha'])
      expect(res.candidates.map((c) => c.sessionId)).toEqual(['s-one'])
      expect(events).toContain('reader:search')
    })
    events.length = 0

    // Let the first remove attempt fail with EBUSY and allow the second attempt after we verify
    // searches during the failed rebuild do not throw or reopen the reader handle.
    let allowRemove = false
    let removeCalls = 0
    const realRemove = SearchIndex.remove.bind(SearchIndex)
    vi.spyOn(SearchIndex, 'remove').mockImplementation((file: string) => {
      removeCalls++
      events.push(`remove:${removeCalls}`)
      if (!allowRemove) {
        throw Object.assign(new Error('EBUSY: file locked'), { code: 'EBUSY' })
      }
      realRemove(file)
    })
    const openReaderSpy = vi.spyOn(SearchIndex, 'openReader')

    vi.spyOn(SearchIndex.prototype, 'apply').mockImplementationOnce(() => {
      throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 })
    })

    await store.write('s-two', change('store-recovery-beta'))

    await vi.waitFor(() => expect(removeCalls).toBeGreaterThanOrEqual(1), { timeout: 2_000 })
    expect(events.indexOf('reader:closeSearchReader')).toBeGreaterThanOrEqual(0)
    expect(events.indexOf('reader:closeSearchReader')).toBeLessThan(events.indexOf('remove:1'))

    // While rebuild is still pending after the lock failure, searches return empty/indexing
    // without throwing or reopening the file on the reader.
    const opensBefore = openReaderSpy.mock.calls.length
    const during = await store.search(['store-recovery-alpha'])
    expect(during.candidates).toEqual([])
    expect(during.indexing).toEqual({ done: 0, total: 2 })
    expect(openReaderSpy.mock.calls.length).toBe(opensBefore)

    // Release the simulated file lock and verify the next retry restores search across both workers.
    allowRemove = true
    await vi.waitFor(
      async () => {
        const alpha = await store.search(['store-recovery-alpha'])
        const beta = await store.search(['store-recovery-beta'])
        expect(alpha.candidates.map((c) => c.sessionId)).toEqual(['s-one'])
        expect(beta.candidates.map((c) => c.sessionId)).toEqual(['s-two'])
      },
      { timeout: 2_000 },
    )
    expect(events).toContain('reader:resumeSearchReader')
  })

  it('shrinks SQLite page caches on writer and reader workers and ignores closed handles safely', async () => {
    const ops: string[] = []
    const store = open((data) => {
      const inner = inThreadWorker(data)
      return {
        ...inner,
        postMessage(request) {
          ops.push(`${data.reader ? 'reader' : 'writer'}:${request.op}`)
          inner.postMessage(request)
        },
      }
    })
    await store.ready
    await store.write('s-shrink', change('shrink-memory-check'))

    // Wait for the reader worker to attach.
    await vi.waitFor(async () => {
      ops.length = 0
      await store.page('s-shrink')
      expect(ops).toContain('reader:page')
    })
    ops.length = 0

    await store.shrinkMemory()
    expect(ops).toContain('writer:shrinkMemory')
    expect(ops).toContain('reader:shrinkMemory')

    // Calling shrinkMemory after close is a safe no-op.
    await store.close()
    await expect(store.shrinkMemory()).resolves.toBeUndefined()
  })
})
