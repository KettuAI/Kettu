// 守护进程安装包分阶段下载器：
// 在 Node 端复用 proxiedFetch 流式下载安装包并同步计算 SHA-256，支持建连超时、停滞超时与
// 有备用源时的低速慢源自动切换；校验完整后原子落盘，任意失败或取消均立即清理临时文件与目录。

import { createHash } from 'node:crypto'
import { mkdtemp, open, rename, rm, type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** 暂存安装包目录前缀（与清理逻辑共享）。 */
export const STAGE_DIR_PREFIX = 'kettu-daemon-stage-'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_STALL_TIMEOUT_MS = 15_000
const DEFAULT_SLOW_SOURCE_WINDOW_MS = 15_000
/** 存在备用源时触发慢源切换的最低吞吐量阈值（64 KB/s）。 */
const DEFAULT_MIN_BYTES_PER_SECOND = 64 * 1024
/** 单包体积硬上限（512 MiB），防止异常响应耗尽磁盘。 */
const DEFAULT_MAX_PACKAGE_BYTES = 512 * 1024 * 1024
/** 缺少 Content-Length 时用于渐进估算进度的参考尺度（40 MiB）。 */
const UNKNOWN_TOTAL_SCALE_BYTES = 40 * 1024 * 1024

export interface PackageDownloadProgress {
  /** 已接收字节数。 */
  received: number
  /** 响应头声明的总字节数；缺失时为 null。 */
  total: number | null
  /** 归一化后的百分比（0..100）。 */
  percent: number
  /** 当前正在尝试的下载源 URL。 */
  source: string
}

export interface DownloadPackageOptions {
  /** 目标版本号（不含前缀 v）。 */
  version: string
  /** 安装包文件名，如 kettu-daemon-linux-x64.tar.gz。 */
  fileName: string
  /** 已验签 checksums 中的 64 位十六进制 SHA-256 期望值。 */
  expectedSha256: string
  /** 按优先级排序的候选下载源列表。 */
  sources: readonly string[]
  userAgent: string
  fetch: typeof fetch
  /** 暂存目录的父目录，默认 os.tmpdir()。 */
  tmpDir?: string
  /** 外部取消信号（用户取消或守护进程停止）。 */
  signal?: AbortSignal
  /** 建连与首包响应头超时（毫秒）。 */
  connectTimeoutMs?: number
  /** 连续无新字节到达的停滞超时（毫秒）。 */
  stallTimeoutMs?: number
  /** 存在备用源时的低速吞吐检测窗口（毫秒）。 */
  slowSourceWindowMs?: number
  /** 存在备用源时的最低吞吐量阈值（字节/秒）。 */
  minBytesPerSecond?: number
  /** 安装包体积硬上限（字节）。 */
  maxBytes?: number
  /** 下载进度回调。 */
  onProgress?: (progress: PackageDownloadProgress) => void
  /** 日志输出回调。 */
  onLog?: (message: string) => void
  /** 时钟函数，供测试注入。 */
  now?: () => number
}

export interface DownloadedPackage {
  /** 独占暂存目录路径（调用方移交或废弃后负责清理）。 */
  stageDir: string
  /** 已校验通过的完整安装包文件路径。 */
  filePath: string
  /** 实际下载成功的源 URL。 */
  source: string
  /** 安装包实际字节数。 */
  bytes: number
  /** 校验通过的小写 SHA-256 摘要。 */
  sha256: string
}

/** 安装包下载、超时、完整性或校验失败错误。 */
export class PackageDownloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PackageDownloadError'
  }
}

/** 内部错误：标记当前源因吞吐持续低于阈值而主动切走，可在全部高速源失败后作为最后兜底重试。 */
class SlowSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SlowSourceError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatRate(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
}

function parseContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length')?.trim()
  if (!raw || !/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function computePercent(received: number, total: number | null): number {
  if (total !== null && total > 0) {
    return Math.max(0, Math.min(99, Math.floor((received * 100) / total)))
  }
  if (received <= 0) return 0
  return Math.min(95, Math.floor(95 * (1 - Math.exp(-received / UNKNOWN_TOTAL_SCALE_BYTES))))
}

function uniqueSources(sources: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of sources) {
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function packageUrl(source: string, version: string, fileName: string): string {
  return `${source}/download/v${encodeURIComponent(version)}/${encodeURIComponent(fileName)}`
}

type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

/** 安全等待响应体读取或 AbortSignal 中止，防止底层自定义流忽略 fetch signal 导致永久卡死。 */
function readChunkOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<StreamReadResult> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Download aborted'),
    )
  }
  return new Promise<StreamReadResult>((resolve, reject) => {
    const onAbort = (): void => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('Download aborted')
      void reader.cancel(reason).catch(() => {})
      reject(reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (chunk) => {
        signal.removeEventListener('abort', onAbort)
        resolve(chunk)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

interface SingleAttemptOptions {
  source: string
  url: string
  partPath: string
  expectedSha256: string
  userAgent: string
  fetch: typeof fetch
  signal?: AbortSignal
  connectTimeoutMs: number
  stallTimeoutMs: number
  slowSourceWindowMs: number
  minBytesPerSecond: number
  enforceSlowThreshold: boolean
  maxBytes: number
  onProgress?: (progress: PackageDownloadProgress) => void
  now: () => number
}

async function downloadFromSingleSource(
  options: SingleAttemptOptions,
): Promise<{ bytes: number; sha256: string }> {
  const {
    source,
    url,
    partPath,
    expectedSha256,
    userAgent,
    fetch: doFetch,
    signal: externalSignal,
    connectTimeoutMs,
    stallTimeoutMs,
    slowSourceWindowMs,
    minBytesPerSecond,
    enforceSlowThreshold,
    maxBytes,
    onProgress,
    now,
  } = options

  await rm(partPath, { force: true }).catch(() => {})

  const attemptAbort = new AbortController()
  const onExternalAbort = (): void => {
    attemptAbort.abort(externalSignal?.reason ?? new Error('Download cancelled'))
  }
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  let slowTimer: ReturnType<typeof setTimeout> | null = null
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let handle: FileHandle | null = null

  const clearTimers = (): void => {
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
    if (slowTimer) {
      clearTimeout(slowTimer)
      slowTimer = null
    }
  }

  try {
    connectTimer = setTimeout(() => {
      attemptAbort.abort(
        new PackageDownloadError(`Timed out connecting to ${url} after ${connectTimeoutMs}ms`),
      )
    }, connectTimeoutMs)
    connectTimer.unref?.()

    const response = await doFetch(url, {
      headers: { 'User-Agent': userAgent },
      signal: attemptAbort.signal,
    })

    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = null
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new PackageDownloadError(`Could not download ${url}: it answered ${response.status}`)
    }
    if (!response.body) {
      throw new PackageDownloadError(`Could not download ${url}: it answered with nothing`)
    }

    const total = parseContentLength(response.headers)
    if (total !== null && total > maxBytes) {
      await response.body.cancel().catch(() => {})
      throw new PackageDownloadError(
        `Could not download ${url}: package size ${total} exceeds limit ${maxBytes}`,
      )
    }

    handle = await open(partPath, 'w', 0o600)
    reader = response.body.getReader()
    const hash = createHash('sha256')
    let bytes = 0
    let windowStart = now()
    let windowBytes = 0

    const armStallTimer = (): void => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        attemptAbort.abort(
          new PackageDownloadError(
            `Download stalled on ${source} (no data for ${stallTimeoutMs}ms)`,
          ),
        )
      }, stallTimeoutMs)
      stallTimer.unref?.()
    }

    const armSlowTimer = (): void => {
      if (!enforceSlowThreshold) return
      if (slowTimer) clearTimeout(slowTimer)
      slowTimer = setTimeout(() => {
        const elapsedMs = Math.max(1, now() - windowStart)
        const rate = (windowBytes * 1000) / elapsedMs
        if (rate < minBytesPerSecond) {
          attemptAbort.abort(
            new SlowSourceError(
              `Slow download on ${source} (${formatRate(rate)} < ${formatRate(minBytesPerSecond)})`,
            ),
          )
          return
        }
        // 本窗口吞吐达标，重置滑动窗口继续监测后续降速。
        windowStart = now()
        windowBytes = 0
        armSlowTimer()
      }, slowSourceWindowMs)
      slowTimer.unref?.()
    }

    armStallTimer()
    armSlowTimer()
    onProgress?.({ received: 0, total, percent: 0, source })

    for (;;) {
      const { done, value } = await readChunkOrAbort(reader, attemptAbort.signal)
      if (done) break
      if (!value || value.byteLength === 0) continue

      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new PackageDownloadError(
          `Could not download ${url}: package exceeded limit of ${maxBytes} bytes`,
        )
      }

      windowBytes += value.byteLength
      armStallTimer()

      if (enforceSlowThreshold) {
        const elapsedMs = now() - windowStart
        if (elapsedMs >= slowSourceWindowMs) {
          const rate = (windowBytes * 1000) / Math.max(1, elapsedMs)
          if (rate < minBytesPerSecond) {
            throw new SlowSourceError(
              `Slow download on ${source} (${formatRate(rate)} < ${formatRate(minBytesPerSecond)})`,
            )
          }
          windowStart = now()
          windowBytes = 0
          armSlowTimer()
        }
      }

      hash.update(value)
      await handle.write(value)
      onProgress?.({
        received: bytes,
        total,
        percent: computePercent(bytes, total),
        source,
      })
    }

    clearTimers()

    if (bytes === 0) {
      throw new PackageDownloadError(`Could not download ${url}: empty package archive`)
    }
    if (total !== null && bytes !== total) {
      throw new PackageDownloadError(
        `Incomplete download from ${url}: received ${bytes} of ${total} bytes`,
      )
    }

    const actualSha256 = hash.digest('hex')
    if (actualSha256 !== expectedSha256) {
      throw new PackageDownloadError(
        `Checksum mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}`,
      )
    }

    await handle.close()
    handle = null
    onProgress?.({ received: bytes, total: total ?? bytes, percent: 100, source })
    return { bytes, sha256: actualSha256 }
  } catch (error) {
    if (reader) {
      await reader.cancel().catch(() => {})
    }
    if (handle) {
      await handle.close().catch(() => {})
      handle = null
    }
    await rm(partPath, { force: true }).catch(() => {})
    if (externalSignal?.aborted) throw externalSignal.reason
    if (attemptAbort.signal.aborted && attemptAbort.signal.reason instanceof Error) {
      throw attemptAbort.signal.reason
    }
    if (error instanceof SlowSourceError || error instanceof PackageDownloadError) {
      throw error
    }
    throw new PackageDownloadError(`Could not download ${url}: ${errorMessage(error)}`)
  } finally {
    clearTimers()
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
    if (handle) {
      await handle.close().catch(() => {})
    }
  }
}

