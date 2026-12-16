import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { DEVICE_SCREENSHOT_JPEG_QUALITY, DEVICE_SCREENSHOT_MAX_SIDE } from '@shared/device-agent'
import type { Platform } from '@shared/platform'

export { DEVICE_SCREENSHOT_JPEG_QUALITY, DEVICE_SCREENSHOT_MAX_SIDE }

const SIPS_PATH = '/usr/bin/sips'
const SIPS_TIMEOUT_MS = 5_000
const SIPS_MAX_BUFFER = 64 * 1024
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const PNG_MAX_DIMENSION = 0x7fffffff

export type DeviceScreenshotMimeType = 'image/jpeg' | 'image/png'

export interface CompressedDeviceScreenshot {
  bytes: Buffer
  mimeType: DeviceScreenshotMimeType
}

export interface CompressDeviceScreenshotOptions {
  maxSide?: number
  quality?: number
  timeoutMs?: number
  signal?: AbortSignal
  platform?: Platform
  /** Injectable `/usr/bin/sips` runner for unit tests. */
  runSips?: (args: string[], options: { timeoutMs: number; signal?: AbortSignal }) => Promise<void>
}

export function isJpegBytes(buf: Uint8Array): boolean {
  return buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
}

/** Reads pixel dimensions from a PNG IHDR chunk, or null if the buffer is not a valid PNG header. */
export function readPngDimensions(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.byteLength < 24) return null
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null
  }
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
    return null
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  if (width <= 0 || height <= 0 || width > PNG_MAX_DIMENSION || height > PNG_MAX_DIMENSION) {
    return null
  }
  return { width, height }
}

function defaultRunSips(
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      SIPS_PATH,
      args,
      {
        timeout: options.timeoutMs,
        maxBuffer: SIPS_MAX_BUFFER,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error) => {
        if (error) reject(error)
        else resolve()
      },
    )
  })
}

/**
 * Downscales and JPEG-compresses a device screenshot file on macOS via `/usr/bin/sips` before
 * crossing IPC. Never upscales smaller captures, always cleans up its temporary `.jpg`, and falls
 * back to the original PNG on other platforms, on errors, or when the JPEG is not smaller.
 */
export async function compressDeviceScreenshotFile(
  filePath: string,
  rawPng: Buffer,
  options: CompressDeviceScreenshotOptions = {},
): Promise<CompressedDeviceScreenshot> {
  if (rawPng.byteLength === 0) return { bytes: rawPng, mimeType: 'image/png' }
  if (isJpegBytes(rawPng)) return { bytes: rawPng, mimeType: 'image/jpeg' }

  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' || options.signal?.aborted) {
    return { bytes: rawPng, mimeType: 'image/png' }
  }

  const maxSide = options.maxSide ?? DEVICE_SCREENSHOT_MAX_SIDE
  const quality = options.quality ?? DEVICE_SCREENSHOT_JPEG_QUALITY
  const timeoutMs = options.timeoutMs ?? SIPS_TIMEOUT_MS
  const runSips = options.runSips ?? defaultRunSips

  const dims = readPngDimensions(rawPng)
  const dir = path.dirname(filePath)
  const stem = path.basename(filePath, path.extname(filePath))
  const outPath = path.join(dir, `${stem}-${randomUUID()}.jpg`)

  const args: string[] = []
  if (dims && Math.max(dims.width, dims.height) > maxSide) {
    args.push('-Z', String(maxSide))
  }
  args.push(
    '-s',
    'format',
    'jpeg',
    '-s',
    'formatOptions',
    String(quality),
    filePath,
    '--out',
    outPath,
  )

  try {
    await runSips(args, { timeoutMs, signal: options.signal })
    const jpeg = await readFile(outPath)
    if (isJpegBytes(jpeg) && jpeg.byteLength > 0 && jpeg.byteLength < rawPng.byteLength) {
      return { bytes: jpeg, mimeType: 'image/jpeg' }
    }
    return { bytes: rawPng, mimeType: 'image/png' }
  } catch {
    return { bytes: rawPng, mimeType: 'image/png' }
  } finally {
    await rm(outPath, { force: true }).catch(() => undefined)
  }
}
