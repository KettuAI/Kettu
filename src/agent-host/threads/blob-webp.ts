// Policy and pluggable transcoding layer for converting large automated PNG screenshots
// (> 100 KB) into quality-90 WebP before persistence, while preserving user uploads and smaller
// or incompressible PNGs untouched. Introduces zero third-party npm dependencies.

import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Only automated PNG screenshots strictly larger than 100 KB are eligible for WebP transcoding. */
export const AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES = 100 * 1024
/** Default WebP quality (q90) for automated tool screenshots. */
export const AUTOMATED_SCREENSHOT_WEBP_QUALITY = 90

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const DEFAULT_CWEBP_TIMEOUT_MS = 5_000
const DEFAULT_CWEBP_MAX_BUFFER = 64 * 1024
const COMMON_CWEBP_PATHS = [
  '/opt/homebrew/bin/cwebp',
  '/usr/local/bin/cwebp',
  '/usr/bin/cwebp',
] as const

export type BlobImageOrigin = 'tool_screenshot' | 'user_upload' | 'unknown'

export interface WebpTranscodeInput {
  data: Uint8Array
  mime: string
  /** Explicit origin tag; only `'tool_screenshot'` is eligible for lossy WebP conversion. */
  origin: BlobImageOrigin
}

export interface WebpTranscodeResult {
  data: Uint8Array
  mime: string
  hash: string
  transcoded: boolean
}

export interface WebpTranscodeOptions {
  /** Minimum PNG byte size (strictly greater than) before transcoding. Defaults to 100 KB. */
  minBytes?: number
  /** WebP quality in [0, 100]. Defaults to 90. */
  quality?: number
}

/** Synchronous pluggable PNG -> WebP encoder (used on worker threads when available). */
export interface SyncWebpEncoder {
  encodePngToWebpSync(png: Uint8Array, quality: number): Uint8Array | null
}

/** Asynchronous pluggable PNG -> WebP encoder (used on event-loop ingestion paths). */
export interface AsyncWebpEncoder {
  encodePngToWebp(png: Uint8Array, quality: number): Promise<Uint8Array | null>
}

export type BlobWebpEncoder = SyncWebpEncoder & AsyncWebpEncoder

export interface CwebpCliEncoderOptions {
  /** Explicit path to the `cwebp` binary; auto-detected when omitted. */
  binaryPath?: string
  timeoutMs?: number
  /** Injectable sync runner for unit tests. */
  runSync?: (binary: string, args: readonly string[], timeoutMs: number) => void
  /** Injectable async runner for unit tests. */
  runAsync?: (binary: string, args: readonly string[], timeoutMs: number) => Promise<void>
}

