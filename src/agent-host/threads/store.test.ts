import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { inThreadWorker } from '../testing/thread-worker'
import type { ThreadWrite } from './model'
import type { ThreadWorkerData } from './protocol'
import { ThreadStore, type ThreadWorker } from './store'

const dirs: string[] = []
const stores: ThreadStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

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
  const page = await Promise.race([
    store.page('s2'),
    new Promise((resolve) => setTimeout(() => resolve('waited'), 2_000)),
  ])
  expect(page).toMatchObject({ entries: [{ id: 'v0' }] })
  release()
  expect((await load)?.entries).toHaveLength(1)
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
  for (let tries = 0; answer.candidates.length === 0 && tries < 50; tries++) {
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
    s1: usage,
    's-missing': null,
  })
  expect(await store.usages([])).toEqual({})
})

it('closes reader and writer workers in parallel and rejects new requests during close', async () => {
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
  let readerReadyResolve = (): void => {}
  const readerReady = new Promise<void>((resolve) => {
    readerReadyResolve = resolve
  })
  const terminated: ('reader' | 'writer')[] = []
  const logs: string[] = []
  let readerTerminatedBeforeWriterTimeout = false
  let writerTimedOut = false
  const store = new ThreadStore({
    file: tempFile(),
    closeTimeoutMs: 80,
    log: (_level, message) => {
      logs.push(message)
      if (message.includes('thread writer did not close in time')) writerTimedOut = true
    },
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
          if (kind === 'reader' && !writerTimedOut) readerTerminatedBeforeWriterTimeout = true
          await inner.terminate()
        },
      }
    },
  })
  stores.push(store)
  await store.ready
  await readerReady
  await new Promise((resolve) => setImmediate(resolve))

  await store.close()
  expect(readerTerminatedBeforeWriterTimeout).toBe(true)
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
  await reader2Ready
  await new Promise((resolve) => setImmediate(resolve))

  const startedAt = Date.now()
  await store2.close()
  const elapsedMs = Date.now() - startedAt
  expect(closeReceived).toEqual(['reader', 'writer'])
  expect(bothTerminated).toHaveLength(2)
  expect(bothLogs).toContain('The thread reader did not close in time; stopping it')
  expect(bothLogs).toContain('The thread writer did not close in time; stopping it')
  expect(elapsedMs).toBeLessThan(320)
})
