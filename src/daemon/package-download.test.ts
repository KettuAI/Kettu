import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  defaultDaemonResumeDir,
  downloadVerifiedPackage,
  PackageDownloadError,
  RESUME_CACHE_DIR_NAME,
  STAGE_DIR_PREFIX,
  writeAll,
  type PackageDownloadProgress,
  type PackagePartHandle,
} from './package-download'
import { partFilePaths, UnsafeResumePathError, writePartMeta } from '../main/update-range-resume'

const FILE_NAME = 'kettu-daemon-linux-x64.tar.gz'
const SOURCE_A = 'https://download.kettu.sh'
const SOURCE_B = 'https://github.com/KettuAI/Kettu/releases'

const PAYLOAD = Buffer.from('kettu-daemon-archive-payload-'.repeat(256))
const PAYLOAD_SHA256 = createHash('sha256').update(PAYLOAD).digest('hex')

const tempRoots: string[] = []

function makeTmpRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-pkg-dl-test-'))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function chunkedResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
  delayMs = 0,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers })
}

describe('downloadVerifiedPackage', () => {
  it('完整下载安装包、上报递增进度、校验 SHA-256 并原子落盘无 .part 残留', async () => {
    const tmpDir = makeTmpRoot()
    const half = Math.floor(PAYLOAD.byteLength / 2)
    const progresses: PackageDownloadProgress[] = []

    const mockFetch = (async () =>
      chunkedResponse([PAYLOAD.subarray(0, half), PAYLOAD.subarray(half)], {
        'content-length': String(PAYLOAD.byteLength),
      })) as typeof fetch

    const result = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A, SOURCE_B],
      userAgent: 'Kettu-daemon/0.1.0 (linux; x64)',
      fetch: mockFetch,
      tmpDir,
      onProgress: (progress) => progresses.push(progress),
    })

    expect(result.source).toBe(SOURCE_A)
    expect(result.bytes).toBe(PAYLOAD.byteLength)
    expect(result.sha256).toBe(PAYLOAD_SHA256)
    expect(existsSync(result.filePath)).toBe(true)
    expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    // 原子重命名后暂存目录内只应存在最终文件，不应残留 .part。
    expect(readdirSync(result.stageDir)).toEqual([FILE_NAME])
    expect(progresses.at(0)?.percent).toBe(0)
    expect(progresses.some((entry) => entry.percent > 0 && entry.percent < 100)).toBe(true)
    expect(progresses.at(-1)?.percent).toBe(100)
  })

  it('校验和不匹配时清理 .part 并自动切换下一源；全部失败时清理暂存目录', async () => {
    const tmpDir = makeTmpRoot()
    const requested: string[] = []
    const corrupted = Buffer.from('corrupted-archive-data')

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      requested.push(url)
      if (url.startsWith(SOURCE_A)) {
        return new Response(corrupted, {
          headers: { 'content-length': String(corrupted.byteLength) },
        })
      }
      return new Response(PAYLOAD, {
        headers: { 'content-length': String(PAYLOAD.byteLength) },
      })
    }) as typeof fetch

    const ok = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A, SOURCE_B],
      userAgent: 'test',
      fetch: mockFetch,
      tmpDir,
    })
    expect(ok.source).toBe(SOURCE_B)
    expect(requested).toEqual([
      `${SOURCE_A}/download/v0.2.0/${FILE_NAME}`,
      `${SOURCE_B}/download/v0.2.0/${FILE_NAME}`,
    ])
    rmSync(ok.stageDir, { recursive: true, force: true })

    // 当全部源均返回损坏内容时，必须抛错且 tmpDir 下不留任何残留暂存目录。
    const allBadFetch = (async () =>
      new Response(corrupted, {
        headers: { 'content-length': String(corrupted.byteLength) },
      })) as typeof fetch

    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A, SOURCE_B],
        userAgent: 'test',
        fetch: allBadFetch,
        tmpDir,
      }),
    ).rejects.toThrow(PackageDownloadError)
    expect(readdirSync(tmpDir)).toEqual([])
  })

  it('检测到响应体长度截断时拒绝落盘，清理暂存目录但保留可续传 .part', async () => {
    const tmpDir = makeTmpRoot()
    const truncated = PAYLOAD.subarray(0, 100)
    const mockFetch = (async () =>
      new Response(truncated, {
        headers: { 'content-length': String(PAYLOAD.byteLength) },
      })) as typeof fetch

    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
      }),
    ).rejects.toThrow(/Incomplete download/)
    expect(readdirSync(tmpDir).filter((name) => name.startsWith(STAGE_DIR_PREFIX))).toEqual([])
    const { partPath } = partFilePaths(path.join(tmpDir, RESUME_CACHE_DIR_NAME), {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })
    expect(existsSync(partPath)).toBe(true)
    expect(readFileSync(partPath).equals(truncated)).toBe(true)
  })

  it('建连超时或流停滞超时时自动切换到下一可用源', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const tmpDir = makeTmpRoot()
      const requested: string[] = []

      // Source A hangs on connect; Source B responds normally.
      let resolveConnectEntered!: () => void
      const connectEntered = new Promise<void>((resolve) => {
        resolveConnectEntered = resolve
      })
      const connectHangFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        requested.push(url)
        if (url.startsWith(SOURCE_A)) {
          resolveConnectEntered()
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            })
          })
        }
        return new Response(PAYLOAD, { headers: { 'content-length': String(PAYLOAD.byteLength) } })
      }) as typeof fetch

      const connectPromise = downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A, SOURCE_B],
        userAgent: 'test',
        fetch: connectHangFetch,
        tmpDir,
        connectTimeoutMs: 1_000,
        stallTimeoutMs: 10_000,
      })
      await connectEntered
      vi.advanceTimersByTime(1_000)
      const recoveredFromConnect = await connectPromise
      expect(recoveredFromConnect.source).toBe(SOURCE_B)
      expect(requested).toHaveLength(2)
      rmSync(recoveredFromConnect.stageDir, { recursive: true, force: true })

      // Source A enqueues the first chunk then stalls without listening to signal; stallTimeoutMs
      // aborts it and switches to Source B.
      const stallFetch = (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.startsWith(SOURCE_A)) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(PAYLOAD.subarray(0, 64))
            },
          })
          return new Response(stream, { headers: { 'content-length': String(PAYLOAD.byteLength) } })
        }
        return new Response(PAYLOAD, { headers: { 'content-length': String(PAYLOAD.byteLength) } })
      }) as typeof fetch

      let resolveStallChunk!: () => void
      const stallChunkWritten = new Promise<void>((resolve) => {
        resolveStallChunk = resolve
      })
      const stallPromise = downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A, SOURCE_B],
        userAgent: 'test',
        fetch: stallFetch,
        tmpDir,
        connectTimeoutMs: 10_000,
        stallTimeoutMs: 1_000,
        onProgress: (progress) => {
          if (progress.source === SOURCE_A && progress.received >= 64) resolveStallChunk()
        },
      })
      await stallChunkWritten
      await Promise.resolve()
      vi.advanceTimersByTime(1_000)
      const recoveredFromStall = await stallPromise
      expect(recoveredFromStall.source).toBe(SOURCE_B)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('存在备用源时持续低速会触发慢源切换；若备用源不可达则对慢源放宽限速兜底完成', async () => {
    const tmpDir = makeTmpRoot()
    const logs: string[] = []
    const attempts: string[] = []

    const slowStream = (): Response => {
      let timer: ReturnType<typeof setInterval> | null = null
      let offset = 0
      const step = Math.ceil(PAYLOAD.byteLength / 6)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            if (offset >= PAYLOAD.byteLength) {
              if (timer) clearInterval(timer)
              controller.close()
              return
            }
            controller.enqueue(PAYLOAD.subarray(offset, offset + step))
            offset += step
          }, 40)
        },
        cancel() {
          if (timer) clearInterval(timer)
        },
      })
      return new Response(stream, { headers: { 'content-length': String(PAYLOAD.byteLength) } })
    }

    // 场景 1：源 A 慢（低于高门槛），源 B 快速返回 -> 立刻切到源 B。
    const switchFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      attempts.push(url)
      if (url.startsWith(SOURCE_A)) return slowStream()
      return new Response(PAYLOAD, { headers: { 'content-length': String(PAYLOAD.byteLength) } })
    }) as typeof fetch

    const switched = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A, SOURCE_B],
      userAgent: 'test',
      fetch: switchFetch,
      tmpDir,
      connectTimeoutMs: 5_000,
      slowSourceWindowMs: 100,
      minBytesPerSecond: 10 * 1024 * 1024,
      stallTimeoutMs: 5_000,
      onLog: (msg) => logs.push(msg),
    })
    expect(switched.source).toBe(SOURCE_B)
    expect(logs.some((line) => line.includes('Slow download'))).toBe(true)
    rmSync(switched.stageDir, { recursive: true, force: true })

    // 场景 2：源 A 慢、源 B 不可达（502）-> 切到源 B 失败后，对源 A 放宽低速阈值兜底完成。
    const fallbackAttempts: string[] = []
    const fallbackFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      fallbackAttempts.push(url)
      if (url.startsWith(SOURCE_B)) return new Response('bad gateway', { status: 502 })
      return slowStream()
    }) as typeof fetch

    const fallback = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A, SOURCE_B],
      userAgent: 'test',
      fetch: fallbackFetch,
      tmpDir,
      connectTimeoutMs: 5_000,
      slowSourceWindowMs: 100,
      minBytesPerSecond: 10 * 1024 * 1024,
      stallTimeoutMs: 5_000,
    })
    expect(fallback.source).toBe(SOURCE_A)
    expect(fallbackAttempts).toEqual([
      `${SOURCE_A}/download/v0.2.0/${FILE_NAME}`,
      `${SOURCE_B}/download/v0.2.0/${FILE_NAME}`,
      `${SOURCE_A}/download/v0.2.0/${FILE_NAME}`,
    ])
  })

  it('收到外部取消信号时立即中止下载、不再尝试后续源并清理暂存目录', async () => {
    const tmpDir = makeTmpRoot()
    const controller = new AbortController()
    const requested: string[] = []

    const mockFetch = (async (input: string | URL | Request) => {
      requested.push(String(input))
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(PAYLOAD.subarray(0, 32))
        },
      })
      return new Response(stream, { headers: { 'content-length': String(PAYLOAD.byteLength) } })
    }) as typeof fetch

    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A, SOURCE_B],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
        signal: controller.signal,
        stallTimeoutMs: 5_000,
        onProgress: (progress) => {
          if (progress.received >= 32 && !controller.signal.aborted) {
            controller.abort(new Error('user aborted'))
          }
        },
      }),
    ).rejects.toThrow(/user aborted/)

    expect(requested).toEqual([`${SOURCE_A}/download/v0.2.0/${FILE_NAME}`])
    expect(readdirSync(tmpDir).filter((name) => name.startsWith(STAGE_DIR_PREFIX))).toEqual([])
  })
})

