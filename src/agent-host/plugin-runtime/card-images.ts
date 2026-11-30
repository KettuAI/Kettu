// Host-side image validation and proxying for link cards (`media.src` and `footer.image`).
// Renderer CSP stays closed to external image origins: every image is checked by its magic bytes
// (PNG, JPEG or WebP only; SVG and markup are always refused) and transcoded into a safe base64
// `data:` URL. Any failure strips the image silently without failing the card itself.

import { PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import { iconDataUrl, iconSize, iconType } from '../plugins/icon'
import { checkPluginNetworkTarget, isPublicHost, type BinaryHttpTransport } from './network'

export const CARD_IMAGE_MAX_BYTES = PLUGIN_REF_LIMITS.cardImageBytes
export const CARD_IMAGE_TIMEOUT_MS = 2_500
export const CARD_IMAGE_MAX_DIMENSION = 4_096
export const CARD_IMAGE_CACHE_MAX = 128
export const CARD_IMAGE_TTL_MS = 15 * 60_000
export const CARD_IMAGE_FAIL_TTL_MS = 2 * 60_000
/** Maximum length of a base64 `data:` URL that can decode to `CARD_IMAGE_MAX_BYTES`. */
export const MAX_DATA_IMAGE_CHARS = Math.ceil(CARD_IMAGE_MAX_BYTES / 3) * 4 + 64

const DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i
const BASE64_BODY_RE = /^[A-Za-z0-9+/]*={0,2}$/
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const PUBLIC_MAX_REDIRECTS = 2

export interface ResolvedCardImage {
  dataUrl: string
  width: number
  height: number
}

export type CardImageAuth =
  | {
      kind: 'plugin'
      pluginId: string
      permissions: readonly string[]
      customOrigins: readonly string[]
    }
  | { kind: 'public' }

/** Checks raw bytes by magic header and dimensions; accepts only PNG, JPEG and WebP. */
export function validateImageBytes(
  bytes: Uint8Array,
  maxBytes = CARD_IMAGE_MAX_BYTES,
): ResolvedCardImage | null {
  if (bytes.length === 0 || bytes.length > maxBytes) return null
  const type = iconType(bytes)
  if (type === null) return null
  const size = iconSize(bytes, type)
  if (!size) return null
  if (size.width > CARD_IMAGE_MAX_DIMENSION || size.height > CARD_IMAGE_MAX_DIMENSION) return null
  return {
    dataUrl: iconDataUrl(bytes, type),
    width: size.width,
    height: size.height,
  }
}

/** Checks a `data:` image URL by decoding its base64 payload and inspecting its magic bytes. */
export function validateDataImageUrl(
  raw: string,
  maxBytes = CARD_IMAGE_MAX_BYTES,
): ResolvedCardImage | null {
  const maxChars = Math.ceil(maxBytes / 3) * 4 + 64
  if (raw.length === 0 || raw.length > maxChars) return null
  const match = DATA_IMAGE_RE.exec(raw)
  if (!match) return null
  const body = match[2]!.replace(/\s+/g, '')
  if (body.length === 0 || body.length % 4 !== 0 || !BASE64_BODY_RE.test(body)) return null
  const bytes = Buffer.from(body, 'base64')
  return validateImageBytes(bytes, maxBytes)
}

function isPublicImageUrl(url: URL): boolean {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  if (url.username !== '' || url.password !== '') return false
  if (
    url.port !== '' &&
    !(url.protocol === 'https:' && url.port === '443') &&
    !(url.protocol === 'http:' && url.port === '80')
  ) {
    return false
  }
  return isPublicHost(url.hostname)
}

interface CacheEntry {
  value: ResolvedCardImage | null
  expiresAt: number
}

export interface CardImageProxyDeps {
  /** HTTPS transport with public DNS/IP filtering for plugin `network:` domains. */
  transport: BinaryHttpTransport
  /** Optional transport for plugins holding `network.custom` configured origins. */
  customTransport?: BinaryHttpTransport
  /** Optional HTTP/HTTPS public transport for built-in web previews. */
  publicTransport?: BinaryHttpTransport
  timeoutMs?: number
  now?: () => number
}

/** Validates `data:` images and safely proxies permitted remote images into base64 `data:` URLs. */
export class CardImageProxy {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<ResolvedCardImage | null>>()
  private readonly timeoutMs: number
  private readonly now: () => number

  constructor(private readonly deps: CardImageProxyDeps) {
    this.timeoutMs = deps.timeoutMs ?? CARD_IMAGE_TIMEOUT_MS
    this.now = deps.now ?? Date.now
  }

  async resolve(raw: string, auth: CardImageAuth): Promise<ResolvedCardImage | null> {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (trimmed.toLowerCase().startsWith('data:')) {
      return validateDataImageUrl(trimmed)
    }
    if (trimmed.length > PLUGIN_REF_LIMITS.cardImageUrl) return null
    const parsed = URL.parse(trimmed)
    if (parsed === null) return null

    let custom = false
    if (auth.kind === 'plugin') {
      try {
        const checked = checkPluginNetworkTarget(parsed, auth.permissions, auth.customOrigins, {
          public: 'https:',
          custom: ['https:', 'http:'],
        })
        custom = checked.custom
      } catch {
        return null
      }
    } else if (!isPublicImageUrl(parsed)) {
      return null
    }

    // Scope plugin cache keys per plugin so one plugin never reuses another's fetch or custom origin.
    const cacheKey =
      auth.kind === 'plugin' ? `plugin:${auth.pluginId}:${parsed.href}` : `public:${parsed.href}`
    const cached = this.readCache(cacheKey)
    if (cached !== undefined) return cached

    const pending = this.inFlight.get(cacheKey)
    if (pending) return pending

    const work = this.fetchImage(parsed, auth.kind, custom)
      .then((resolved) => {
        this.writeCache(cacheKey, resolved)
        return resolved
      })
      .finally(() => {
        if (this.inFlight.get(cacheKey) === work) this.inFlight.delete(cacheKey)
      })
    this.inFlight.set(cacheKey, work)
    return work
  }

  private async fetchImage(
    initialUrl: URL,
    kind: CardImageAuth['kind'],
    custom: boolean,
  ): Promise<ResolvedCardImage | null> {
    const activeTransport =
      kind === 'plugin'
        ? custom
          ? this.deps.customTransport
          : this.deps.transport
        : (this.deps.publicTransport ?? this.deps.transport)
    if (!activeTransport) return null

    const maxRedirects = kind === 'public' ? PUBLIC_MAX_REDIRECTS : 0
    let current = initialUrl
    const signal = AbortSignal.timeout(this.timeoutMs)

    for (let hop = 0; hop <= maxRedirects; hop++) {
      try {
        const response = await activeTransport({
          url: current,
          headers: {
            'user-agent': 'Kettu',
            accept: 'image/webp,image/png,image/jpeg,*/*;q=0.5',
            'accept-encoding': 'identity',
          },
          maxBytes: CARD_IMAGE_MAX_BYTES,
          signal,
        })
        if (REDIRECT_STATUSES.has(response.status) && hop < maxRedirects) {
          const location = response.headers.location
          if (!location) return null
          const next = URL.parse(location, current.href)
          if (!next || !isPublicImageUrl(next)) return null
          current = next
          continue
        }
        if (response.status < 200 || response.status >= 300) return null
        const encoding = response.headers['content-encoding']
        if (typeof encoding === 'string' && encoding.toLowerCase() !== 'identity') return null
        return validateImageBytes(response.body)
      } catch {
        return null
      }
    }
    return null
  }

  private readCache(key: string): ResolvedCardImage | null | undefined {
    const entry = this.cache.get(key)
    if (!entry) return undefined
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key)
      return undefined
    }
    // Refresh recency for LRU eviction.
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry.value
  }

  private writeCache(key: string, value: ResolvedCardImage | null): void {
    this.cache.delete(key)
    this.cache.set(key, {
      value,
      expiresAt: this.now() + (value ? CARD_IMAGE_TTL_MS : CARD_IMAGE_FAIL_TTL_MS),
    })
    while (this.cache.size > CARD_IMAGE_CACHE_MAX) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }
}
