// Fetches, validates, and caches per-version release highlight screenshots in the main process.
// The renderer only specifies (version, lang, theme) and receives a `data:` URL; it never supplies
// a URL and the renderer CSP stays unchanged.

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  isReleaseHighlightLang,
  isReleaseHighlightTheme,
  normalizeReleaseVersion,
  type ReleaseHighlightLang,
  type ReleaseHighlightRequestOptions,
  type ReleaseHighlightTheme,
} from '@shared/updates'
import { createLogger, describeError, type Logger } from './log'
import { readBody } from './read-body'
import { releaseFileUrl, type UpdateSource } from './update-sources'

export const RELEASE_HIGHLIGHT_CACHE_DIR = 'release-notes-highlights'
/** Upper bound for a single 2x cropped feature screenshot (2 MiB). */
export const RELEASE_HIGHLIGHT_MAX_BYTES = 2 * 1024 * 1024
export const RELEASE_HIGHLIGHT_CACHE_LIMIT = 40
export const RELEASE_HIGHLIGHT_TIMEOUT_MS = 10_000
export const RELEASE_HIGHLIGHT_MISS_TTL_MS = 10 * 60 * 1000
export const RELEASE_HIGHLIGHT_FAILURE_TTL_MS = 30_000
export const RELEASE_HIGHLIGHT_MAX_REDIRECTS = 5

const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/webp'])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

export type HighlightImageMime = 'image/png' | 'image/webp'
export type HighlightFetch = (url: string, init: RequestInit) => Promise<Response>

export interface ReleaseNotesHighlightLoaderOptions {
  cacheDir: string
  resolveSources: () => { sources: readonly UpdateSource[]; timeoutMs: number }
  fetch?: HighlightFetch
  userAgent?: string
  maxBytes?: number
  cacheLimit?: number
  now?: () => number
  log?: Logger
}

const defaultLog = createLogger('release-notes-highlight')

