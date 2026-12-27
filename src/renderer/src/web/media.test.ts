import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostLink } from '@shared/remote/link'
import type { FileReadParams } from '@shared/remote/streams'
import type { RemoteTransferItem } from '@shared/remote/transfers'
import { FILE_CHANGED_ERROR, PART_BYTES, type Part } from './media-ranges'

interface FakeIframe {
  hidden: boolean
  src: string
  remove: ReturnType<typeof vi.fn>
}

interface MockFetchEvent {
  request: Request
  clientId: string
  respondWith: (response: Promise<Response>) => void
  waitUntil: (promise: Promise<unknown>) => void
}

interface Harness {
  link: HostLink
  request: ReturnType<typeof vi.fn>
  frames: FakeIframe[]
  dispatchFetch: (
    urlPath: string,
    options?: { clientId?: string; method?: string; headers?: Record<string, string> },
  ) => Promise<{ response: Response; done: Promise<void> }>
  askRawPart: (token: string, offset: number, length: number) => Promise<Part>
  downloadRemoteFileWeb: typeof import('./media').downloadRemoteFileWeb
  cancelWebTransfer: typeof import('./media').cancelWebTransfer
}

function makeBytes(length: number, fill: number): ArrayBuffer {
  const view = new Uint8Array(length)
  view.fill(fill)
  return view.buffer
}

async function readAllBytes(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  const reader = response.body.getReader()
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function createMediaWorkerHarness(
  fileReadImpl: (params: FileReadParams, signal?: AbortSignal) => Promise<unknown>,
): Promise<Harness> {
  const swMessageListeners = new Set<(event: MessageEvent) => void>()
  const workerListeners = new Map<string, Set<(event: unknown) => void>>()
  const frames: FakeIframe[] = []

  const dispatchToPage = (data: unknown, transfer?: Transferable[]) => {
    const ports = (transfer ?? []).filter(
      (item): item is MessagePort =>
        typeof MessagePort !== 'undefined' && item instanceof MessagePort,
    )
    const event = { data, ports } as unknown as MessageEvent
    for (const listener of swMessageListeners) listener(event)
  }

  const windowClient = {
    id: 'win-1',
    focused: true,
    focus: vi.fn(async () => windowClient),
    postMessage: (message: unknown, transfer?: Transferable[]) => {
      // Preserve FIFO message ordering between the SW and page while yielding a microtask.
      queueMicrotask(() => dispatchToPage(message, transfer))
    },
  }

  const workerScope = {
    location: new URL('https://kettu.test/assets/media-worker.js'),
    registration: {
      showNotification: vi.fn(async () => {}),
      pushManager: { getSubscription: vi.fn(async () => null) },
    },
    clients: {
      get: vi.fn(async (id: string) => (id === windowClient.id ? windowClient : undefined)),
      matchAll: vi.fn(async () => [windowClient]),
      claim: vi.fn(async () => {}),
      openWindow: vi.fn(async () => null),
    },
    skipWaiting: vi.fn(async () => {}),
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      let set = workerListeners.get(type)
      if (!set) {
        set = new Set()
        workerListeners.set(type, set)
      }
      set.add(listener)
    },
  }

  vi.stubGlobal('self', workerScope)
  vi.stubGlobal('location', new URL('https://kettu.test/'))
  vi.stubGlobal('window', {
    isSecureContext: true,
    location: new URL('https://kettu.test/'),
  })
  vi.stubGlobal('navigator', {
    serviceWorker: {
      controller: {},
      register: vi.fn(async () => ({})),
      startMessages: vi.fn(),
      addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
        if (type === 'message') swMessageListeners.add(listener)
      },
    },
  })
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      expect(tag).toBe('iframe')
      const frame: FakeIframe = {
        hidden: false,
        src: '',
        remove: vi.fn(),
      }
      return frame
    },
    body: {
      append: (frame: FakeIframe) => {
        frames.push(frame)
      },
    },
  })

  await import('./media-worker')
  const { startMediaWorker, downloadRemoteFileWeb, cancelWebTransfer } = await import('./media')

  const request = vi.fn(async (method: string, params?: unknown, signal?: AbortSignal) => {
    if (method === 'file.read') return fileReadImpl(params as FileReadParams, signal)
    throw new Error(`Unexpected RPC method: ${method}`)
  })
  const link = { request } as unknown as HostLink

  startMediaWorker('/assets/media-worker.js')

  const dispatchFetch = async (
    urlPath: string,
    options?: { clientId?: string; method?: string; headers?: Record<string, string> },
  ) => {
    let responsePromise: Promise<Response> | null = null
    const waitPromises: Promise<unknown>[] = []
    const event: MockFetchEvent = {
      request: new Request(`https://kettu.test${urlPath}`, {
        method: options?.method ?? 'GET',
        ...(options?.headers ? { headers: options.headers } : {}),
      }),
      clientId: options?.clientId ?? windowClient.id,
      respondWith: (p) => {
        responsePromise = p
      },
      waitUntil: (p) => {
        waitPromises.push(p)
      },
    }
    for (const listener of workerListeners.get('fetch') ?? []) listener(event)
    expect(responsePromise).not.toBeNull()
    const response = await responsePromise!
    return {
      response,
      done: Promise.all(waitPromises).then(() => undefined),
    }
  }

  const askRawPart = (token: string, offset: number, length: number): Promise<Part> =>
    new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = (msg) => {
        port1.close()
        resolve(msg.data as Part)
      }
      dispatchToPage({ type: 'kettu-media', token, offset, length }, [port2])
    })

  return {
    link,
    request,
    frames,
    dispatchFetch,
    askRawPart,
    downloadRemoteFileWeb,
    cancelWebTransfer,
  }
}

