// Transfer BGRA bitmaps to an on-demand PNG worker, with native encoding as a fallback.

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { NativeImage } from 'electron'
import { createLogger } from '../log'
import pngWorkerPath from './png-worker?modulePath'
import type { PngEncodeReply, PngEncodeRequest } from './png-codec'

const log = createLogger('png-encoder')
const DEFAULT_ENCODE_TIMEOUT_MS = 10_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 60_000

interface PendingEncode {
  resolve: (reply: Extract<PngEncodeReply, { ok: true }>) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface PngEncoderOptions {
  workerPath?: string | null
  createWorker?: (path: string) => Worker
  timeoutMs?: number
  idleTimeoutMs?: number
}

/** 解析 PNG 编码 worker 的运行脚本路径（兼容 electron-vite 打包与源码直跑测试）。 */
export function resolvePngWorkerPath(): string | null {
  if (typeof pngWorkerPath === 'string' && pngWorkerPath.length > 0 && existsSync(pngWorkerPath)) {
    return pngWorkerPath
  }
  try {
    const sourcePath = fileURLToPath(new URL('./png-worker.ts', import.meta.url))
    if (existsSync(sourcePath)) return sourcePath
  } catch {
    // 路径不可用时由调用方回退原生同步编码。
  }
  return null
}

/** 根据 `NativeImage` 的多分辨率信息与位图总字节数，推导与 `toBitmap()` 严格一致的物理像素宽高。 */
function resolveBitmapSize(
  image: NativeImage,
  byteLength: number,
): { width: number; height: number } | null {
  if (byteLength <= 0 || byteLength % 4 !== 0) return null
  const pixels = byteLength / 4

  // Electron `getSize(1)` 返回默认 scaleFactor=1 匹配到的 representation 像素尺寸。
  const repSize = image.getSize(1)
  if (
    repSize &&
    Number.isSafeInteger(repSize.width) &&
    Number.isSafeInteger(repSize.height) &&
    repSize.width > 0 &&
    repSize.height > 0 &&
    repSize.width * repSize.height === pixels
  ) {
    return { width: repSize.width, height: repSize.height }
  }

  const dipSize = image.getSize()
  if (
    !dipSize ||
    !Number.isSafeInteger(dipSize.width) ||
    !Number.isSafeInteger(dipSize.height) ||
    dipSize.width <= 0 ||
    dipSize.height <= 0
  ) {
    return null
  }
  if (dipSize.width * dipSize.height === pixels) {
    return { width: dipSize.width, height: dipSize.height }
  }

  // Retina / HiDPI 下单个高倍表示可能使 `getSize()` 返回逻辑尺寸而 `toBitmap()` 返回物理像素。
  const factors = typeof image.getScaleFactors === 'function' ? image.getScaleFactors() : []
  for (const factor of factors) {
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) continue
    const width = Math.round(dipSize.width * factor)
    const height = Math.round(dipSize.height * factor)
    if (width > 0 && height > 0 && width * height === pixels) {
      return { width, height }
    }
  }

  const inferredScale = Math.sqrt(pixels / (dipSize.width * dipSize.height))
  if (Number.isFinite(inferredScale) && inferredScale > 0) {
    const width = Math.round(dipSize.width * inferredScale)
    const height = Math.round(dipSize.height * inferredScale)
    if (width > 0 && height > 0 && width * height === pixels) {
      return { width, height }
    }
  }
  return null
}

/** 将位图视图转为独占 `ArrayBuffer`：已独占时零拷贝直接返回，避免误 detach Node 共享 Buffer 池。 */
function toOwnedArrayBuffer(bitmap: Uint8Array): ArrayBuffer {
  if (
    bitmap.byteOffset === 0 &&
    bitmap.byteLength === bitmap.buffer.byteLength &&
    bitmap.buffer instanceof ArrayBuffer
  ) {
    return bitmap.buffer
  }
  // 注意：Node 的 `Buffer.prototype.slice()` 共享底层缓冲，必须显式分配新 Uint8Array 拷贝。
  const copy = new Uint8Array(bitmap.byteLength)
  copy.set(bitmap)
  return copy.buffer
}

/** 从 `NativeImage` 提取独占 BGRA 像素缓冲与对应物理尺寸；不可提取时返回 null 触发安全回退。 */
function extractBgraBitmap(
  image: NativeImage,
): { buffer: ArrayBuffer; width: number; height: number } | null {
  if (
    typeof image.toBitmap !== 'function' ||
    typeof image.getSize !== 'function' ||
    (typeof image.isEmpty === 'function' && image.isEmpty())
  ) {
    return null
  }
  const bitmap = image.toBitmap()
  if (!(bitmap instanceof Uint8Array) || bitmap.byteLength === 0) return null
  const size = resolveBitmapSize(image, bitmap.byteLength)
  if (!size) return null
  return {
    buffer: toOwnedArrayBuffer(bitmap),
    width: size.width,
    height: size.height,
  }
}

/** Reuse one worker across bursts and retire it after the last request settles. */
export class PngEncoderWorker {
  private worker: Worker | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingEncode>()
  private restarts: number[] = []
  private disabled = false
  private readonly timeoutMs: number
  private readonly idleTimeoutMs: number
  private idleTimer: NodeJS.Timeout | undefined
  private readonly createWorker: (path: string) => Worker
  private readonly customWorkerPath: string | null | undefined