interface RecordedRequest {
  url: string
  range: string | undefined
  ifRange: string | undefined
}

function sendPartialThenDrop(
  res: http.ServerResponse,
  chunk: Buffer,
  readyToDrop: Promise<void>,
): void {
  res.flushHeaders()
  res.write(chunk, () => {
    void readyToDrop.then(() => {
      if (!res.destroyed) res.destroy()
    })
  })
}

async function startRangeServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, count: number) => void,
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = []
  let count = 0
  const server = http.createServer((req, res) => {
    count++
    requests.push({
      url: req.url ?? '/',
      range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
      ifRange: typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined,
    })
    handler(req, res, count)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.()
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

describe('downloadVerifiedPackage HTTP Range resume over local mock HTTP server (#5804)', () => {
  const servers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of servers.splice(0)) {
      await close()
    }
  })

  it(
    'resumes via 206 Partial Content with If-Range ETag, verifies SHA-256, and advances cumulative progress',
    { timeout: 15_000 },
    async () => {
      const tmpDir = makeTmpRoot()
      const splitAt = Math.floor(PAYLOAD.byteLength * 0.4)
      const etag = '"v0.2.0-etag"'
      let resolveDrop!: () => void
      const dropReady = new Promise<void>((resolve) => {
        resolveDrop = resolve
      })

      const srv = await startRangeServer((req, res, count) => {
        if (count === 1) {
          res.writeHead(200, {
            'Content-Length': String(PAYLOAD.byteLength),
            'Accept-Ranges': 'bytes',
            ETag: etag,
          })
          sendPartialThenDrop(res, PAYLOAD.subarray(0, splitAt), dropReady)
          return
        }
        const match = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
        const start = match ? Number(match[1]) : 0
        const slice = PAYLOAD.subarray(start)
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${PAYLOAD.byteLength - 1}/${PAYLOAD.byteLength}`,
          'Content-Length': String(slice.byteLength),
          ETag: etag,
        })
        res.end(slice)
      })
      servers.push(srv.close)

      await expect(
        downloadVerifiedPackage({
          version: '0.2.0',
          fileName: FILE_NAME,
          expectedSha256: PAYLOAD_SHA256,
          sources: [srv.baseUrl],
          userAgent: 'test',
          fetch: globalThis.fetch,
          tmpDir,
          onProgress: (p) => {
            if (p.received >= splitAt) resolveDrop()
          },
        }),
      ).rejects.toThrow(PackageDownloadError)

      const progresses: PackageDownloadProgress[] = []
      const resumed = await downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [srv.baseUrl],
        userAgent: 'test',
        fetch: globalThis.fetch,
        tmpDir,
        onProgress: (p) => progresses.push(p),
      })

      expect(srv.requests).toHaveLength(2)
      expect(srv.requests[0]!.range).toBeUndefined()
      expect(srv.requests[1]!.range).toBe(`bytes=${splitAt}-`)
      expect(srv.requests[1]!.ifRange).toBe(etag)
      expect(resumed.bytes).toBe(PAYLOAD.byteLength)
      expect(resumed.sha256).toBe(PAYLOAD_SHA256)
      expect(readFileSync(resumed.filePath).equals(PAYLOAD)).toBe(true)
      expect(progresses[0]!.received).toBe(splitAt)
      expect(progresses.at(-1)!.percent).toBe(100)
    },
  )

  it(
    'falls back cleanly to byte 0 when server ignores Range and answers 200 OK',
    { timeout: 15_000 },
    async () => {
      const tmpDir = makeTmpRoot()
      const splitAt = 128
      let resolveDrop!: () => void
      const dropReady = new Promise<void>((resolve) => {
        resolveDrop = resolve
      })

      const srv = await startRangeServer((_req, res, count) => {
        if (count === 1) {
          res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
          sendPartialThenDrop(res, PAYLOAD.subarray(0, splitAt), dropReady)
          return
        }
        res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
        res.end(PAYLOAD)
      })
      servers.push(srv.close)

      await expect(
        downloadVerifiedPackage({
          version: '0.2.0',
          fileName: FILE_NAME,
          expectedSha256: PAYLOAD_SHA256,
          sources: [srv.baseUrl],
          userAgent: 'test',
          fetch: globalThis.fetch,
          tmpDir,
          onProgress: (p) => {
            if (p.received >= splitAt) resolveDrop()
          },
        }),
      ).rejects.toThrow(PackageDownloadError)

      const result = await downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [srv.baseUrl],
        userAgent: 'test',
        fetch: globalThis.fetch,
        tmpDir,
      })

      expect(srv.requests).toHaveLength(2)
      expect(srv.requests[1]!.range).toBe(`bytes=${splitAt}-`)
      expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    },
  )

  it(
    'truncates and retries from byte 0 automatically on 416 Range Not Satisfiable',
    { timeout: 15_000 },
    async () => {
      const tmpDir = makeTmpRoot()
      const splitAt = 256
      let resolveDrop!: () => void
      const dropReady = new Promise<void>((resolve) => {
        resolveDrop = resolve
      })

      const srv = await startRangeServer((req, res, count) => {
        if (count === 1) {
          res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
          sendPartialThenDrop(res, PAYLOAD.subarray(0, splitAt), dropReady)
          return
        }
        if (req.headers.range) {
          res.writeHead(416, { 'Content-Range': `bytes */${PAYLOAD.byteLength}` })
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
        res.end(PAYLOAD)
      })
      servers.push(srv.close)

      await expect(
        downloadVerifiedPackage({
          version: '0.2.0',
          fileName: FILE_NAME,
          expectedSha256: PAYLOAD_SHA256,
          sources: [srv.baseUrl],
          userAgent: 'test',
          fetch: globalThis.fetch,
          tmpDir,
          onProgress: (p) => {
            if (p.received >= splitAt) resolveDrop()
          },
        }),
      ).rejects.toThrow(PackageDownloadError)

      const result = await downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [srv.baseUrl],
        userAgent: 'test',
        fetch: globalThis.fetch,
        tmpDir,
      })

      expect(srv.requests).toHaveLength(3)
      expect(srv.requests[1]!.range).toBe(`bytes=${splitAt}-`)
      expect(srv.requests[2]!.range).toBeUndefined()
      expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    },
  )

  it(
    'guards against mismatched Content-Range offset or total length by restarting from byte 0',
    { timeout: 15_000 },
    async () => {
      const tmpDir = makeTmpRoot()
      const splitAt = 300
      let resolveDrop!: () => void
      const dropReady = new Promise<void>((resolve) => {
        resolveDrop = resolve
      })

      const srv = await startRangeServer((req, res, count) => {
        if (count === 1) {
          res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
          sendPartialThenDrop(res, PAYLOAD.subarray(0, splitAt), dropReady)
          return
        }
        if (req.headers.range) {
          // Deliberately send a wrong start offset (splitAt - 10) to verify mismatch protection.
          const badSlice = PAYLOAD.subarray(splitAt - 10)
          res.writeHead(206, {
            'Content-Range': `bytes ${splitAt - 10}-${PAYLOAD.byteLength - 1}/${PAYLOAD.byteLength}`,
            'Content-Length': String(badSlice.byteLength),
          })
          res.end(badSlice)
          return
        }
        res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
        res.end(PAYLOAD)
      })
      servers.push(srv.close)

      await expect(
        downloadVerifiedPackage({
          version: '0.2.0',
          fileName: FILE_NAME,
          expectedSha256: PAYLOAD_SHA256,
          sources: [srv.baseUrl],
          userAgent: 'test',
          fetch: globalThis.fetch,
          tmpDir,
          onProgress: (p) => {
            if (p.received >= splitAt) resolveDrop()
          },
        }),
      ).rejects.toThrow(PackageDownloadError)

      const result = await downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [srv.baseUrl],
        userAgent: 'test',
        fetch: globalThis.fetch,
        tmpDir,
      })

      expect(srv.requests).toHaveLength(3)
      expect(srv.requests[1]!.range).toBe(`bytes=${splitAt}-`)
      expect(srv.requests[2]!.range).toBeUndefined()
      expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    },
  )

  it(
    'resumes seamlessly across sources without forwarding source A ETag in If-Range',
    { timeout: 15_000 },
    async () => {
      const tmpDir = makeTmpRoot()
      const splitAt = 512
      let resolveDrop!: () => void
      const dropReady = new Promise<void>((resolve) => {
        resolveDrop = resolve
      })

      const sourceA = await startRangeServer((_req, res) => {
        res.writeHead(200, {
          'Content-Length': String(PAYLOAD.byteLength),
          ETag: '"source-a-etag"',
        })
        sendPartialThenDrop(res, PAYLOAD.subarray(0, splitAt), dropReady)
      })
      const sourceB = await startRangeServer((req, res) => {
        const match = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
        if (!match) {
          res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
          res.end(PAYLOAD)
          return
        }
        const start = Number(match[1])
        const slice = PAYLOAD.subarray(start)
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${PAYLOAD.byteLength - 1}/${PAYLOAD.byteLength}`,
          'Content-Length': String(slice.byteLength),
          ETag: '"source-b-etag"',
        })
        res.end(slice)
      })
      servers.push(sourceA.close, sourceB.close)

      const result = await downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [sourceA.baseUrl, sourceB.baseUrl],
        userAgent: 'test',
        fetch: globalThis.fetch,
        tmpDir,
        onProgress: (p) => {
          if (p.source === sourceA.baseUrl && p.received >= splitAt) resolveDrop()
        },
      })

      expect(result.source).toBe(sourceB.baseUrl)
      expect(sourceB.requests).toHaveLength(1)
      expect(sourceB.requests[0]!.range).toBe(`bytes=${splitAt}-`)
      expect(sourceB.requests[0]!.ifRange).toBeUndefined()
      expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    },
  )

  it('deletes a corrupted .part and redownloads cleanly from byte 0 when resumed SHA-256 fails', async () => {
    const tmpDir = makeTmpRoot()
    const resumeDir = path.join(tmpDir, RESUME_CACHE_DIR_NAME)
    const splitAt = 400
    const { partPath, metaPath } = partFilePaths(resumeDir, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })
    // Seed a corrupted prefix whose byte length matches splitAt.
    const corruptPrefix = Buffer.alloc(splitAt, 0x58)
    await import('node:fs/promises').then((fs) =>
      fs.mkdir(resumeDir, { recursive: true, mode: 0o700 }),
    )
    writeFileSync(partPath, corruptPrefix)
    await writePartMeta(metaPath, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      totalLength: PAYLOAD.byteLength,
      etag: null,
      sourceUrl: null,
      updatedAt: Date.now(),
    })

    const srv = await startRangeServer((req, res) => {
      const match = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
      if (match) {
        const start = Number(match[1])
        const slice = PAYLOAD.subarray(start)
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${PAYLOAD.byteLength - 1}/${PAYLOAD.byteLength}`,
          'Content-Length': String(slice.byteLength),
        })
        res.end(slice)
        return
      }
      res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
      res.end(PAYLOAD)
    })
    servers.push(srv.close)

    const result = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [srv.baseUrl],
      userAgent: 'test',
      fetch: globalThis.fetch,
      tmpDir,
    })

    // First attempt resumed at 400 and failed full SHA-256; second pass wiped .part and redownloaded.
    expect(srv.requests).toHaveLength(2)
    expect(srv.requests[0]!.range).toBe(`bytes=${splitAt}-`)
    expect(srv.requests[1]!.range).toBeUndefined()
    expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    expect(existsSync(partPath)).toBe(false)
    expect(existsSync(metaPath)).toBe(false)
  })

  it('cleans up stale cross-version and expired .part entries before starting a new download', async () => {
    const tmpDir = makeTmpRoot()
    const resumeDir = path.join(tmpDir, RESUME_CACHE_DIR_NAME)
    const oldPaths = partFilePaths(resumeDir, {
      version: '0.1.9',
      fileName: FILE_NAME,
      expectedHash: 'a'.repeat(64),
    })
    const expiredPaths = partFilePaths(resumeDir, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })
    await import('node:fs/promises').then((fs) =>
      fs.mkdir(resumeDir, { recursive: true, mode: 0o700 }),
    )
    writeFileSync(oldPaths.partPath, Buffer.from('old-version-bytes'))
    await writePartMeta(oldPaths.metaPath, {
      version: '0.1.9',
      fileName: FILE_NAME,
      expectedHash: 'a'.repeat(64),
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      totalLength: 1000,
      etag: null,
      sourceUrl: null,
      updatedAt: 10_000,
    })
    writeFileSync(expiredPaths.partPath, PAYLOAD.subarray(0, 100))
    await writePartMeta(expiredPaths.metaPath, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      totalLength: PAYLOAD.byteLength,
      etag: null,
      sourceUrl: null,
      updatedAt: 1_000,
    })

    const srv = await startRangeServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': String(PAYLOAD.byteLength) })
      res.end(PAYLOAD)
    })
    servers.push(srv.close)

    const result = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [srv.baseUrl],
      userAgent: 'test',
      fetch: globalThis.fetch,
      tmpDir,
      partTtlMs: 5_000,
      now: () => 20_000,
    })

    expect(srv.requests).toHaveLength(1)
    expect(srv.requests[0]!.range).toBeUndefined()
    expect(existsSync(oldPaths.partPath)).toBe(false)
    expect(existsSync(oldPaths.metaPath)).toBe(false)
    expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
  })
})

describe('downloadVerifiedPackage resume directory security (#6384)', () => {
  it('defaults to a user-private cache directory rather than shared /tmp/kettu-daemon-resume', () => {
    expect(
      defaultDaemonResumeDir({
        platform: 'linux',
        env: { XDG_CACHE_HOME: '/home/alice/.xdg-cache' },
        home: '/home/alice',
        tmpDir: '/tmp',
        uid: 1000,
      }),
    ).toBe(path.join('/home/alice/.xdg-cache', RESUME_CACHE_DIR_NAME))

    expect(
      defaultDaemonResumeDir({
        platform: 'linux',
        env: { XDG_CACHE_HOME: 'relative/ignored' },
        home: '/home/alice',
        tmpDir: '/tmp',
        uid: 1000,
      }),
    ).toBe(path.join('/home/alice', '.cache', RESUME_CACHE_DIR_NAME))

    expect(
      defaultDaemonResumeDir({
        platform: 'linux',
        env: {},
        home: '',
        tmpDir: '/tmp',
        uid: 1001,
      }),
    ).toBe(path.join('/tmp', `${RESUME_CACHE_DIR_NAME}-1001`))

    expect(
      defaultDaemonResumeDir({
        platform: 'darwin',
        env: {},
        home: '/Users/alice',
        tmpDir: '/tmp',
        uid: 501,
      }),
    ).toBe(path.join('/Users/alice', 'Library', 'Caches', RESUME_CACHE_DIR_NAME))

    expect(
      defaultDaemonResumeDir({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
        home: 'C:\\Users\\alice',
        tmpDir: 'C:\\Temp',
      }),
    ).toBe(path.join('C:\\Users\\alice\\AppData\\Local', RESUME_CACHE_DIR_NAME))
  })

  it('falls back to an isolated private directory when resumeDir is a symlink or world-writable', async () => {
    const tmpDir = makeTmpRoot()
    const attackerTarget = makeTmpRoot()
    const victimFile = path.join(attackerTarget, 'victim.txt')
    writeFileSync(victimFile, 'untouched-victim', 'utf8')

    // Case 1: Pre-created symlink at <tmpDir>/kettu-daemon-resume
    const symlinkResumeDir = path.join(tmpDir, RESUME_CACHE_DIR_NAME)
    symlinkSync(attackerTarget, symlinkResumeDir)
    const { partPath: plantedPart } = partFilePaths(attackerTarget, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })
    symlinkSync(victimFile, plantedPart)

    const logs: string[] = []
    const mockFetch = (async () =>
      new Response(PAYLOAD, {
        headers: { 'content-length': String(PAYLOAD.byteLength) },
      })) as typeof fetch

    const result = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A],
      userAgent: 'test',
      fetch: mockFetch,
      tmpDir,
      onLog: (msg) => logs.push(msg),
    })

    expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    expect(readFileSync(victimFile, 'utf8')).toBe('untouched-victim')
    expect(logs.some((line) => line.includes('isolated fallback'))).toBe(true)
    rmSync(result.stageDir, { recursive: true, force: true })
    // Ephemeral fallback directory must be cleaned up, leaving only the pre-existing symlink untouched.
    expect(readdirSync(tmpDir)).toEqual([RESUME_CACHE_DIR_NAME])

    // Case 2: Group/world-writable resumeDir on POSIX
    if (process.platform !== 'win32') {
      const worldWritableDir = path.join(tmpDir, 'world-writable-resume')
      mkdirSync(worldWritableDir, { mode: 0o777 })
      chmodSync(worldWritableDir, 0o777)
      const worldLogs: string[] = []

      const res2 = await downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
        resumeDir: worldWritableDir,
        onLog: (msg) => worldLogs.push(msg),
      })

      expect(readFileSync(res2.filePath).equals(PAYLOAD)).toBe(true)
      expect(readdirSync(worldWritableDir)).toEqual([])
      expect(worldLogs.some((line) => line.includes('isolated fallback'))).toBe(true)
      rmSync(res2.stageDir, { recursive: true, force: true })
    }
  })

  it('refuses a pre-existing symlink at partPath inside resumeDir without truncating target', async () => {
    const tmpDir = makeTmpRoot()
    const resumeDir = path.join(tmpDir, RESUME_CACHE_DIR_NAME)
    mkdirSync(resumeDir, { mode: 0o700 })
    const victimDir = makeTmpRoot()
    const victimFile = path.join(victimDir, 'secret-file')
    writeFileSync(victimFile, 'do-not-truncate', 'utf8')

    const { partPath } = partFilePaths(resumeDir, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })
    symlinkSync(victimFile, partPath)

    const mockFetch = (async () =>
      new Response(PAYLOAD, {
        headers: { 'content-length': String(PAYLOAD.byteLength) },
      })) as typeof fetch

    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A, SOURCE_B],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
      }),
    ).rejects.toThrow(UnsafeResumePathError)
    expect(readFileSync(victimFile, 'utf8')).toBe('do-not-truncate')
  })
})

function wrapHandle(
  rawHandle: FileHandle,
  overrides: Partial<PackagePartHandle>,
): PackagePartHandle {
  return {
    write: (buffer, offset, length, position) =>
      overrides.write
        ? overrides.write(buffer, offset, length, position)
        : rawHandle.write(buffer, offset, length, position),
    truncate: (len) => (overrides.truncate ? overrides.truncate(len) : rawHandle.truncate(len)),
    sync: () => (overrides.sync ? overrides.sync() : rawHandle.sync()),
    stat: () => (overrides.stat ? overrides.stat() : rawHandle.stat()),
    close: () => (overrides.close ? overrides.close() : rawHandle.close()),
  }
}

describe('writeAll (#7683)', () => {
  it('loops across partial FileHandle.write calls including subarray views and skips empty chunks', async () => {
    const writes: Array<{ chunk: string; position: number | null | undefined }> = []
    const handle = {
      write: async (
        buffer: Uint8Array,
        offset = 0,
        length = buffer.byteLength - offset,
        position?: number | null,
      ) => {
        const take = Math.min(length, 3)
        writes.push({
          chunk: Buffer.from(buffer.subarray(offset, offset + take)).toString('utf8'),
          position,
        })
        return { bytesWritten: take }
      },
    }

    expect(await writeAll(handle, Buffer.alloc(0), 4)).toBe(0)
    expect(writes).toEqual([])

    const framed = Buffer.from('PREFIX:abcdefgh', 'utf8')
    const slice = framed.subarray(7)
    expect(await writeAll(handle, slice, 10)).toBe(8)
    expect(writes).toEqual([
      { chunk: 'abc', position: 10 },
      { chunk: 'def', position: 13 },
      { chunk: 'gh', position: 16 },
    ])
  })

  it('rejects zero-progress, invalid bytesWritten, invalid startOffset, and aborted signals', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 9]) {
      await expect(
        writeAll(
          { write: async () => ({ bytesWritten: bad }) },
          Buffer.from('abcdefgh', 'utf8'),
          0,
        ),
      ).rejects.toThrow(PackageDownloadError)
    }

    // Returning more than the remaining slice on a subsequent iteration must also fail.
    let calls = 0
    await expect(
      writeAll(
        {
          write: async () => {
            calls++
            return { bytesWritten: calls === 1 ? 6 : 3 }
          },
        },
        Buffer.from('abcdefgh', 'utf8'),
        0,
      ),
    ).rejects.toThrow(/Invalid bytesWritten/)

    for (const badOffset of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
      await expect(
        writeAll(
          { write: async () => ({ bytesWritten: 1 }) },
          Buffer.from('ab', 'utf8'),
          badOffset,
        ),
      ).rejects.toThrow(RangeError)
    }

    const abort = new AbortController()
    let writeCalls = 0
    await expect(
      writeAll(
        {
          write: async () => {
            writeCalls++
            abort.abort(new Error('write aborted'))
            return { bytesWritten: 3 }
          },
        },
        Buffer.from('abcdefgh', 'utf8'),
        0,
        abort.signal,
      ),
    ).rejects.toThrow(/write aborted/)
    expect(writeCalls).toBe(1)
  })
})

describe('downloadVerifiedPackage short-write and on-disk verification (#7683)', () => {
  it('loops short FileHandle.write calls to completion, fsyncs, and stages an intact archive', async () => {
    const tmpDir = makeTmpRoot()
    const chunks = [
      PAYLOAD.subarray(0, 100),
      PAYLOAD.subarray(100, 333),
      PAYLOAD.subarray(333, 1200),
      PAYLOAD.subarray(1200),
    ]
    let writeCalls = 0
    let syncCalls = 0
    let statCalls = 0

    const mockFetch = (async () =>
      chunkedResponse(chunks, { 'content-length': String(PAYLOAD.byteLength) })) as typeof fetch

    const result = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A],
      userAgent: 'test',
      fetch: mockFetch,
      tmpDir,
      wrapPartHandle: (rawHandle) =>
        wrapHandle(rawHandle, {
          write: async (buffer, offset = 0, length = buffer.byteLength - offset, position) => {
            writeCalls++
            const take = Math.min(length, 61)
            return rawHandle.write(buffer, offset, take, position)
          },
          sync: async () => {
            syncCalls++
            await rawHandle.sync()
          },
          stat: async () => {
            statCalls++
            return rawHandle.stat()
          },
        }),
    })

    expect(writeCalls).toBeGreaterThan(chunks.length)
    expect(syncCalls).toBe(1)
    expect(statCalls).toBe(1)
    expect(result.bytes).toBe(PAYLOAD.byteLength)
    expect(result.sha256).toBe(PAYLOAD_SHA256)
    expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    expect(readdirSync(result.stageDir)).toEqual([FILE_NAME])
    expect(existsSync(path.join(tmpDir, RESUME_CACHE_DIR_NAME))).toBe(false)
  })

  it('loops short FileHandle.write calls on resumed 206 downloads and verifies full on-disk hash', async () => {
    const tmpDir = makeTmpRoot()
    const resumeDir = path.join(tmpDir, RESUME_CACHE_DIR_NAME)
    const splitAt = 512
    const { partPath, metaPath } = partFilePaths(resumeDir, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })
    mkdirSync(resumeDir, { recursive: true, mode: 0o700 })
    writeFileSync(partPath, PAYLOAD.subarray(0, splitAt))
    await writePartMeta(metaPath, {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
      hashAlgorithm: 'sha256',
      hashEncoding: 'hex',
      totalLength: PAYLOAD.byteLength,
      etag: '"v0.2.0-etag"',
      sourceUrl: `${SOURCE_A}/download/v0.2.0/${FILE_NAME}`,
      updatedAt: Date.now(),
    })

    const tail = PAYLOAD.subarray(splitAt)
    let writeCalls = 0
    const mockFetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(tail.subarray(0, 1024))
            controller.enqueue(tail.subarray(1024))
            controller.close()
          },
        }),
        {
          status: 206,
          headers: {
            'content-range': `bytes ${splitAt}-${PAYLOAD.byteLength - 1}/${PAYLOAD.byteLength}`,
            'content-length': String(tail.byteLength),
            etag: '"v0.2.0-etag"',
          },
        },
      )) as typeof fetch

    const result = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A],
      userAgent: 'test',
      fetch: mockFetch,
      tmpDir,
      wrapPartHandle: (rawHandle) =>
        wrapHandle(rawHandle, {
          write: async (buffer, offset = 0, length = buffer.byteLength - offset, position) => {
            writeCalls++
            const take = Math.min(length, 73)
            return rawHandle.write(buffer, offset, take, position)
          },
        }),
    })

    expect(writeCalls).toBeGreaterThan(2)
    expect(readFileSync(result.filePath).equals(PAYLOAD)).toBe(true)
    expect(existsSync(partPath)).toBe(false)
    expect(existsSync(metaPath)).toBe(false)
  })

  it('rejects zero-progress or out-of-range short writes, cleans temp files, and falls back to backup source', async () => {
    const tmpDir = makeTmpRoot()
    const { partPath, metaPath } = partFilePaths(path.join(tmpDir, RESUME_CACHE_DIR_NAME), {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })

    // Case 1: Zero progress after writing a partial prefix fails and removes all temporary files.
    let zeroProgressCalls = 0
    const singleFetch = (async () =>
      chunkedResponse([PAYLOAD.subarray(0, 256), PAYLOAD.subarray(256)], {
        'content-length': String(PAYLOAD.byteLength),
      })) as typeof fetch

    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A],
        userAgent: 'test',
        fetch: singleFetch,
        tmpDir,
        wrapPartHandle: (rawHandle) =>
          wrapHandle(rawHandle, {
            write: async (buffer, offset = 0, length = buffer.byteLength - offset, position) => {
              zeroProgressCalls++
              if (zeroProgressCalls === 1) {
                return rawHandle.write(buffer, offset, Math.min(length, 32), position)
              }
              return { bytesWritten: 0 }
            },
          }),
      }),
    ).rejects.toThrow(/Short write made no progress/)
    expect(existsSync(partPath)).toBe(false)
    expect(existsSync(metaPath)).toBe(false)
    expect(readdirSync(tmpDir)).toEqual([])

    // Case 2: Out-of-range bytesWritten on source A wipes .part and lets source B complete cleanly.
    let attempt = 0
    const dualFetch = (async () =>
      new Response(PAYLOAD, {
        headers: { 'content-length': String(PAYLOAD.byteLength) },
      })) as typeof fetch

    const recovered = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A, SOURCE_B],
      userAgent: 'test',
      fetch: dualFetch,
      tmpDir,
      wrapPartHandle: (rawHandle) => {
        attempt++
        if (attempt === 1) {
          return wrapHandle(rawHandle, {
            write: async (_buffer, _offset, length = 0) => ({ bytesWritten: length + 1 }),
          })
        }
        return rawHandle
      },
    })
    expect(recovered.source).toBe(SOURCE_B)
    expect(readFileSync(recovered.filePath).equals(PAYLOAD)).toBe(true)
    rmSync(recovered.stageDir, { recursive: true, force: true })
    expect(readdirSync(tmpDir)).toEqual([])
  })

  it('hashes the actual persisted .part file on fresh downloads and rejects silent on-disk corruption', async () => {
    const tmpDir = makeTmpRoot()
    const { partPath, metaPath } = partFilePaths(path.join(tmpDir, RESUME_CACHE_DIR_NAME), {
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedHash: PAYLOAD_SHA256,
    })

    // Stream delivers the exact valid PAYLOAD (in-memory hash matches PAYLOAD_SHA256), while the
    // disk handle leaves a zero-filled hole of identical byte length and claims full bytesWritten.
    let firstWrite = true
    const mockFetch = (async () =>
      chunkedResponse([PAYLOAD.subarray(0, 512), PAYLOAD.subarray(512)], {
        'content-length': String(PAYLOAD.byteLength),
      })) as typeof fetch

    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
        wrapPartHandle: (rawHandle) =>
          wrapHandle(rawHandle, {
            write: async (buffer, offset = 0, length = buffer.byteLength - offset, position) => {
              if (firstWrite) {
                firstWrite = false
                const zeroHole = Buffer.alloc(length, 0)
                await rawHandle.write(zeroHole, 0, length, position)
                return { bytesWritten: length }
              }
              return rawHandle.write(buffer, offset, length, position)
            },
          }),
      }),
    ).rejects.toThrow(/Checksum mismatch/)

    expect(existsSync(partPath)).toBe(false)
    expect(existsSync(metaPath)).toBe(false)
    expect(readdirSync(tmpDir)).toEqual([])
  })

  it('rejects silently truncated persisted .part files and sync failures without leaving temp files', async () => {
    const tmpDir = makeTmpRoot()
    const mockFetch = (async () =>
      new Response(PAYLOAD, {
        headers: { 'content-length': String(PAYLOAD.byteLength) },
      })) as typeof fetch

    // Case 1: Storage silently drops tail bytes while claiming full bytesWritten; stat catches it.
    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
        wrapPartHandle: (rawHandle) =>
          wrapHandle(rawHandle, {
            write: async (buffer, offset = 0, length = buffer.byteLength - offset, position) => {
              const truncatedLen = Math.max(1, length - 64)
              await rawHandle.write(buffer, offset, truncatedLen, position)
              return { bytesWritten: length }
            },
          }),
      }),
    ).rejects.toThrow(/Persisted download size mismatch/)
    expect(readdirSync(tmpDir)).toEqual([])

    // Case 2: File is truncated on disk right after close() before hashFile(); on-disk SHA-256 catches it.
    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
        wrapPartHandle: (rawHandle, partPath) =>
          wrapHandle(rawHandle, {
            close: async () => {
              await rawHandle.close()
              truncateSync(partPath, PAYLOAD.byteLength - 128)
            },
          }),
      }),
    ).rejects.toThrow(/Checksum mismatch/)
    expect(readdirSync(tmpDir)).toEqual([])

    // Case 3: fsync fails during finalize; handle is closed and temporary files are removed.
    let closed = false
    await expect(
      downloadVerifiedPackage({
        version: '0.2.0',
        fileName: FILE_NAME,
        expectedSha256: PAYLOAD_SHA256,
        sources: [SOURCE_A],
        userAgent: 'test',
        fetch: mockFetch,
        tmpDir,
        wrapPartHandle: (rawHandle) =>
          wrapHandle(rawHandle, {
            sync: async () => {
              throw new Error('EIO: simulated flush failure')
            },
            close: async () => {
              closed = true
              await rawHandle.close()
            },
          }),
      }),
    ).rejects.toThrow(/Could not finalize downloaded file/)
    expect(closed).toBe(true)
    expect(readdirSync(tmpDir)).toEqual([])
  })

  it('does not delete resumeDir out from under a replacement download when a prior download is aborted', async () => {
    const tmpDir = makeTmpRoot()
    const abortFirst = new AbortController()
    let firstFetchStarted = false
    let callCount = 0

    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      callCount++
      if (callCount === 1) {
        firstFetchStarted = true
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('Aborted')),
            { once: true },
          )
        })
      }
      return new Response(PAYLOAD, {
        status: 200,
        headers: { 'content-length': String(PAYLOAD.byteLength) },
      })
    }) as typeof fetch

    const first = downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A],
      userAgent: 'test',
      fetch: mockFetch,
      tmpDir,
      signal: abortFirst.signal,
    })

    while (!firstFetchStarted) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    // Abort the first download and start the replacement immediately without awaiting teardown.
    abortFirst.abort(new Error('Superseded'))
    const second = downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A],
      userAgent: 'test',
      fetch: mockFetch,
      tmpDir,
    })

    await expect(first).rejects.toThrow(/Superseded/)
    const result = await second
    expect(result.sha256).toBe(PAYLOAD_SHA256)
    expect(existsSync(path.join(tmpDir, RESUME_CACHE_DIR_NAME))).toBe(false)
  })
})