function tokenFromSrc(src: string): string {
  const match = /^\/media\/([^/]+)\//.exec(src)
  if (!match?.[1]) throw new Error(`Unexpected media iframe src: ${src}`)
  return match[1]
}

describe('web service-worker streaming file downloads (#8078)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('stays running before chunks are read and marks error on first-chunk failure', async () => {
    const size = 4096
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'report.bin',
          size,
          mtimeMs: 1,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      return { kind: 'not_found' }
    })

    const events: RemoteTransferItem[] = []
    const { transferId } = await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/report.bin' },
      (item) => events.push(item),
    )

    // Before the Service Worker fetches any chunk, the transfer must remain running at 0 bytes.
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      id: transferId,
      state: 'running',
      bytesDone: 0,
      bytesTotal: size,
    })
    expect(harness.frames).toHaveLength(1)
    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)

    const { response, done } = await harness.dispatchFetch(frame.src)
    await done

    expect(response.status).toBe(404)
    expect(events.some((e) => e.state === 'done')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      id: transferId,
      state: 'error',
      bytesDone: 0,
      bytesTotal: size,
      error: 'File not found on host',
    })
    expect(frame.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('reports permission denied and disconnect errors on first chunk cleanly', async () => {
    const size = 2048
    let mode: 'forbidden' | 'throw' = 'forbidden'
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'secret.dat',
          size,
          mtimeMs: 1,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      if (mode === 'forbidden') return { kind: 'forbidden' }
      throw new Error('Host disconnected')
    })

    const forbiddenEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/etc/secret.dat' },
      (item) => forbiddenEvents.push(item),
    )
    const firstFrame = harness.frames[0]!
    const firstFetch = await harness.dispatchFetch(firstFrame.src)
    await firstFetch.done
    expect(firstFetch.response.status).toBe(502)
    expect(forbiddenEvents.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: 0,
      bytesTotal: size,
      error: 'Permission denied',
    })
    expect(firstFrame.remove).toHaveBeenCalledTimes(1)

    mode = 'throw'
    const disconnectEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/etc/secret.dat' },
      (item) => disconnectEvents.push(item),
    )
    const secondFrame = harness.frames[1]!
    const secondFetch = await harness.dispatchFetch(secondFrame.src)
    await secondFetch.done
    expect(secondFetch.response.status).toBe(502)
    expect(disconnectEvents.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: 0,
      bytesTotal: size,
      error: 'Host disconnected',
    })
    expect(secondFrame.remove).toHaveBeenCalledTimes(1)
  })

  it('reports real incremental progress across multiple chunks and marks done only at the end', async () => {
    const totalSize = PART_BYTES * 2 + 512
    const chunkResolvers = new Map<number, () => void>()
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'archive.tar',
          size: totalSize,
          mtimeMs: 2,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      const length = Math.min(params.length ?? PART_BYTES, totalSize - offset)
      await new Promise<void>((resolve) => {
        chunkResolvers.set(offset, resolve)
      })
      const fill = offset === 0 ? 1 : offset === PART_BYTES ? 2 : 3
      return {
        kind: 'granted',
        name: 'archive.tar',
        size: totalSize,
        mtimeMs: 2,
        offset,
        length,
        bytes: makeBytes(length, fill),
      }
    })

    const events: RemoteTransferItem[] = []
    const { transferId } = await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/archive.tar' },
      (item) => events.push(item),
    )

    expect(events).toEqual([
      expect.objectContaining({
        id: transferId,
        state: 'running',
        bytesDone: 0,
        bytesTotal: totalSize,
      }),
    ])

    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)
    const fetchPromise = harness.dispatchFetch(frame.src)

    await vi.waitFor(() => expect(chunkResolvers.has(0)).toBe(true))
    expect(events.at(-1)?.state).toBe('running')
    expect(events.at(-1)?.bytesDone).toBe(0)

    // Release chunk 1 -> response headers arrive and progress advances to PART_BYTES.
    chunkResolvers.get(0)!()
    const { response, done } = await fetchPromise
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toContain('attachment;')
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'running',
        bytesDone: PART_BYTES,
        bytesTotal: totalSize,
      }),
    )

    // Read body incrementally while releasing chunks 2 and 3.
    const bodyPromise = readAllBytes(response)

    await vi.waitFor(() => expect(chunkResolvers.has(PART_BYTES)).toBe(true))
    expect(events.some((e) => e.state === 'done')).toBe(false)
    chunkResolvers.get(PART_BYTES)!()

    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'running',
        bytesDone: PART_BYTES * 2,
        bytesTotal: totalSize,
      }),
    )

    await vi.waitFor(() => expect(chunkResolvers.has(PART_BYTES * 2)).toBe(true))
    expect(events.some((e) => e.state === 'done')).toBe(false)
    chunkResolvers.get(PART_BYTES * 2)!()

    const payload = await bodyPromise
    await done

    expect(payload.byteLength).toBe(totalSize)
    expect(payload[0]).toBe(1)
    expect(payload[PART_BYTES]).toBe(2)
    expect(payload[PART_BYTES * 2]).toBe(3)

    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        id: transferId,
        state: 'done',
        bytesDone: totalSize,
        bytesTotal: totalSize,
      }),
    )
    expect(events.map((e) => [e.state, e.bytesDone])).toEqual([
      ['running', 0],
      ['running', PART_BYTES],
      ['running', PART_BYTES * 2],
      ['done', totalSize],
    ])
    // Token is cleaned up once streaming completes.
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('marks error and cleans up on mid-stream failure after chunk 1 succeeds', async () => {
    const totalSize = PART_BYTES * 2 + 256
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'video.mp4',
          size: totalSize,
          mtimeMs: 3,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      if ((params.offset ?? 0) === 0) {
        return {
          kind: 'granted',
          name: 'video.mp4',
          size: totalSize,
          mtimeMs: 3,
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 7),
        }
      }
      throw new Error('Link dropped mid-transfer')
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/video.mp4' },
      (item) => events.push(item),
    )

    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)
    const { response, done } = await harness.dispatchFetch(frame.src)

    expect(response.status).toBe(200)
    await expect(readAllBytes(response)).rejects.toThrow('Link dropped mid-transfer')
    await done

    expect(events.some((e) => e.state === 'done')).toBe(false)
    expect(events.map((e) => [e.state, e.bytesDone])).toEqual([
      ['running', 0],
      ['running', PART_BYTES],
      ['error', PART_BYTES],
    ])
    expect(events.at(-1)?.error).toBe('Link dropped mid-transfer')
    expect(frame.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('handles 0-byte file downloads cleanly even when pageOf probes via matchAll', async () => {
    const bodyReadCalls: FileReadParams[] = []
    const harness = await createMediaWorkerHarness(async (params) => {
      if ((params.length ?? 0) > 0) bodyReadCalls.push(params)
      return {
        kind: 'granted',
        name: 'empty.txt',
        size: 0,
        mtimeMs: 4,
        offset: 0,
        length: 0,
        bytes: new ArrayBuffer(0),
      }
    })

    const events: RemoteTransferItem[] = []
    const { transferId } = await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/empty.txt' },
      (item) => events.push(item),
    )

    // Still running until the Service Worker actually serves the 0-byte response.
    expect(events).toEqual([
      expect.objectContaining({
        id: transferId,
        state: 'running',
        bytesDone: 0,
        bytesTotal: 0,
      }),
    ])

    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)
    // Empty clientId forces media-worker's pageOf() to send an extra (0, 0) probe before respondMedia().
    const { response, done } = await harness.dispatchFetch(frame.src, { clientId: '' })
    await done

    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('0')
    expect(response.headers.get('content-disposition')).toContain('attachment;')
    expect((await readAllBytes(response)).byteLength).toBe(0)
    expect(bodyReadCalls).toEqual([])

    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        id: transferId,
        state: 'done',
        bytesDone: 0,
        bytesTotal: 0,
      }),
    )
    expect(events.map((e) => [e.state, e.bytesDone, e.bytesTotal])).toEqual([
      ['running', 0, 0],
      ['done', 0, 0],
    ])
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('marks error and aborts in-flight read when a chunk times out in the worker', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const size = 1024
    let aborted = false
    let chunk1Started!: () => void
    const chunk1Ready = new Promise<void>((resolve) => {
      chunk1Started = resolve
    })
    const harness = await createMediaWorkerHarness(async (params, signal) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'hang.bin',
          size,
          mtimeMs: 5,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      chunk1Started()
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/hang.bin' },
      (item) => events.push(item),
    )
    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)
    const fetchPromise = harness.dispatchFetch(frame.src)

    await chunk1Ready
    // Advance past PART_TIMEOUT_MS (120_000 ms) so media-worker times out the chunk.
    await vi.advanceTimersByTimeAsync(120_000)
    const { response, done } = await fetchPromise
    await done

    expect(aborted).toBe(true)
    expect(response.status).toBe(502)
    expect(events.some((e) => e.state === 'done')).toBe(false)
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'error',
        bytesDone: 0,
        bytesTotal: size,
        error: 'Timed out reading file chunk',
      }),
    )
    expect(frame.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('supports cancelling an active SW download from the transfer tray and from browser stream cancel', async () => {
    const totalSize = PART_BYTES * 2
    let chunk2Aborted = false
    let chunk2Started!: () => void
    const chunk2Ready = new Promise<void>((resolve) => {
      chunk2Started = resolve
    })

    const harness = await createMediaWorkerHarness(async (params, signal) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'cancel.bin',
          size: totalSize,
          mtimeMs: 6,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      if ((params.offset ?? 0) === 0) {
        return {
          kind: 'granted',
          name: 'cancel.bin',
          size: totalSize,
          mtimeMs: 6,
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 9),
        }
      }
      chunk2Started()
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          chunk2Aborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
    })

    // 1. User cancels via cancelWebTransfer() while chunk 2 is in flight.
    const trayEvents: RemoteTransferItem[] = []
    const { transferId } = await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/cancel.bin' },
      (item) => trayEvents.push(item),
    )
    const frame1 = harness.frames[0]!
    const token1 = tokenFromSrc(frame1.src)
    const fetch1 = await harness.dispatchFetch(frame1.src)
    const bodyRead1 = readAllBytes(fetch1.response)

    await chunk2Ready
    await vi.waitFor(() => expect(trayEvents.at(-1)?.bytesDone).toBe(PART_BYTES))

    harness.cancelWebTransfer(transferId)
    await expect(bodyRead1).rejects.toThrow('Transfer cancelled')
    await fetch1.done

    expect(chunk2Aborted).toBe(true)
    expect(trayEvents.at(-1)).toMatchObject({
      id: transferId,
      state: 'cancelled',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
    })
    expect(frame1.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token1, 0, 0)).resolves.toEqual({ kind: 'not_found' })

    // 2. Browser cancels the download stream between chunks (before chunk 2 is pulled).
    const browserEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/cancel.bin' },
      (item) => browserEvents.push(item),
    )
    const frame2 = harness.frames[1]!
    const token2 = tokenFromSrc(frame2.src)
    const fetch2 = await harness.dispatchFetch(frame2.src)
    await vi.waitFor(() => expect(browserEvents.at(-1)?.bytesDone).toBe(PART_BYTES))

    const reader = fetch2.response.body!.getReader()
    await reader.cancel()
    await fetch2.done

    await vi.waitFor(() =>
      expect(browserEvents.at(-1)).toMatchObject({
        state: 'cancelled',
        bytesDone: PART_BYTES,
        bytesTotal: totalSize,
      }),
    )
    expect(frame2.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token2, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('handles file size changes between metadata probe and first chunk without premature done', async () => {
    let chunkReads = 0
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'growing.log',
          size: 100,
          mtimeMs: 7,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      chunkReads += 1
      const length = Math.min(params.length ?? 200, 200)
      return {
        kind: 'granted',
        name: 'growing.log',
        size: 200,
        mtimeMs: 8,
        offset: 0,
        length,
        bytes: makeBytes(length, 5),
      }
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/growing.log' },
      (item) => events.push(item),
    )
    const frame = harness.frames[0]!
    const { response, done } = await harness.dispatchFetch(frame.src)
    const payload = await readAllBytes(response)
    await done

    expect(chunkReads).toBe(2)
    expect(payload.byteLength).toBe(200)
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'done',
        bytesDone: 200,
        bytesTotal: 200,
      }),
    )
    expect(events.map((e) => [e.state, e.bytesDone, e.bytesTotal])).toEqual([
      ['running', 0, 100],
      ['done', 200, 200],
    ])
  })

  it('marks error when a mid-stream chunk unexpectedly returns 0 bytes', async () => {
    const totalSize = PART_BYTES * 2
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'truncated.bin',
          size: totalSize,
          mtimeMs: 9,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      if ((params.offset ?? 0) === 0) {
        return {
          kind: 'granted',
          name: 'truncated.bin',
          size: totalSize,
          mtimeMs: 9,
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 4),
        }
      }
      return {
        kind: 'granted',
        name: 'truncated.bin',
        size: totalSize,
        mtimeMs: 9,
        offset: PART_BYTES,
        length: 0,
        bytes: new ArrayBuffer(0),
      }
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/truncated.bin' },
      (item) => events.push(item),
    )
    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)
    const { response, done } = await harness.dispatchFetch(frame.src)
    await expect(readAllBytes(response)).rejects.toThrow('The file changed on its host')
    await done

    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'error',
        bytesDone: PART_BYTES,
        bytesTotal: totalSize,
        error: FILE_CHANGED_ERROR,
      }),
    )
    expect(events.some((e) => e.state === 'done')).toBe(false)
    expect(frame.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('times out cleanly if the service worker never intercepts the download iframe', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const size = 1024
    const harness = await createMediaWorkerHarness(async () => ({
      kind: 'granted',
      name: 'stalled.bin',
      size,
      mtimeMs: 9,
      offset: 0,
      length: 0,
      bytes: new ArrayBuffer(0),
    }))

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/stalled.bin' },
      (item) => events.push(item),
    )
    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)

    await vi.advanceTimersByTimeAsync(30_000)

    expect(events.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: 0,
      bytesTotal: size,
      error: 'Download timed out waiting for service worker',
    })
    expect(frame.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('tracks incremental progress and completion with a legacy worker omitting reportsTransfer', async () => {
    const totalSize = PART_BYTES + 256
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'legacy.bin',
          size: totalSize,
          mtimeMs: 10,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      const length = Math.min(params.length ?? PART_BYTES, totalSize - offset)
      return {
        kind: 'granted',
        name: 'legacy.bin',
        size: totalSize,
        mtimeMs: 10,
        offset,
        length,
        bytes: makeBytes(length, 2),
      }
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/legacy.bin' },
      (item) => events.push(item),
    )
    const token = tokenFromSrc(harness.frames[0]!.src)

    // Metadata probe must not complete the transfer.
    const about = await harness.askRawPart(token, 0, 0)
    expect(about.kind).toBe('granted')
    expect(events).toHaveLength(1)
    expect(events[0]?.state).toBe('running')

    // First chunk advances progress without completing.
    const chunk1 = await harness.askRawPart(token, 0, PART_BYTES)
    expect(chunk1.kind).toBe('granted')
    expect(events.at(-1)).toMatchObject({
      state: 'running',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
    })

    // Final chunk completes and cleans up the token.
    const chunk2 = await harness.askRawPart(token, PART_BYTES, 256)
    expect(chunk2.kind).toBe('granted')
    expect(events.at(-1)).toMatchObject({
      state: 'done',
      bytesDone: totalSize,
      bytesTotal: totalSize,
    })
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('aborts SW download on equal-length rewrite when mtimeMs changes mid-download (#7229)', async () => {
    const totalSize = PART_BYTES * 2
    let version = 1
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'rewritten.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      if (offset === 0) {
        const res = {
          kind: 'granted',
          name: 'rewritten.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 0x41),
        }
        // Overwrite the source file in place with the same length before chunk 2 is read.
        version = 2
        return res
      }
      return {
        kind: 'granted',
        name: 'rewritten.bin',
        size: totalSize,
        mtimeMs: version === 1 ? 1000 : 2000,
        offset,
        length: PART_BYTES,
        bytes: makeBytes(PART_BYTES, 0x42),
      }
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/rewritten.bin' },
      (item) => events.push(item),
    )

    const frame = harness.frames[0]!
    const token = tokenFromSrc(frame.src)
    const { response, done } = await harness.dispatchFetch(frame.src)
    const reader = response.body!.getReader()
    const chunk1 = await reader.read()
    expect(chunk1.done).toBe(false)
    expect(chunk1.value!.byteLength).toBe(PART_BYTES)
    expect(chunk1.value![0]).toBe(0x41)
    await expect(reader.read()).rejects.toThrow(FILE_CHANGED_ERROR)
    await done

    expect(events.some((e) => e.state === 'done')).toBe(false)
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'error',
        bytesDone: PART_BYTES,
        bytesTotal: totalSize,
        error: FILE_CHANGED_ERROR,
      }),
    )
    expect(frame.remove).toHaveBeenCalledTimes(1)
    await expect(harness.askRawPart(token, 0, 0)).resolves.toEqual({ kind: 'not_found' })
  })

  it('rejects equal-length rewrite even for a legacy SW omitting reportsTransfer (#7229)', async () => {
    const totalSize = PART_BYTES * 2
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'legacy-rewrite.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      return {
        kind: 'granted',
        name: 'legacy-rewrite.bin',
        size: totalSize,
        mtimeMs: offset === 0 ? 1000 : 2000,
        offset,
        length: PART_BYTES,
        bytes: makeBytes(PART_BYTES, offset === 0 ? 0x41 : 0x42),
      }
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/legacy-rewrite.bin' },
      (item) => events.push(item),
    )
    const token = tokenFromSrc(harness.frames[0]!.src)

    const first = await harness.askRawPart(token, 0, PART_BYTES)
    expect(first.kind).toBe('granted')
    const second = await harness.askRawPart(token, PART_BYTES, PART_BYTES)
    expect(second).toEqual({ kind: 'failed', error: FILE_CHANGED_ERROR })
    expect(events.some((e) => e.state === 'done')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('aborts SW download when source file shrinks to received offset mid-download (#7230)', async () => {
    const totalSize = PART_BYTES * 2
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'cut.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      if ((params.offset ?? 0) === 0) {
        return {
          kind: 'granted',
          name: 'cut.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 0x41),
        }
      }
      return {
        kind: 'granted',
        name: 'cut.bin',
        size: PART_BYTES,
        mtimeMs: 1000,
        offset: PART_BYTES,
        length: 0,
        bytes: new ArrayBuffer(0),
      }
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/cut.bin' },
      (item) => events.push(item),
    )
    const frame = harness.frames[0]!
    const { response, done } = await harness.dispatchFetch(frame.src)
    await expect(readAllBytes(response)).rejects.toThrow(FILE_CHANGED_ERROR)
    await done

    expect(events.some((e) => e.state === 'done')).toBe(false)
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'error',
        bytesDone: PART_BYTES,
        bytesTotal: totalSize,
        error: FILE_CHANGED_ERROR,
      }),
    )
    expect(frame.remove).toHaveBeenCalledTimes(1)
  })

  it('keeps unmodified SW multi-chunk downloads working with legacy hosts omitting mtimeMs', async () => {
    const totalSize = PART_BYTES + 512
    const harness = await createMediaWorkerHarness(async (params) => {
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'no-mtime.bin',
          size: totalSize,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      const length = Math.min(params.length ?? PART_BYTES, totalSize - offset)
      return {
        kind: 'granted',
        name: 'no-mtime.bin',
        size: totalSize,
        offset,
        length,
        bytes: makeBytes(length, offset === 0 ? 0x11 : 0x22),
      }
    })

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/no-mtime.bin' },
      (item) => events.push(item),
    )
    const frame = harness.frames[0]!
    const { response, done } = await harness.dispatchFetch(frame.src)
    const payload = await readAllBytes(response)
    await done

    expect(payload.byteLength).toBe(totalSize)
    expect(payload[0]).toBe(0x11)
    expect(payload[PART_BYTES]).toBe(0x22)
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        state: 'done',
        bytesDone: totalSize,
        bytesTotal: totalSize,
      }),
    )
  })
})