  constructor(options: PngEncoderOptions = {}) {
    this.customWorkerPath = options.workerPath
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ENCODE_TIMEOUT_MS
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.createWorker = options.createWorker ?? ((path) => new Worker(path))
  }

  private ensureWorker(): Worker | null {
    if (this.disabled) return null
    if (this.worker) return this.worker
    const scriptPath =
      this.customWorkerPath !== undefined ? this.customWorkerPath : resolvePngWorkerPath()
    if (!scriptPath) {
      this.disabled = true
      return null
    }
    try {
      const worker = this.createWorker(scriptPath)
      this.watch(worker)
      worker.unref()
      this.worker = worker
      return worker
    } catch (error) {
      log.error('Could not start PNG worker', error)
      this.disabled = true
      return null
    }
  }

  private watch(worker: Worker): void {
    let lastError: Error | undefined
    worker.on('message', (reply: PngEncodeReply) => {
      if (this.worker !== worker) return
      const entry = this.takePending(reply.id)
      if (!entry) return
      if (reply.ok) return entry.resolve(reply)
      entry.reject(new Error(reply.error))
    })
    worker.on('error', (error: Error) => {
      lastError = error
    })
    worker.on('exit', (code: number) => {
      // Intentional stops detach first. A late exit must not affect the next worker's jobs or budget.
      if (this.worker !== worker) return
      this.worker = null
      this.cancelIdle()
      this.failAll(lastError ?? new Error(`PNG worker exited unexpectedly (code ${code})`))
      if (code === 0) return
      const now = Date.now()
      this.restarts = this.restarts.filter((at) => now - at < RESTART_WINDOW_MS)
      this.restarts.push(now)
      if (this.restarts.length > MAX_RESTARTS) this.disabled = true
    })
  }

  private cancelIdle(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private takePending(id: number): PendingEncode | undefined {
    const entry = this.pending.get(id)
    if (!entry) return undefined
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (this.pending.size === 0) {
      this.idleTimer = setTimeout(() => this.retireIdle(), this.idleTimeoutMs)
      this.idleTimer.unref()
    }
    return entry
  }

  private retireIdle(): void {
    if (this.pending.size !== 0) return
    void this.stopWorker().catch((error: unknown) =>
      log.error('Could not stop idle PNG worker', error),
    )
  }

  private async stopWorker(): Promise<void> {
    this.cancelIdle()
    const worker = this.worker
    this.worker = null
    if (worker) await worker.terminate()
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  /** Transfer an exclusively owned BGRA buffer to the worker. */
  encodeBgra(buffer: ArrayBuffer, width: number, height: number, format: 'png'): Promise<Buffer>
  encodeBgra(buffer: ArrayBuffer, width: number, height: number, format: 'dataUrl'): Promise<string>
  encodeBgra(
    buffer: ArrayBuffer,
    width: number,
    height: number,
    format: 'png' | 'dataUrl',
  ): Promise<Buffer | string> {
    const worker = this.ensureWorker()
    if (!worker) return Promise.reject(new Error('PNG 编码 worker 不可用'))

    this.cancelIdle()
    const id = this.nextId++
    return new Promise<Buffer | string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.takePending(id)) return
        reject(new Error(`PNG 编码超时（>${this.timeoutMs} ms）`))
      }, this.timeoutMs)
      timer.unref?.()

      this.pending.set(id, {
        timer,
        resolve: (reply) => {
          if (reply.format === 'dataUrl') {
            resolve(reply.dataUrl)
          } else {
            resolve(Buffer.from(reply.png.buffer, reply.png.byteOffset, reply.png.byteLength))
          }
        },
        reject,
      })

      try {
        const request: PngEncodeRequest = { id, buffer, width, height, format }
        worker.postMessage(request, [buffer])
      } catch (error) {
        this.takePending(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** 将 `NativeImage` 异步无损编码为 PNG `Buffer`，失败时安全回退 `image.toPNG()`。 */
  async encodeNativeImageToPng(image: NativeImage): Promise<Buffer> {
    const extracted = extractBgraBitmap(image)
    if (!extracted) return image.toPNG()
    try {
      return await this.encodeBgra(extracted.buffer, extracted.width, extracted.height, 'png')
    } catch {
      return image.toPNG()
    }
  }

  /** 将 `NativeImage` 异步无损编码为 `data:image/png;base64,...`，失败时安全回退 `image.toDataURL()`。 */
  async encodeNativeImageToDataUrl(image: NativeImage): Promise<string> {
    const extracted = extractBgraBitmap(image)
    if (!extracted) return image.toDataURL()
    try {
      return await this.encodeBgra(extracted.buffer, extracted.width, extracted.height, 'dataUrl')
    } catch {
      return image.toDataURL()
    }
  }

  shutdown(): Promise<void> {
    this.failAll(new Error('PNG 编码 worker 已关闭'))
    return this.stopWorker()
  }
}

let sharedEncoder: PngEncoderWorker | null = null

function getSharedEncoder(): PngEncoderWorker {
  sharedEncoder ??= new PngEncoderWorker()
  return sharedEncoder
}

export function encodeNativeImageToPng(image: NativeImage): Promise<Buffer> {
  return getSharedEncoder().encodeNativeImageToPng(image)
}

export function encodeNativeImageToDataUrl(image: NativeImage): Promise<string> {
  return getSharedEncoder().encodeNativeImageToDataUrl(image)
}

export async function shutdownPngEncoder(): Promise<void> {
  const encoder = sharedEncoder
  sharedEncoder = null
  if (encoder) await encoder.shutdown()
}
