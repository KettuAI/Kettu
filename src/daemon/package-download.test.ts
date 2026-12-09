import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  downloadVerifiedPackage,
  PackageDownloadError,
  type PackageDownloadProgress,
} from './package-download'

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

  it('检测到响应体长度截断时拒绝落盘并清理临时目录', async () => {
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
    expect(readdirSync(tmpDir)).toEqual([])
  })

  it('建连超时或流停滞超时时自动切换到下一可用源', async () => {
    const tmpDir = makeTmpRoot()
    const requested: string[] = []

    // 源 A 建连卡死，源 B 正常返回。
    const connectHangFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      requested.push(url)
      if (url.startsWith(SOURCE_A)) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      }
      return new Response(PAYLOAD, { headers: { 'content-length': String(PAYLOAD.byteLength) } })
    }) as typeof fetch

    const recoveredFromConnect = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A, SOURCE_B],
      userAgent: 'test',
      fetch: connectHangFetch,
      tmpDir,
      connectTimeoutMs: 40,
      stallTimeoutMs: 200,
    })
    expect(recoveredFromConnect.source).toBe(SOURCE_B)
    expect(requested).toHaveLength(2)
    rmSync(recoveredFromConnect.stageDir, { recursive: true, force: true })

    // 源 A 发送首块后彻底停滞（且流自身不监听 signal），仍能按 stallTimeoutMs 及时中止并切源。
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

    const recoveredFromStall = await downloadVerifiedPackage({
      version: '0.2.0',
      fileName: FILE_NAME,
      expectedSha256: PAYLOAD_SHA256,
      sources: [SOURCE_A, SOURCE_B],
      userAgent: 'test',
      fetch: stallFetch,
      tmpDir,
      connectTimeoutMs: 200,
      stallTimeoutMs: 50,
    })
    expect(recoveredFromStall.source).toBe(SOURCE_B)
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
          }, 20)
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
      slowSourceWindowMs: 45,
      minBytesPerSecond: 10 * 1024 * 1024,
      stallTimeoutMs: 500,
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
      slowSourceWindowMs: 45,
      minBytesPerSecond: 10 * 1024 * 1024,
      stallTimeoutMs: 500,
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
          setTimeout(() => controller.abort(new Error('user aborted')), 20)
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
        stallTimeoutMs: 500,
      }),
    ).rejects.toThrow(/user aborted/)

    expect(requested).toEqual([`${SOURCE_A}/download/v0.2.0/${FILE_NAME}`])
    expect(readdirSync(tmpDir)).toEqual([])
  })
})
