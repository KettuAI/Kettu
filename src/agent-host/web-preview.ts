// Automatic Open Graph and HTML `<meta>` preview for ordinary public web links in replies.
// Runs on the agent host so both the desktop app and the web client share one implementation.
// Strict SSRF boundaries: only public ICANN domains over http/https on default ports, filtered
// through `publicLookup`, bounded HTML read, bounded zlib inflation, magic-byte image checks,
// and silent fallback to `{ ok: false }` on any error or unusable page.

import { constants as zlibConstants, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib'
import { parse as parseDomain } from 'tldts'
import {
  PLUGIN_REF_LIMITS as LIMITS,
  type PluginLinkCard,
  type WebLinkPreviewResult,
} from '@shared/plugin-refs'
import { CardImageProxy } from './plugin-runtime/card-images'
import { isPublicHost, type BinaryHttpTransport } from './plugin-runtime/network'

export const WEB_PREVIEW_MAX_HTML_BYTES = 256 * 1024
export const WEB_PREVIEW_MAX_DECOMPRESSED_BYTES = 512 * 1024
export const WEB_PREVIEW_TIMEOUT_MS = 5_000
export const WEB_PREVIEW_MAX_REDIRECTS = 3
export const WEB_PREVIEW_CACHE_MAX = 200
export const WEB_PREVIEW_OK_TTL_MS = 30 * 60_000
export const WEB_PREVIEW_FAIL_TTL_MS = 5 * 60_000
export const WEB_PREVIEW_MAX_CONCURRENT = 4

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const HTML_CONTENT_TYPE = /^(?:text\/html|application\/xhtml\+xml)\b/i
const META_TAG_RE = /<meta\b[^>]*>/gi
const LINK_TAG_RE = /<link\b[^>]*>/gi
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i
const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
const CHARSET_HEADER_RE = /charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i
const CHARSET_META_RE = /<meta\b[^>]*charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i

// Titles from bot-challenge interstitials or generic error pages that should fall back to plain links.
const UNUSABLE_TITLE_RE =
  /^(?:just a moment\.{0,3}|attention required!?|access denied|403 forbidden|404 not found|502 bad gateway|503 service unavailable|504 gateway time-?out|error \d{3}|robot check|verify you are human|please wait\.{0,3})$/i

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  middot: '·',
  bull: '•',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
}

export interface WebPageMeta {
  title: string
  description?: string
  siteName?: string
  image?: string
  favicon?: string
  type?: string
  twitterCard?: string
}

/**
 * Whether `raw` is a public web address safe for automatic preview fetching: http(s), no userinfo,
 * standard port, public host name under an ICANN public suffix (never IP literals or local names).
 */
export function isPreviewableWebUrl(raw: string): URL | null {
  if (raw.length === 0 || raw.length > LIMITS.cardImageUrl) return null
  const url = URL.parse(raw)
  if (url === null) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username !== '' || url.password !== '') return null
  if (
    url.port !== '' &&
    !(url.protocol === 'https:' && url.port === '443') &&
    !(url.protocol === 'http:' && url.port === '80')
  ) {
    return null
  }
  const host = url.hostname.replace(/\.$/, '').toLowerCase()
  if (!isPublicHost(host)) return null
  const parsed = parseDomain(host)
  if (parsed.isIp !== false || parsed.domain === null || parsed.isIcann !== true) return null
  return url
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    return NAMED_ENTITIES[lower] ?? full
  })
}

function cleanText(raw: string | undefined, max: number): string | undefined {
  if (!raw) return undefined
  const collapsed = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  return collapsed.slice(0, max)
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  ATTR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ATTR_RE.exec(tag)) !== null) {
    const key = match[1]!.toLowerCase()
    const val = match[2] ?? match[3] ?? match[4] ?? ''
    if (!(key in attrs)) attrs[key] = val
  }
  return attrs
}

function resolveHttpUrl(raw: string | undefined, base: string): string | undefined {
  if (!raw) return undefined
  const decoded = decodeHtmlEntities(raw).trim()
  if (!decoded) return undefined
  const parsed = URL.parse(decoded, base)
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return undefined
  return parsed.href
}