/** Identifies PNG or WebP from leading magic bytes; returns null for any other format. */
export function detectHighlightImageMime(bytes: Uint8Array): HighlightImageMime | null {
  if (bytes.length >= 8 && PNG_SIGNATURE.every((byte, idx) => bytes[idx] === byte)) {
    return 'image/png'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

/** Canonical release asset candidates for a (lang, theme) variant. */
export function highlightAssetNames(
  lang: ReleaseHighlightLang,
  theme: ReleaseHighlightTheme,
): readonly [string, string] {
  const base = `highlight-${lang}-${theme}`
  return [`${base}.png`, `${base}.webp`]
}

function extForMime(mime: HighlightImageMime): 'png' | 'webp' {
  return mime === 'image/webp' ? 'webp' : 'png'
}

function parseContentType(header: string | null): string {
  return header?.split(';')[0]?.trim().toLowerCase() ?? ''
}

function isAllowedHeaderMime(headerMime: string): boolean {
  // GitHub Release asset downloads frequently redirect to object storage returning
  // application/octet-stream; magic-byte verification still restricts accepted bytes to PNG/WebP.
  return (
    ALLOWED_IMAGE_MIME.has(headerMime) ||
    headerMime === 'application/octet-stream' ||
    headerMime === ''
  )
}

function resolveSafeRedirect(currentUrl: string, location: string): string | null {
  const source = URL.parse(currentUrl)
  const target = URL.parse(location.trim(), currentUrl)
  if (!source || !target) return null
  if (target.username || target.password) return null
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null
  // Never downgrade an HTTPS request to plain HTTP.
  if (source.protocol === 'https:' && target.protocol !== 'https:') return null
  return target.href
}

type AssetFetchOutcome =
  | { kind: 'ok'; mime: HighlightImageMime; bytes: Buffer }
  | { kind: 'not_found' }
  | { kind: 'source_error' }
  | { kind: 'invalid' }

export class ReleaseNotesHighlightLoader {
  private readonly cacheDir: string
  private readonly resolveSources: () => { sources: readonly UpdateSource[]; timeoutMs: number }
  private readonly fetchImpl: HighlightFetch
  private readonly userAgent: string
  private readonly maxBytes: number
  private readonly cacheLimit: number
  private readonly now: () => number
  private readonly log: Logger
  private readonly memoryCache = new Map<string, string>()
  private readonly negativeCache = new Map<string, number>()
  private readonly pending = new Map<string, Promise<string | null>>()

  constructor(options: ReleaseNotesHighlightLoaderOptions) {
    this.cacheDir = options.cacheDir
    this.resolveSources = options.resolveSources
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init))
    this.userAgent = options.userAgent ?? 'Kettu'
    this.maxBytes = Math.max(1, options.maxBytes ?? RELEASE_HIGHLIGHT_MAX_BYTES)
    this.cacheLimit = Math.max(1, options.cacheLimit ?? RELEASE_HIGHLIGHT_CACHE_LIMIT)
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? defaultLog
  }

  /**
   * Loads the highlight screenshot for `(version, lang, theme)` and returns a `data:` URL,
   * or null when missing, invalid, oversized, or unreachable.
   */
  async load(rawVersion: unknown, options: ReleaseHighlightRequestOptions): Promise<string | null> {
    const version = normalizeReleaseVersion(rawVersion)
    if (!version) return null
    if (!isReleaseHighlightLang(options.lang) || !isReleaseHighlightTheme(options.theme)) {
      return null
    }

    const { lang, theme, revalidate = false } = options
    const key = `${version}:${lang}:${theme}`

    if (!revalidate) {
      const mem = this.memoryCache.get(key)
      if (mem) {
        this.putMemory(key, mem)
        return mem
      }
      const blockedUntil = this.negativeCache.get(key)
      if (blockedUntil !== undefined) {
        if (this.now() < blockedUntil) return null
        this.negativeCache.delete(key)
      }
    } else {
      this.negativeCache.delete(key)
    }

    const existing = this.pending.get(key)
    if (existing) return existing

    const task = this.resolve(version, lang, theme, key, revalidate).finally(() => {
      if (this.pending.get(key) === task) this.pending.delete(key)
    })
    this.pending.set(key, task)
    return task
  }

  private async resolve(
    version: string,
    lang: ReleaseHighlightLang,
    theme: ReleaseHighlightTheme,
    key: string,
    revalidate: boolean,
  ): Promise<string | null> {
    if (!revalidate) {
      const fromDisk = await this.readDiskCache(version, lang, theme)
      if (fromDisk) {
        this.putMemory(key, fromDisk)
        return fromDisk
      }
    }

    const { sources, timeoutMs } = this.resolveSources()
    const effectiveTimeout = Math.min(timeoutMs, RELEASE_HIGHLIGHT_TIMEOUT_MS)
    const names = highlightAssetNames(lang, theme)
    let sawError = false

    for (const source of sources) {
      for (const name of names) {
        const url = releaseFileUrl(source, version, name)
        const outcome = await this.fetchAsset(url, effectiveTimeout, revalidate)
        if (outcome.kind === 'ok') {
          const dataUrl = `data:${outcome.mime};base64,${outcome.bytes.toString('base64')}`
          this.negativeCache.delete(key)
          this.putMemory(key, dataUrl)
          await this.writeDiskCache(version, lang, theme, outcome.mime, outcome.bytes)
          return dataUrl
        }
        if (outcome.kind === 'not_found') {
          continue
        }
        sawError = true
        // Skip probing a second extension on a source that failed or served invalid content.
        break
      }
    }

    this.rememberNegative(
      key,
      sawError ? RELEASE_HIGHLIGHT_FAILURE_TTL_MS : RELEASE_HIGHLIGHT_MISS_TTL_MS,
    )
    return null
  }

  private async fetchAsset(
    url: string,
    timeoutMs: number,
    noCache: boolean,
  ): Promise<AssetFetchOutcome> {
    let response: Response | null
    try {
      response = await this.fetchWithRedirects(url, timeoutMs, noCache)
    } catch (error) {
      this.log.debug(`Could not fetch release highlight ${url}: ${describeError(error)}`)
      return { kind: 'source_error' }
    }

    if (!response) return { kind: 'source_error' }

    if (response.status === 404) {
      void response.body?.cancel()
      return { kind: 'not_found' }
    }

    if (!response.ok) {
      void response.body?.cancel()
      return { kind: 'source_error' }
    }

    const headerMime = parseContentType(response.headers.get('content-type'))
    if (!isAllowedHeaderMime(headerMime)) {
      void response.body?.cancel()
      this.log.warn(`Rejected release highlight ${url} with content-type "${headerMime}"`)
      return { kind: 'invalid' }
    }

    const rawLength = response.headers.get('content-length')
    if (rawLength !== null) {
      const declaredLength = Number(rawLength.trim())
      if (Number.isFinite(declaredLength) && declaredLength > this.maxBytes) {
        void response.body?.cancel()
        this.log.warn(
          `Rejected release highlight ${url} exceeding ${this.maxBytes} bytes (content-length ${declaredLength})`,
        )
        return { kind: 'invalid' }
      }
    }

    let bytes: Buffer | null
    try {
      bytes = await readBody(response, this.maxBytes)
    } catch (error) {
      this.log.debug(`Could not read release highlight ${url}: ${describeError(error)}`)
      return { kind: 'source_error' }
    }

    if (!bytes || bytes.length === 0) {
      this.log.warn(
        bytes
          ? `Rejected empty release highlight ${url}`
          : `Rejected release highlight ${url} exceeding ${this.maxBytes} bytes`,
      )
      return { kind: 'invalid' }
    }

    const detected = detectHighlightImageMime(bytes)
    if (!detected) {
      this.log.warn(`Rejected release highlight ${url} with unrecognized image signature`)
      return { kind: 'invalid' }
    }
    if (ALLOWED_IMAGE_MIME.has(headerMime) && headerMime !== detected) {
      this.log.warn(
        `Rejected release highlight ${url}: content-type "${headerMime}" did not match "${detected}"`,
      )
      return { kind: 'invalid' }
    }

    return { kind: 'ok', mime: detected, bytes }
  }

  private async fetchWithRedirects(
    initialUrl: string,
    timeoutMs: number,
    noCache: boolean,
  ): Promise<Response | null> {
    let currentUrl = initialUrl
    const visited = new Set<string>([currentUrl])
    const signal = AbortSignal.timeout(timeoutMs)

    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = {
        Accept: 'image/png, image/webp',
        'User-Agent': this.userAgent,
      }
      if (noCache) {
        headers['Cache-Control'] = 'no-cache'
        headers['Pragma'] = 'no-cache'
      }
      const response = await this.fetchImpl(currentUrl, {
        headers,
        redirect: 'manual',
        signal,
      })
      if (!REDIRECT_STATUSES.has(response.status)) return response

      const location = response.headers.get('location')
      void response.body?.cancel()

      if (hop >= RELEASE_HIGHLIGHT_MAX_REDIRECTS || !location) return null
      const nextUrl = resolveSafeRedirect(currentUrl, location)
      if (!nextUrl || visited.has(nextUrl)) return null
      visited.add(nextUrl)
      currentUrl = nextUrl
    }
  }

  private diskStem(
    version: string,
    lang: ReleaseHighlightLang,
    theme: ReleaseHighlightTheme,
  ): string {
    return `${version}__${lang}__${theme}`
  }

  private async readDiskCache(
    version: string,
    lang: ReleaseHighlightLang,
    theme: ReleaseHighlightTheme,
  ): Promise<string | null> {
    const stem = this.diskStem(version, lang, theme)
    for (const ext of ['png', 'webp'] as const) {
      const filePath = join(this.cacheDir, `${stem}.${ext}`)
      try {
        const info = await stat(filePath)
        if (!info.isFile() || info.size === 0 || info.size > this.maxBytes) continue
        const bytes = await readFile(filePath)
        if (bytes.length === 0 || bytes.length > this.maxBytes) continue
        const mime = detectHighlightImageMime(bytes)
        if (!mime || extForMime(mime) !== ext) continue
        return `data:${mime};base64,${bytes.toString('base64')}`
      } catch {
        // Missing or unreadable cache file falls through to network fetch.
      }
    }
    return null
  }

  private async writeDiskCache(
    version: string,
    lang: ReleaseHighlightLang,
    theme: ReleaseHighlightTheme,
    mime: HighlightImageMime,
    bytes: Buffer,
  ): Promise<void> {
    try {
      await mkdir(this.cacheDir, { recursive: true })
      const stem = this.diskStem(version, lang, theme)
      const ext = extForMime(mime)
      const target = join(this.cacheDir, `${stem}.${ext}`)
      const other = join(this.cacheDir, `${stem}.${ext === 'png' ? 'webp' : 'png'}`)
      const tmp = `${target}.${randomUUID()}.tmp`
      await writeFile(tmp, bytes)
      await rename(tmp, target)
      await unlink(other).catch(() => undefined)
      await this.pruneDiskCache()
    } catch (error) {
      this.log.warn(`Could not write release highlight cache: ${describeError(error)}`)
    }
  }

  private async pruneDiskCache(): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(this.cacheDir)
    } catch {
      return
    }
    const imageFiles = entries.filter((name) => name.endsWith('.png') || name.endsWith('.webp'))
    if (imageFiles.length <= this.cacheLimit) return

    const dated = await Promise.all(
      imageFiles.map(async (name) => {
        const full = join(this.cacheDir, name)
        try {
          const info = await stat(full)
          return { full, mtimeMs: info.mtimeMs }
        } catch {
          return null
        }
      }),
    )
    const valid = dated
      .filter((entry): entry is { full: string; mtimeMs: number } => entry !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
    const excess = valid.length - this.cacheLimit
    for (let i = 0; i < excess; i++) {
      await unlink(valid[i]!.full).catch(() => undefined)
    }
  }

  private putMemory(key: string, value: string): void {
    this.memoryCache.delete(key)
    this.memoryCache.set(key, value)
    while (this.memoryCache.size > this.cacheLimit) {
      const oldest = this.memoryCache.keys().next().value
      if (oldest === undefined) break
      this.memoryCache.delete(oldest)
    }
  }

  private rememberNegative(key: string, ttlMs: number): void {
    this.negativeCache.delete(key)
    this.negativeCache.set(key, this.now() + ttlMs)
    while (this.negativeCache.size > this.cacheLimit * 2) {
      const oldest = this.negativeCache.keys().next().value
      if (oldest === undefined) break
      this.negativeCache.delete(oldest)
    }
  }
}