interface SavedBlobDownload {
  name: string
  blob: Blob
}

interface BlobFallbackHarness {
  link: HostLink
  request: ReturnType<typeof vi.fn>
  saved: SavedBlobDownload[]
  downloadRemoteFileWeb: typeof import('./media').downloadRemoteFileWeb
  mediaRequest: typeof import('./media').mediaRequest
  saveMedia: typeof import('./media').saveMedia
  cleanup: () => void
}

async function createBlobFallbackHarness(
  rpcImpl: (method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>,
): Promise<BlobFallbackHarness> {
  const saved: SavedBlobDownload[] = []
  const blobsByUrl = new Map<string, Blob>()
  let urlCounter = 0

  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
    const url = `blob:kettu-test-${++urlCounter}`
    if (obj instanceof Blob) blobsByUrl.set(url, obj)
    return url
  })
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    blobsByUrl.delete(url)
  })

  vi.stubGlobal('location', new URL('http://kettu.test/'))
  vi.stubGlobal('window', {
    isSecureContext: false,
    location: new URL('http://kettu.test/'),
  })
  vi.stubGlobal('navigator', {})
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      expect(tag).toBe('a')
      const el = {
        href: '',
        download: '',
        rel: '',
        click: () => {
          const blob = blobsByUrl.get(el.href)
          if (!blob) throw new Error(`Missing Blob for URL ${el.href}`)
          saved.push({ name: el.download, blob })
        },
        remove: vi.fn(),
      }
      return el
    },
    body: {
      append: vi.fn(),
    },
  })

  const { downloadRemoteFileWeb, mediaRequest, saveMedia } = await import('./media')
  const request = vi.fn(async (method: string, params?: unknown, signal?: AbortSignal) =>
    rpcImpl(method, params, signal),
  )
  const link = { request } as unknown as HostLink

  return {
    link,
    request,
    saved,
    downloadRemoteFileWeb,
    mediaRequest,
    saveMedia,
    cleanup: () => {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    },
  }
}