/** Extracts Open Graph, Twitter Card and standard HTML metadata from an HTML document's head. */
export function parseWebMeta(html: string, pageUrl: string): WebPageMeta | null {
  // Strip script/style blocks and limit scanning to the head (or first 64 KB) for speed.
  const headEnd = html.search(/<\/head>/i)
  const slice = (headEnd >= 0 ? html.slice(0, headEnd + 7) : html.slice(0, 65_536))
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')

  const meta = new Map<string, string>()
  META_TAG_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = META_TAG_RE.exec(slice)) !== null) {
    const attrs = parseAttributes(match[0]!)
    const key = (attrs.property ?? attrs.name ?? '').trim().toLowerCase()
    const content = attrs.content?.trim()
    if (key && content && !meta.has(key)) {
      meta.set(key, content)
    }
  }

  let favicon: string | undefined
  LINK_TAG_RE.lastIndex = 0
  while ((match = LINK_TAG_RE.exec(slice)) !== null) {
    const attrs = parseAttributes(match[0]!)
    const rel = (attrs.rel ?? '').trim().toLowerCase()
    const href = attrs.href?.trim()
    if (!href) continue
    const tokens = rel.split(/\s+/)
    const isIcon =
      tokens.includes('apple-touch-icon') || tokens.includes('icon') || rel === 'shortcut icon'
    if (!isIcon) continue
    const resolved = resolveHttpUrl(href, pageUrl)
    if (!resolved) continue
    // Prefer PNG/WebP/JPEG icons since Kettu's image proxy rejects ICO/SVG.
    if (/\.(?:png|webp|jpe?g)(?:[?#]|$)/i.test(resolved)) {
      favicon = resolved
      break
    }
    if (!favicon) favicon = resolved
  }

  const titleMatch = TITLE_TAG_RE.exec(slice)
  const rawTitle = meta.get('og:title') ?? meta.get('twitter:title') ?? titleMatch?.[1]
  const title = cleanText(rawTitle, LIMITS.cardTitle)
  if (!title || UNUSABLE_TITLE_RE.test(title)) return null

  const description = cleanText(
    meta.get('og:description') ?? meta.get('twitter:description') ?? meta.get('description'),
    LIMITS.cardBody,
  )
  const siteName = cleanText(
    meta.get('og:site_name') ?? meta.get('application-name'),
    LIMITS.cardFooterText,
  )
  const image = resolveHttpUrl(
    meta.get('og:image:secure_url') ??
      meta.get('og:image') ??
      meta.get('twitter:image') ??
      meta.get('twitter:image:src'),
    pageUrl,
  )
  const type = cleanText(meta.get('og:type'), 40)?.toLowerCase()
  const twitterCard = cleanText(meta.get('twitter:card'), 40)?.toLowerCase()

  return {
    title,
    ...(description && description !== title ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(image ? { image } : {}),
    ...(favicon ? { favicon } : {}),
    ...(type ? { type } : {}),
    ...(twitterCard ? { twitterCard } : {}),
  }
}

function decodeHtmlBuffer(body: Buffer, contentType: string | undefined): string {
  const headerCharset = contentType ? CHARSET_HEADER_RE.exec(contentType)?.[1] : undefined
  const latinHead = body.subarray(0, 4096).toString('latin1')
  const metaCharset = CHARSET_META_RE.exec(latinHead)?.[1]
  const charset = (headerCharset ?? metaCharset ?? 'utf-8').trim().toLowerCase()
  if (charset === 'utf-8' || charset === 'utf8') return body.toString('utf8')
  try {
    return new TextDecoder(charset).decode(body)
  } catch {
    return body.toString('utf8')
  }
}

function decompressBody(body: Buffer, encoding: string | undefined): Buffer | null {
  const kind = encoding?.split(',')[0]?.trim().toLowerCase()
  if (!kind || kind === 'identity') return body
  const opts = {
    maxOutputLength: WEB_PREVIEW_MAX_DECOMPRESSED_BYTES,
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
  }
  const run = (slice: Buffer): Buffer | null => {
    try {
      if (kind === 'gzip' || kind === 'x-gzip') return gunzipSync(slice, opts)
      if (kind === 'deflate') {
        try {
          return inflateSync(slice, opts)
        } catch {
          return inflateRawSync(slice, opts)
        }
      }
      return null
    } catch {
      return null
    }
  }
  // If a truncated compressed prefix expands past the output cap, retry with a smaller head slice.
  return (
    run(body) ??
    (body.length > 64 * 1024 ? run(body.subarray(0, 64 * 1024)) : null) ??
    (body.length > 16 * 1024 ? run(body.subarray(0, 16 * 1024)) : null)
  )
}

function shortTypeLabel(type: string | undefined): string | undefined {
  if (!type) return undefined
  if (type === 'article' || type.startsWith('article:')) return 'Article'
  if (type === 'video' || type.startsWith('video.')) return 'Video'
  if (type === 'music' || type.startsWith('music.')) return 'Audio'
  if (type === 'book') return 'Book'
  if (type === 'profile') return 'Profile'
  return undefined
}

function displayHost(url: URL): string {
  return url.hostname.replace(/^www\./i, '')
}

interface CacheEntry {
  result: WebLinkPreviewResult
  expiresAt: number
}

export interface WebPreviewDeps {
  transport: BinaryHttpTransport
  images: Pick<CardImageProxy, 'resolve'>
  log(level: 'info' | 'warn', message: string): void
  timeoutMs?: number
  now?: () => number
}

/** Fetches, caches and builds LinkCard previews for ordinary public web pages. */
export class WebPreviewService {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<WebLinkPreviewResult>>()
  private active = 0
  private readonly queue: (() => void)[] = []
  private readonly timeoutMs: number
  private readonly now: () => number

  constructor(private readonly deps: WebPreviewDeps) {
    this.timeoutMs = deps.timeoutMs ?? WEB_PREVIEW_TIMEOUT_MS
    this.now = deps.now ?? Date.now
  }

  async preview(rawUrl: string): Promise<WebLinkPreviewResult> {
    const initial = isPreviewableWebUrl(rawUrl)
    if (!initial) return { ok: false }

    // Fragments are client-only; normalize cache key without hash.
    const cacheUrl = new URL(initial.href)
    cacheUrl.hash = ''
    const key = cacheUrl.href

    const cached = this.readCache(key)
    if (cached !== undefined) return cached

    const pending = this.inFlight.get(key)
    if (pending) return pending

    const work = this.runLimited(() => this.fetchPreview(initial))
      .then((result) => {
        this.writeCache(key, result)
        return result
      })
      .catch((): WebLinkPreviewResult => ({ ok: false }))
      .finally(() => {
        if (this.inFlight.get(key) === work) this.inFlight.delete(key)
      })
    this.inFlight.set(key, work)
    return work
  }

  private async runLimited<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= WEB_PREVIEW_MAX_CONCURRENT) {
      await new Promise<void>((resolve) => this.queue.push(resolve))
    }
    this.active++
    try {
      return await task()
    } finally {
      this.active--
      this.queue.shift()?.()
    }
  }

  private async fetchPreview(initialUrl: URL): Promise<WebLinkPreviewResult> {
    let current = initialUrl
    const signal = AbortSignal.timeout(this.timeoutMs)

    for (let hop = 0; hop <= WEB_PREVIEW_MAX_REDIRECTS; hop++) {
      let response
      try {
        response = await this.deps.transport({
          url: current,
          headers: {
            'user-agent': 'Mozilla/5.0 (compatible; Kettu/1.0; +https://kettu.sh)',
            accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
            'accept-encoding': 'gzip, deflate, identity',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
          maxBytes: WEB_PREVIEW_MAX_HTML_BYTES,
          truncate: true,
          signal,
        })
      } catch {
        return { ok: false }
      }

      if (REDIRECT_STATUSES.has(response.status) && hop < WEB_PREVIEW_MAX_REDIRECTS) {
        const location = response.headers.location
        if (!location) return { ok: false }
        const resolved = URL.parse(location, current.href)
        if (!resolved) return { ok: false }
        const checked = isPreviewableWebUrl(resolved.href)
        if (!checked) return { ok: false }
        current = checked
        continue
      }

      if (response.status < 200 || response.status >= 300) return { ok: false }
      const contentType = response.headers['content-type']
      if (!contentType || !HTML_CONTENT_TYPE.test(contentType)) return { ok: false }

      const rawBytes = decompressBody(response.body, response.headers['content-encoding'])
      if (!rawBytes) return { ok: false }

      const html = decodeHtmlBuffer(rawBytes, contentType)
      const meta = parseWebMeta(html, current.href)
      if (!meta) return { ok: false }

      const [resolvedMedia, resolvedFavicon] = await Promise.all([
        meta.image
          ? this.deps.images.resolve(meta.image, { kind: 'public' })
          : Promise.resolve(null),
        meta.favicon
          ? this.deps.images.resolve(meta.favicon, { kind: 'public' })
          : Promise.resolve(null),
      ])

      const host = displayHost(current).slice(0, LIMITS.cardLabel)
      const siteText = (meta.siteName ?? host).slice(0, LIMITS.cardFooterText)
      const showSecondary = siteText.toLowerCase() !== host.toLowerCase()
      const end = shortTypeLabel(meta.type)

      let template: PluginLinkCard['template'] = 'summary'
      if (resolvedMedia) {
        const wide =
          meta.twitterCard === 'summary_large_image' ||
          (resolvedMedia.width >= 320 && resolvedMedia.width / resolvedMedia.height >= 1.45)
        template = wide ? 'media-banner' : 'media-row'
      }

      const card: PluginLinkCard = {
        template,
        label: host,
        ...(end ? { end } : {}),
        title: meta.title,
        ...(meta.description ? { body: meta.description } : {}),
        icon: 'globe',
        ...(resolvedMedia
          ? { media: { src: resolvedMedia.dataUrl, alt: meta.title.slice(0, LIMITS.cardMediaAlt) } }
          : {}),
        footer: {
          text: siteText,
          ...(showSecondary ? { secondary: host.slice(0, LIMITS.cardFooterSecondary) } : {}),
          ...(resolvedFavicon ? { image: resolvedFavicon.dataUrl } : {}),
        },
      }
      return { ok: true, card }
    }
    return { ok: false }
  }

  private readCache(key: string): WebLinkPreviewResult | undefined {
    const entry = this.cache.get(key)
    if (!entry) return undefined
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key)
      return undefined
    }
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry.result
  }

  private writeCache(key: string, result: WebLinkPreviewResult): void {
    this.cache.delete(key)
    this.cache.set(key, {
      result,
      expiresAt: this.now() + (result.ok ? WEB_PREVIEW_OK_TTL_MS : WEB_PREVIEW_FAIL_TTL_MS),
    })
    while (this.cache.size > WEB_PREVIEW_CACHE_MAX) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }
}
