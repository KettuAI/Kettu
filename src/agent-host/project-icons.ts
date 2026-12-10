// Host-side project icon image validation, sanitization, disk caching, and repo logo detection.
// Cached icons live under `state/project-icons/<sha256_16>.<ext>` (<= 64px, <= 32 KB raster or
// <= 16 KB strictly sanitized SVG) so `projects.json` never stores raw or large image payloads.

import { createHash, randomBytes } from 'node:crypto'
import {
  lstat,
  mkdir,
  open,
  realpath as fsRealpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import {
  isValidProjectIconImageFile,
  parseProjectIconImageDataUrl,
  PROJECT_ICON_IMAGE_MAX_BYTES,
  PROJECT_ICON_IMAGE_MAX_PX,
  PROJECT_ICON_SVG_MAX_BYTES,
  sanitizeSvgMarkup,
  type DetectedProjectIcon,
  type ProjectIconImageMimeType,
  type ProjectIconSourceMimeType,
} from '@shared/project-icon'
import { isInside } from './paths'
import { iconSize, iconType } from './plugins/icon'

/** Maximum number of auto-detected logo/favicon candidates returned per project scan. */
export const MAX_DETECTED_PROJECT_ICONS = 8

/** Maximum pixel dimension accepted on raw source PNG/WebP candidates during repo scanning. */
export const MAX_SOURCE_IMAGE_DIMENSION = 4096

/** Maximum raw byte size of a single auto-detected repo icon candidate (1 MiB). */
export const MAX_DETECTED_ICON_FILE_BYTES = 1024 * 1024

/** Maximum cumulative bytes read across all candidates in a single repo scan (4 MiB). */
export const MAX_DETECTED_ICON_TOTAL_BYTES = 4 * 1024 * 1024

/** Maximum sanitized SVG byte size returned for a detected preview (prior to client rasterization). */
export const MAX_DETECTED_SVG_PREVIEW_BYTES = 128 * 1024

/**
 * Common logo, app icon, touch icon, and favicon relative paths scanned in priority order inside
 * a project's primary folder.
 */
export const PROJECT_ICON_CANDIDATE_PATHS: readonly string[] = [
  // Explicit brand logos (highest clarity)
  'public/logo.svg',
  'public/logo.png',
  'public/logo.webp',
  'logo.svg',
  'logo.png',
  'logo.webp',
  'assets/logo.svg',
  'assets/logo.png',
  'assets/logo.webp',
  'src/assets/logo.svg',
  'src/assets/logo.png',
  'src/assets/logo.webp',
  'static/logo.svg',
  'static/logo.png',
  'static/logo.webp',
  'images/logo.svg',
  'images/logo.png',
  'docs/public/logo.svg',
  'docs/public/logo.png',
  // App icons (Next.js App Router, Vite, Electron, Expo, etc.)
  'app/icon.svg',
  'app/icon.png',
  'app/icon.webp',
  'app/icon.ico',
  'src/app/icon.svg',
  'src/app/icon.png',
  'src/app/icon.webp',
  'src/app/icon.ico',
  'public/icon.svg',
  'public/icon.png',
  'public/icon.webp',
  'icon.svg',
  'icon.png',
  'icon.webp',
  'assets/icon.svg',
  'assets/icon.png',
  'assets/icon.webp',
  'build/icon.png',
  'resources/icon.png',
  'resources/icon.svg',
  // Apple touch icons
  'public/apple-touch-icon.png',
  'app/apple-icon.png',
  'src/app/apple-icon.png',
  'static/apple-touch-icon.png',
  'apple-touch-icon.png',
  // Favicons
  'public/favicon.svg',
  'public/favicon.png',
  'public/favicon.webp',
  'public/favicon.ico',
  'app/favicon.ico',
  'src/app/favicon.ico',
  'static/favicon.svg',
  'static/favicon.png',
  'static/favicon.ico',
  'favicon.svg',
  'favicon.png',
  'favicon.ico',
  'src/favicon.svg',
  'src/favicon.png',
  'src/favicon.ico',
  // Common monorepo / web subdir layouts
  'web/public/logo.svg',
  'web/public/logo.png',
  'web/public/favicon.ico',
  'client/public/favicon.ico',
  'apps/web/public/logo.svg',
  'apps/web/public/logo.png',
  'apps/web/public/favicon.ico',
  'apps/web/app/icon.svg',
  'apps/web/app/icon.png',
  'apps/web/app/favicon.ico',
]

const EXT_BY_MIME: Record<ProjectIconImageMimeType, string> = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
}