/**
 * 按优先级从候选下载源完整下载守护进程安装包并进行 SHA-256 完整性校验：
 * - 建连超时、停滞超时或存在备用源时的低速慢源均自动切源；
 * - 若所有高速源均不可达，会对先前因慢速跳过的源执行最后一次不限低速的兜底尝试；
 * - 校验通过后原子 rename 为最终文件；任意失败、超时或取消均立即清理暂存目录不留残片。
 */
export async function downloadVerifiedPackage(
  options: DownloadPackageOptions,
): Promise<DownloadedPackage> {
  const expectedSha256 = options.expectedSha256.trim().toLowerCase()
  if (!SHA256_HEX_RE.test(expectedSha256)) {
    throw new PackageDownloadError(`Invalid SHA-256 checksum for ${options.fileName}`)
  }
  const sources = uniqueSources(options.sources)
  if (sources.length === 0) {
    throw new PackageDownloadError('No download sources configured for daemon package')
  }
  if (options.signal?.aborted) {
    throw options.signal.reason
  }

  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
  const slowSourceWindowMs = options.slowSourceWindowMs ?? DEFAULT_SLOW_SOURCE_WINDOW_MS
  const minBytesPerSecond = options.minBytesPerSecond ?? DEFAULT_MIN_BYTES_PER_SECOND
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PACKAGE_BYTES
  const now = options.now ?? (() => Date.now())

  const stageDir = await mkdtemp(path.join(options.tmpDir ?? os.tmpdir(), STAGE_DIR_PREFIX))
  const partPath = path.join(stageDir, `${options.fileName}.part`)
  const finalPath = path.join(stageDir, options.fileName)

  const queue: { source: string; allowSlowFallback: boolean }[] = sources.map((source) => ({
    source,
    allowSlowFallback: true,
  }))
  const slowFallbacks: { source: string; allowSlowFallback: boolean }[] = []
  const failures: string[] = []

  try {
    let index = 0
    while (index < queue.length) {
      if (options.signal?.aborted) throw options.signal.reason
      const current = queue[index]!
      const remainingFastSources = queue.length - 1 - index
      const enforceSlowThreshold = current.allowSlowFallback && remainingFastSources > 0
      const url = packageUrl(current.source, options.version, options.fileName)

      try {
        const result = await downloadFromSingleSource({
          source: current.source,
          url,
          partPath,
          expectedSha256,
          userAgent: options.userAgent,
          fetch: options.fetch,
          signal: options.signal,
          connectTimeoutMs,
          stallTimeoutMs,
          slowSourceWindowMs,
          minBytesPerSecond,
          enforceSlowThreshold,
          maxBytes,
          onProgress: options.onProgress,
          now,
        })
        await rename(partPath, finalPath)
        return {
          stageDir,
          filePath: finalPath,
          source: current.source,
          bytes: result.bytes,
          sha256: result.sha256,
        }
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason
        const detail = errorMessage(error)
        failures.push(detail)
        if (error instanceof SlowSourceError) {
          slowFallbacks.push({ source: current.source, allowSlowFallback: false })
        }
        const nextSource = queue[index + 1]?.source
        if (nextSource) {
          options.onLog?.(`${detail}; switching to ${nextSource}`)
        } else if (slowFallbacks.length > 0) {
          // 其余高速源全部失败时，将先前因低速切走的源作为最后兜底重试（不再启用低速阈值）。
          const fallback = slowFallbacks.shift()!
          queue.push(fallback)
          options.onLog?.(`${detail}; retrying slow source ${fallback.source} without speed limit`)
        }
      }
      index++
    }

    throw new PackageDownloadError(
      `Could not download ${options.fileName} for ${options.version}: ${failures.join('; ')}`,
    )
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