describe('web Blob fallback file downloads without Service Worker (#7229, #7230)', () => {
  let activeCleanup: (() => void) | null = null

  afterEach(() => {
    activeCleanup?.()
    activeCleanup = null
    vi.useRealTimers()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('aborts and saves nothing on equal-length rewrite when mtimeMs changes mid-download (#7229)', async () => {
    const totalSize = PART_BYTES * 2
    const harness = await createBlobFallbackHarness(async (method, rawParams) => {
      expect(method).toBe('file.read')
      const params = rawParams as FileReadParams
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'mixed.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      return {
        kind: 'granted',
        name: 'mixed.bin',
        size: totalSize,
        mtimeMs: offset === 0 ? 1000 : 2000,
        offset,
        length: PART_BYTES,
        bytes: makeBytes(PART_BYTES, offset === 0 ? 0x41 : 0x42),
      }
    })
    activeCleanup = harness.cleanup

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/mixed.bin' },
      (item) => events.push(item),
    )

    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('error'))
    expect(harness.saved).toHaveLength(0)
    expect(events.some((e) => e.state === 'done')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('aborts and saves nothing when file truncates to received offset returning 0 bytes (#7230)', async () => {
    const totalSize = PART_BYTES * 2
    const harness = await createBlobFallbackHarness(async (method, rawParams) => {
      expect(method).toBe('file.read')
      const params = rawParams as FileReadParams
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'truncated.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      if ((params.offset ?? 0) === 0) {
        return {
          kind: 'granted',
          name: 'truncated.bin',
          size: totalSize,
          mtimeMs: 1000,
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 0x41),
        }
      }
      // File truncated from 2 MiB to 1 MiB before chunk 2; host grants 0 bytes at offset === size.
      return {
        kind: 'granted',
        name: 'truncated.bin',
        size: PART_BYTES,
        mtimeMs: 1000,
        offset: PART_BYTES,
        length: 0,
        bytes: new ArrayBuffer(0),
      }
    })
    activeCleanup = harness.cleanup

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/truncated.bin' },
      (item) => events.push(item),
    )

    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('error'))
    expect(harness.saved).toHaveLength(0)
    expect(events.some((e) => e.state === 'done')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: totalSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('aborts and saves nothing when file size shrinks or grows mid-download in Blob fallback', async () => {
    let mode: 'shrink' | 'grow' = 'shrink'
    const initialSize = PART_BYTES * 3
    const shrunkSize = Math.floor(PART_BYTES * 1.5)
    const grownSize = PART_BYTES * 4
    const harness = await createBlobFallbackHarness(async (method, rawParams) => {
      expect(method).toBe('file.read')
      const params = rawParams as FileReadParams
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'resized.bin',
          size: initialSize,
          mtimeMs: 1000,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      if (offset === 0) {
        return {
          kind: 'granted',
          name: 'resized.bin',
          size: initialSize,
          mtimeMs: 1000,
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 1),
        }
      }
      if (mode === 'shrink') {
        const remaining = shrunkSize - offset
        return {
          kind: 'granted',
          name: 'resized.bin',
          size: shrunkSize,
          mtimeMs: 1000,
          offset,
          length: remaining,
          bytes: makeBytes(remaining, 2),
        }
      }
      return {
        kind: 'granted',
        name: 'resized.bin',
        size: grownSize,
        mtimeMs: 1000,
        offset,
        length: PART_BYTES,
        bytes: makeBytes(PART_BYTES, 2),
      }
    })
    activeCleanup = harness.cleanup

    const shrinkEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/resized.bin' },
      (item) => shrinkEvents.push(item),
    )

    await vi.waitFor(() => expect(shrinkEvents.at(-1)?.state).toBe('error'))
    expect(harness.saved).toHaveLength(0)
    expect(shrinkEvents.some((e) => e.state === 'done')).toBe(false)
    expect(shrinkEvents.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: initialSize,
      error: FILE_CHANGED_ERROR,
    })

    mode = 'grow'
    const growEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/resized.bin' },
      (item) => growEvents.push(item),
    )

    await vi.waitFor(() => expect(growEvents.at(-1)?.state).toBe('error'))
    expect(harness.saved).toHaveLength(0)
    expect(growEvents.some((e) => e.state === 'done')).toBe(false)
    expect(growEvents.at(-1)).toMatchObject({
      state: 'error',
      bytesDone: PART_BYTES,
      bytesTotal: initialSize,
      error: FILE_CHANGED_ERROR,
    })
  })

  it('saves unmodified multi-chunk, legacy no-mtime, and genuine 0-byte files cleanly in Blob fallback', async () => {
    const multiSize = PART_BYTES * 2 + 128
    const harness = await createBlobFallbackHarness(async (method, rawParams) => {
      expect(method).toBe('file.read')
      const params = rawParams as FileReadParams
      if (params.path === '/tmp/empty.txt') {
        expect(params.length).toBe(0)
        return {
          kind: 'granted',
          name: 'empty.txt',
          size: 0,
          mtimeMs: 1000,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      if (params.path === '/tmp/legacy.bin') {
        const legacySize = PART_BYTES + 256
        if (params.length === 0) {
          return {
            kind: 'granted',
            name: 'legacy.bin',
            size: legacySize,
            offset: 0,
            length: 0,
            bytes: new ArrayBuffer(0),
          }
        }
        const offset = params.offset ?? 0
        const length = Math.min(params.length ?? PART_BYTES, legacySize - offset)
        return {
          kind: 'granted',
          name: 'legacy.bin',
          size: legacySize,
          offset,
          length,
          bytes: makeBytes(length, offset === 0 ? 0x31 : 0x32),
        }
      }
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'ok.bin',
          size: multiSize,
          mtimeMs: 5555,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      const length = Math.min(params.length ?? PART_BYTES, multiSize - offset)
      return {
        kind: 'granted',
        name: 'ok.bin',
        size: multiSize,
        mtimeMs: 5555,
        offset,
        length,
        bytes: makeBytes(length, offset === 0 ? 1 : offset === PART_BYTES ? 2 : 3),
      }
    })
    activeCleanup = harness.cleanup

    // 1. Unmodified multi-chunk file
    const multiEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/ok.bin' },
      (item) => multiEvents.push(item),
    )
    await vi.waitFor(() => expect(multiEvents.at(-1)?.state).toBe('done'))
    expect(harness.saved).toHaveLength(1)
    const multiBytes = new Uint8Array(await harness.saved[0]!.blob.arrayBuffer())
    expect(multiBytes.byteLength).toBe(multiSize)
    expect(multiBytes[0]).toBe(1)
    expect(multiBytes[PART_BYTES]).toBe(2)
    expect(multiBytes[PART_BYTES * 2]).toBe(3)
    expect(multiEvents.at(-1)).toMatchObject({
      state: 'done',
      bytesDone: multiSize,
      bytesTotal: multiSize,
    })

    // 2. Genuine 0-byte file
    const emptyEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/empty.txt' },
      (item) => emptyEvents.push(item),
    )
    await vi.waitFor(() => expect(emptyEvents.at(-1)?.state).toBe('done'))
    expect(harness.saved).toHaveLength(2)
    expect(harness.saved[1]!.name).toBe('empty.txt')
    expect(harness.saved[1]!.blob.size).toBe(0)
    expect(emptyEvents.at(-1)).toMatchObject({
      state: 'done',
      bytesDone: 0,
      bytesTotal: 0,
    })

    // 3. Legacy host omitting mtimeMs
    const legacyEvents: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/legacy.bin' },
      (item) => legacyEvents.push(item),
    )
    await vi.waitFor(() => expect(legacyEvents.at(-1)?.state).toBe('done'))
    expect(harness.saved).toHaveLength(3)
    const legacyBytes = new Uint8Array(await harness.saved[2]!.blob.arrayBuffer())
    expect(legacyBytes.byteLength).toBe(PART_BYTES + 256)
    expect(legacyBytes[0]).toBe(0x31)
    expect(legacyBytes[PART_BYTES]).toBe(0x32)
  })

  it('aborts saveMedia Blob fallback on equal-length rewrite and premature 0-byte EOF', async () => {
    const totalSize = 150 * 1024 * 1024 // > MAX_MEDIA_BYTES so media.open returns a /media/<token> URL
    let mode: 'rewrite' | 'truncate' = 'rewrite'
    const harness = await createBlobFallbackHarness(async (method, rawParams) => {
      expect(method).toBe('media.read')
      const params = rawParams as { offset?: number; length?: number }
      if (params.length === 0) {
        return {
          kind: 'granted',
          media: {
            name: 'movie.mp4',
            kind: 'video',
            mimeType: 'video/mp4',
            size: totalSize,
            mtimeMs: 1000,
            version: 'v1',
          },
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      if (offset === 0) {
        return {
          kind: 'granted',
          media: {
            name: 'movie.mp4',
            kind: 'video',
            mimeType: 'video/mp4',
            size: totalSize,
            mtimeMs: 1000,
            version: 'v1',
          },
          offset: 0,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 0x41),
        }
      }
      if (mode === 'rewrite') {
        return {
          kind: 'granted',
          media: {
            name: 'movie.mp4',
            kind: 'video',
            mimeType: 'video/mp4',
            size: totalSize,
            mtimeMs: 2000,
            version: 'v2',
          },
          offset,
          length: PART_BYTES,
          bytes: makeBytes(PART_BYTES, 0x42),
        }
      }
      return {
        kind: 'granted',
        media: {
          name: 'movie.mp4',
          kind: 'video',
          mimeType: 'video/mp4',
          size: PART_BYTES,
          mtimeMs: 1000,
          version: 'v1',
        },
        offset,
        length: 0,
        bytes: new ArrayBuffer(0),
      }
    })
    activeCleanup = harness.cleanup

    const opened = (await harness.mediaRequest(harness.link, 'media.open', {
      projectPath: '/proj',
      path: 'movie.mp4',
    })) as { kind: 'granted'; grant: { url: string } }
    expect(opened.kind).toBe('granted')

    const close1 = vi.fn()
    await expect(
      harness.saveMedia(opened.grant.url, async () => ({
        update: vi.fn(),
        close: close1,
      })),
    ).rejects.toThrow(FILE_CHANGED_ERROR)
    expect(close1).toHaveBeenCalledTimes(1)
    expect(harness.saved).toHaveLength(0)

    mode = 'truncate'
    const close2 = vi.fn()
    await expect(
      harness.saveMedia(opened.grant.url, async () => ({
        update: vi.fn(),
        close: close2,
      })),
    ).rejects.toThrow(FILE_CHANGED_ERROR)
    expect(close2).toHaveBeenCalledTimes(1)
    expect(harness.saved).toHaveLength(0)
  })

  it('pipelines concurrent multi-MiB file.read chunks in Blob fallback and reassembles in offset order (#11247)', async () => {
    expect(PART_BYTES).toBeGreaterThanOrEqual(4 * 1024 * 1024)
    const totalSize = PART_BYTES * 3 + 64
    let inFlight = 0
    let maxInFlight = 0
    const resolvers = new Map<number, () => void>()
    const harness = await createBlobFallbackHarness(async (method, rawParams) => {
      expect(method).toBe('file.read')
      const params = rawParams as FileReadParams
      if (params.length === 0) {
        return {
          kind: 'granted',
          name: 'deck.pptx',
          size: totalSize,
          mtimeMs: 7777,
          offset: 0,
          length: 0,
          bytes: new ArrayBuffer(0),
        }
      }
      const offset = params.offset ?? 0
      const length = Math.min(params.length ?? PART_BYTES, totalSize - offset)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise<void>((resolve) => {
        resolvers.set(offset, () => {
          inFlight--
          resolve()
        })
      })
      const fill = Math.floor(offset / PART_BYTES) + 1
      return {
        kind: 'granted',
        name: 'deck.pptx',
        size: totalSize,
        mtimeMs: 7777,
        offset,
        length,
        bytes: makeBytes(length, fill),
      }
    })
    activeCleanup = harness.cleanup

    const events: RemoteTransferItem[] = []
    await harness.downloadRemoteFileWeb(
      harness.link,
      { hostId: 'host-1', path: '/tmp/deck.pptx' },
      (item) => events.push(item),
    )

    // Pipeline launches multiple chunk requests concurrently before chunk 0 completes.
    await vi.waitFor(() => expect(resolvers.size).toBeGreaterThanOrEqual(3))
    expect(maxInFlight).toBeGreaterThanOrEqual(3)

    // Resolve chunks out of order (chunk 2, chunk 1, then chunk 0); output must stay ordered.
    resolvers.get(PART_BYTES * 2)!()
    resolvers.get(PART_BYTES)!()
    resolvers.get(0)!()

    // Chunk 3 is scheduled once chunk 0 completes.
    await vi.waitFor(() => expect(resolvers.has(PART_BYTES * 3)).toBe(true))
    resolvers.get(PART_BYTES * 3)!()

    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('done'))
    expect(harness.saved).toHaveLength(1)
    const bytes = new Uint8Array(await harness.saved[0]!.blob.arrayBuffer())
    expect(bytes.byteLength).toBe(totalSize)
    expect(bytes[0]).toBe(1)
    expect(bytes[PART_BYTES]).toBe(2)
    expect(bytes[PART_BYTES * 2]).toBe(3)
    expect(bytes[PART_BYTES * 3]).toBe(4)
  })
})