export function isPngBytes(buf: Uint8Array): boolean {
  if (buf.byteLength < PNG_SIGNATURE.length) return false
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

export function isWebpBytes(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 && // F
    buf[8] === 0x57 && // W
    buf[9] === 0x45 && // E
    buf[10] === 0x42 && // B
    buf[11] === 0x50 // P
  )
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Returns true only when `input` is explicitly marked as an automated/tool screenshot, declared as
 * `image/png` with valid PNG magic bytes, and strictly larger than `minBytes` (default 100 KB).
 * User-uploaded attachments and unlabeled images are always preserved verbatim.
 */
export function shouldTranscodeScreenshotToWebp(
  input: WebpTranscodeInput,
  minBytes = AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES,
): boolean {
  if (input.origin !== 'tool_screenshot') return false
  if (input.mime !== 'image/png') return false
  if (input.data.byteLength <= minBytes) return false
  return isPngBytes(input.data)
}

function acceptOrKeepOriginal(
  input: WebpTranscodeInput,
  candidate: Uint8Array | null,
): WebpTranscodeResult {
  if (
    candidate !== null &&
    candidate.byteLength > 0 &&
    candidate.byteLength < input.data.byteLength &&
    isWebpBytes(candidate)
  ) {
    return {
      data: candidate,
      mime: 'image/webp',
      hash: sha256Hex(candidate),
      transcoded: true,
    }
  }
  return {
    data: input.data,
    mime: input.mime,
    hash: sha256Hex(input.data),
    transcoded: false,
  }
}

/**
 * Synchronously transcodes an eligible automated PNG screenshot to WebP q90 using `encoder`.
 * Falls back to the original PNG on any ineligible input, missing encoder, encoder failure,
 * invalid WebP output, or non-shrinking output.
 */
export function transcodeAutomatedScreenshotSync(
  input: WebpTranscodeInput,
  encoder: SyncWebpEncoder | null | undefined,
  options: WebpTranscodeOptions = {},
): WebpTranscodeResult {
  const minBytes = options.minBytes ?? AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES
  const quality = options.quality ?? AUTOMATED_SCREENSHOT_WEBP_QUALITY
  if (!encoder || !shouldTranscodeScreenshotToWebp(input, minBytes)) {
    return {
      data: input.data,
      mime: input.mime,
      hash: sha256Hex(input.data),
      transcoded: false,
    }
  }
  try {
    const webp = encoder.encodePngToWebpSync(input.data, quality)
    return acceptOrKeepOriginal(input, webp)
  } catch {
    return {
      data: input.data,
      mime: input.mime,
      hash: sha256Hex(input.data),
      transcoded: false,
    }
  }
}

/**
 * Asynchronously transcodes an eligible automated PNG screenshot to WebP q90 using `encoder`.
 * Falls back to the original PNG on any ineligible input, missing encoder, encoder failure,
 * invalid WebP output, or non-shrinking output.
 */
export async function transcodeAutomatedScreenshot(
  input: WebpTranscodeInput,
  encoder: AsyncWebpEncoder | null | undefined,
  options: WebpTranscodeOptions = {},
): Promise<WebpTranscodeResult> {
  const minBytes = options.minBytes ?? AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES
  const quality = options.quality ?? AUTOMATED_SCREENSHOT_WEBP_QUALITY
  if (!encoder || !shouldTranscodeScreenshotToWebp(input, minBytes)) {
    return {
      data: input.data,
      mime: input.mime,
      hash: sha256Hex(input.data),
      transcoded: false,
    }
  }
  try {
    const webp = await encoder.encodePngToWebp(input.data, quality)
    return acceptOrKeepOriginal(input, webp)
  } catch {
    return {
      data: input.data,
      mime: input.mime,
      hash: sha256Hex(input.data),
      transcoded: false,
    }
  }
}

/** Locates a system `cwebp` executable if installed, or returns null when absent. */
export function findCwebpBinary(
  envPath = process.env.PATH ?? '',
  platform: NodeJS.Platform = process.platform,
): string | null {
  const binaryName = platform === 'win32' ? 'cwebp.exe' : 'cwebp'
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, binaryName)
    if (existsSync(candidate)) return candidate
  }
  if (platform !== 'win32') {
    for (const candidate of COMMON_CWEBP_PATHS) {
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function cwebpChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH']) {
    const val = process.env[key]
    if (val !== undefined) env[key] = val
  }
  return env
}

function defaultRunCwebpSync(binary: string, args: readonly string[], timeoutMs: number): void {
  execFileSync(binary, args, {
    timeout: timeoutMs,
    maxBuffer: DEFAULT_CWEBP_MAX_BUFFER,
    stdio: 'ignore',
    env: cwebpChildEnv(),
  })
}

function defaultRunCwebpAsync(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { timeout: timeoutMs, maxBuffer: DEFAULT_CWEBP_MAX_BUFFER, env: cwebpChildEnv() },
      (error) => {
        if (error) reject(error)
        else resolve()
      },
    )
  })
}

/**
 * Optional zero-dependency `cwebp` CLI encoder adapter. Returns null when `cwebp` is not found
 * (unless an explicit `binaryPath` or test runner is supplied).
 */
export function createCwebpCliEncoder(
  options: CwebpCliEncoderOptions = {},
): BlobWebpEncoder | null {
  const binary = options.binaryPath ?? findCwebpBinary()
  if (!binary) return null
  const timeoutMs = options.timeoutMs ?? DEFAULT_CWEBP_TIMEOUT_MS
  const runSync = options.runSync ?? defaultRunCwebpSync
  const runAsync = options.runAsync ?? defaultRunCwebpAsync

  const argsFor = (inPath: string, outPath: string, quality: number): string[] => [
    '-quiet',
    '-q',
    String(Math.max(0, Math.min(100, Math.round(quality)))),
    inPath,
    '-o',
    outPath,
  ]

  return {
    encodePngToWebpSync(png: Uint8Array, quality: number): Uint8Array | null {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-webp-'))
      const inPath = path.join(dir, 'in.png')
      const outPath = path.join(dir, 'out.webp')
      try {
        writeFileSync(inPath, png)
        runSync(binary, argsFor(inPath, outPath, quality), timeoutMs)
        const out = readFileSync(outPath)
        return isWebpBytes(out) ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength) : null
      } catch {
        return null
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },

    async encodePngToWebp(png: Uint8Array, quality: number): Promise<Uint8Array | null> {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-webp-'))
      const inPath = path.join(dir, 'in.png')
      const outPath = path.join(dir, 'out.webp')
      try {
        await writeFile(inPath, png)
        await runAsync(binary, argsFor(inPath, outPath, quality), timeoutMs)
        const out = await readFile(outPath)
        return isWebpBytes(out) ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength) : null
      } catch {
        return null
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}