const MIME_BY_EXT: Record<string, ProjectIconImageMimeType> = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true })

const u16le = (data: Uint8Array, at: number): number => data[at]! | (data[at + 1]! << 8)
const u32le = (data: Uint8Array, at: number): number =>
  (data[at]! | (data[at + 1]! << 8) | (data[at + 2]! << 16) | (data[at + 3]! << 24)) >>> 0

/**
 * Validates an ICO container header and directory entries by magic bytes and bounds, returning
 * the largest embedded icon's dimensions or null when malformed.
 */
export function parseIcoInfo(data: Uint8Array): { width: number; height: number } | null {
  if (data.length < 22) return null
  // ICONDIR: reserved (0x0000), type (0x0001 = ICO; 0x0002 = CUR is rejected), count.
  if (data[0] !== 0x00 || data[1] !== 0x00 || data[2] !== 0x01 || data[3] !== 0x00) return null
  const count = u16le(data, 4)
  if (count < 1 || count > 64) return null
  const dirEnd = 6 + count * 16
  if (dirEnd > data.length) return null

  let bestW = 0
  let bestH = 0
  for (let i = 0; i < count; i++) {
    const offset = 6 + i * 16
    const width = data[offset]! === 0 ? 256 : data[offset]!
    const height = data[offset + 1]! === 0 ? 256 : data[offset + 1]!
    const bytesInRes = u32le(data, offset + 8)
    const imageOffset = u32le(data, offset + 12)
    if (bytesInRes === 0 || imageOffset < dirEnd || imageOffset + bytesInRes > data.length) {
      return null
    }
    if (width * height > bestW * bestH) {
      bestW = width
      bestH = height
    }
  }
  return bestW > 0 && bestH > 0 ? { width: bestW, height: bestH } : null
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export interface SniffedProjectIconSource {
  mimeType: ProjectIconSourceMimeType
  dataUrl: string
  contentHash: string
  width?: number
  height?: number
}

/**
 * Inspects raw source bytes from a repository icon candidate by magic bytes (PNG, WebP, ICO, or
 * strictly sanitized SVG). Never trusts file extensions and never returns raw unsanitized SVG.
 */
export function sniffProjectIconSource(
  bytes: Uint8Array,
  options?: { maxSvgBytes?: number },
): SniffedProjectIconSource | null {
  if (bytes.byteLength === 0) return null

  const raster = iconType(bytes)
  if (raster === 'image/png' || raster === 'image/webp') {
    const size = iconSize(bytes, raster)
    if (!size) return null
    if (size.width > MAX_SOURCE_IMAGE_DIMENSION || size.height > MAX_SOURCE_IMAGE_DIMENSION) {
      return null
    }
    return {
      mimeType: raster,
      dataUrl: `data:${raster};base64,${Buffer.from(bytes).toString('base64')}`,
      contentHash: sha256Hex(bytes),
      width: size.width,
      height: size.height,
    }
  }

  const ico = parseIcoInfo(bytes)
  if (ico) {
    return {
      mimeType: 'image/x-icon',
      dataUrl: `data:image/x-icon;base64,${Buffer.from(bytes).toString('base64')}`,
      contentHash: sha256Hex(bytes),
      width: ico.width,
      height: ico.height,
    }
  }

  // Only attempt SVG decoding if the bytes contain no NUL bytes and decode cleanly as UTF-8.
  if (bytes.includes(0)) return null
  let text: string
  try {
    text = utf8Strict.decode(bytes)
  } catch {
    return null
  }
  const sanitized = sanitizeSvgMarkup(text, {
    maxBytes: options?.maxSvgBytes ?? MAX_DETECTED_SVG_PREVIEW_BYTES,
    maxPx: PROJECT_ICON_IMAGE_MAX_PX,
  })
  if (!sanitized) return null
  const outBytes = Buffer.from(sanitized, 'utf8')
  return {
    mimeType: 'image/svg+xml',
    dataUrl: `data:image/svg+xml;base64,${outBytes.toString('base64')}`,
    contentHash: sha256Hex(outBytes),
  }
}

export type PreparedProjectIconImage =
  | {
      ok: true
      fileName: string
      mimeType: ProjectIconImageMimeType
      bytes: Buffer
      dataUrl: string
    }
  | { ok: false; reason: string }

/**
 * Validates and sanitizes a cached project icon `data:` URL before persisting it under
 * `state/project-icons/`. Enforces magic-byte matching, <= 64px pixel dimensions, byte limits,
 * and strict allowlist SVG sanitization.
 */
export function prepareProjectIconImage(dataUrl: string): PreparedProjectIconImage {
  const parsed = parseProjectIconImageDataUrl(dataUrl)
  if (!parsed) {
    return { ok: false, reason: 'icon.dataUrl must be a valid PNG, WebP, or SVG data URL' }
  }
  const decoded = Buffer.from(parsed.base64, 'base64')
  if (decoded.byteLength === 0) {
    return { ok: false, reason: 'icon image is empty' }
  }

  if (parsed.mimeType === 'image/png' || parsed.mimeType === 'image/webp') {
    if (decoded.byteLength > PROJECT_ICON_IMAGE_MAX_BYTES) {
      return {
        ok: false,
        reason: `icon image exceeds ${PROJECT_ICON_IMAGE_MAX_BYTES} byte limit`,
      }
    }
    const actual = iconType(decoded)
    if (actual !== parsed.mimeType) {
      return { ok: false, reason: 'icon image bytes do not match declared MIME type' }
    }
    const size = iconSize(decoded, actual)
    if (!size) {
      return { ok: false, reason: 'icon image header has no readable dimensions' }
    }
    if (size.width > PROJECT_ICON_IMAGE_MAX_PX || size.height > PROJECT_ICON_IMAGE_MAX_PX) {
      return {
        ok: false,
        reason: `icon image dimensions (${size.width}x${size.height}) exceed ${PROJECT_ICON_IMAGE_MAX_PX}px limit`,
      }
    }
    const fileName = `${sha256Hex(decoded).slice(0, 16)}.${EXT_BY_MIME[actual]}`
    return {
      ok: true,
      fileName,
      mimeType: actual,
      bytes: decoded,
      dataUrl: `data:${actual};base64,${decoded.toString('base64')}`,
    }
  }

  // Strictly sanitize SVG markup on the host even if the caller already sanitized it.
  if (decoded.byteLength > PROJECT_ICON_SVG_MAX_BYTES * 2 || decoded.includes(0)) {
    return { ok: false, reason: 'SVG icon exceeds size limit or contains binary data' }
  }
  let text: string
  try {
    text = utf8Strict.decode(decoded)
  } catch {
    return { ok: false, reason: 'SVG icon is not valid UTF-8' }
  }
  const sanitized = sanitizeSvgMarkup(text, {
    maxBytes: PROJECT_ICON_SVG_MAX_BYTES,
    maxPx: PROJECT_ICON_IMAGE_MAX_PX,
  })
  if (!sanitized) {
    return { ok: false, reason: 'SVG icon is malformed, unsafe, or exceeds size limit' }
  }
  const outBytes = Buffer.from(sanitized, 'utf8')
  const fileName = `${sha256Hex(outBytes).slice(0, 16)}.svg`
  return {
    ok: true,
    fileName,
    mimeType: 'image/svg+xml',
    bytes: outBytes,
    dataUrl: `data:image/svg+xml;base64,${outBytes.toString('base64')}`,
  }
}

async function readBoundedFile(filePath: string, maxBytes: number): Promise<Buffer | null> {
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return null
    const buf = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buf, offset, info.size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return offset === 0 ? null : offset === info.size ? buf : buf.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

export interface ProjectIconCacheOptions {
  platform: Platform
  realpath?: (value: string) => Promise<string>
}

/**
 * Content-addressed disk cache for lightweight project icons (`state/project-icons/`).
 * Every read and write re-verifies filename safety, symlink containment, magic bytes, and <= 64px
 * dimensions so corrupt or tampered cache files degrade cleanly to the default folder icon.
 */
export class ProjectIconCache {
  private readonly platform: Platform
  private readonly realpath: (value: string) => Promise<string>

  constructor(
    public readonly dir: string,
    options: ProjectIconCacheOptions,
  ) {
    this.platform = options.platform
    this.realpath = options.realpath ?? ((value) => fsRealpath(value))
  }

  async save(
    dataUrl: string,
  ): Promise<{ ok: true; fileName: string; dataUrl: string } | { ok: false; reason: string }> {
    const prepared = prepareProjectIconImage(dataUrl)
    if (!prepared.ok) return prepared

    await mkdir(this.dir, { recursive: true })
    const target = path.join(this.dir, prepared.fileName)
    const temp = path.join(this.dir, `${prepared.fileName}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await writeFile(temp, prepared.bytes)
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
    return { ok: true, fileName: prepared.fileName, dataUrl: prepared.dataUrl }
  }

  async readDataUrl(fileName: string): Promise<string | null> {
    if (!isValidProjectIconImageFile(fileName)) return null
    const ext = path.extname(fileName).toLowerCase()
    const mime = MIME_BY_EXT[ext]
    if (!mime) return null

    const target = path.join(this.dir, fileName)
    try {
      const linkInfo = await lstat(target)
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) return null
      const [realDir, realTarget] = await Promise.all([
        this.realpath(this.dir),
        this.realpath(target),
      ])
      if (!isInside(realTarget, realDir, this.platform)) return null
      const maxBytes =
        mime === 'image/svg+xml' ? PROJECT_ICON_SVG_MAX_BYTES : PROJECT_ICON_IMAGE_MAX_BYTES
      const bytes = await readBoundedFile(realTarget, maxBytes)
      if (!bytes) return null
      const candidateDataUrl = `data:${mime};base64,${bytes.toString('base64')}`
      const prepared = prepareProjectIconImage(candidateDataUrl)
      return prepared.ok ? prepared.dataUrl : null
    } catch {
      return null
    }
  }

  async deleteIfUnused(fileName: string, referencedFiles: ReadonlySet<string>): Promise<void> {
    if (!isValidProjectIconImageFile(fileName) || referencedFiles.has(fileName)) return
    const target = path.join(this.dir, fileName)
    await rm(target, { force: true }).catch(() => {})
  }
}

export interface DetectProjectIconsOptions {
  realpath?: (value: string) => Promise<string>
  maxCandidates?: number
  maxFileBytes?: number
  maxTotalBytes?: number
}

/**
 * Scans common logo and favicon paths inside `projectRoot` safely:
 * - Rejects symlinks or paths resolving outside `projectRoot`.
 * - Enforces per-file and total byte budgets.
 * - Sniffs real formats by magic bytes (PNG, WebP, ICO, SVG) and strictly sanitizes SVG previews.
 * - Deduplicates identical icon contents across candidate paths.
 */
export async function detectProjectIcons(
  projectRoot: string,
  platform: Platform,
  options?: DetectProjectIconsOptions,
): Promise<DetectedProjectIcon[]> {
  const realpath = options?.realpath ?? ((value: string) => fsRealpath(value))
  const maxCandidates = options?.maxCandidates ?? MAX_DETECTED_PROJECT_ICONS
  const maxFileBytes = options?.maxFileBytes ?? MAX_DETECTED_ICON_FILE_BYTES
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_DETECTED_ICON_TOTAL_BYTES

  let realRoot: string
  try {
    realRoot = await realpath(projectRoot)
    const rootInfo = await stat(realRoot)
    if (!rootInfo.isDirectory()) return []
  } catch {
    return []
  }

  const results: DetectedProjectIcon[] = []
  const seenHashes = new Set<string>()
  let totalBytes = 0

  for (const relativePath of PROJECT_ICON_CANDIDATE_PATHS) {
    if (results.length >= maxCandidates || totalBytes >= maxTotalBytes) break
    const candidatePath = path.join(projectRoot, ...relativePath.split('/'))
    try {
      const info = await stat(candidatePath)
      if (!info.isFile() || info.size === 0 || info.size > maxFileBytes) continue
      if (totalBytes + info.size > maxTotalBytes) continue
      const realCandidate = await realpath(candidatePath)
      if (!isInside(realCandidate, realRoot, platform)) continue

      const bytes = await readBoundedFile(realCandidate, maxFileBytes)
      if (!bytes) continue
      const sniffed = sniffProjectIconSource(bytes)
      if (!sniffed) continue
      if (seenHashes.has(sniffed.contentHash)) continue

      seenHashes.add(sniffed.contentHash)
      totalBytes += bytes.byteLength
      results.push({
        relativePath,
        mimeType: sniffed.mimeType,
        dataUrl: sniffed.dataUrl,
        ...(sniffed.width !== undefined ? { width: sniffed.width } : {}),
        ...(sniffed.height !== undefined ? { height: sniffed.height } : {}),
      })
    } catch {
      // Missing, unreadable, or broken symlink candidate; continue scanning.
    }
  }

  return results
}
