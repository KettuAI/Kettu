// Pull request authors', commit authors', and the Kettu account's avatars. The CSP blocks remote
// images, so main fetches each picture from trusted avatar hosts alone and hands it to the
// renderer as a data: URL.

import { createLogger, describeError } from './log'
import { readBody } from './theme-catalog'

const log = createLogger('avatars')

const GITHUB_AVATAR_HOST = 'avatars.githubusercontent.com'
const GITHUB_WEB_HOST = 'github.com'
const GITHUB_PNG_PATH = /^\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\.png$/
const GRAVATAR_HOSTS: ReadonlySet<string> = new Set([
  'www.gravatar.com',
  'gravatar.com',
  'secure.gravatar.com',
])
const GRAVATAR_AVATAR_PATH = /^\/avatar\/([0-9a-f]{64}|[0-9a-f]{32})$/i
// The card and graph rows draw 18-20 px avatars, so 64 px stays sharp at 3x.
const AVATAR_SIZE = '64'
const MAX_BYTES = 100 * 1024
const CACHE_SIZE = 300
const MISS_CACHE_SIZE = 500
const MISS_TTL_MS = 10 * 60_000
const TIMEOUT_MS = 15_000
const TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

export type AvatarFetch = (url: string, init: RequestInit) => Promise<Response>

function githubAvatarCdnUrl(raw: string, size = AVATAR_SIZE): string | null {
  const url = URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.host !== GITHUB_AVATAR_HOST ||
    url.username ||
    url.password
  ) {
    return null
  }
  url.searchParams.set('s', size)
  return url.href
}

function githubLegacyAvatarUrl(raw: string, size = AVATAR_SIZE): string | null {
  const url = URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.host !== GITHUB_WEB_HOST ||
    url.username ||
    url.password
  ) {
    return null
  }
  const match = GITHUB_PNG_PATH.exec(url.pathname)
  if (!match) return null
  return `https://${GITHUB_WEB_HOST}/${match[1]}.png?size=${size}`
}

function gravatarAvatarUrl(raw: string, size = AVATAR_SIZE): string | null {
  const url = URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    !GRAVATAR_HOSTS.has(url.host) ||
    url.username ||
    url.password
  ) {
    return null
  }
  const match = GRAVATAR_AVATAR_PATH.exec(url.pathname)
  if (!match) return null
  // Force d=404 so missing Gravatars return 404 instead of fetching default placeholders or
  // untrusted fallback URLs.
  return `https://www.gravatar.com/avatar/${match[1]!.toLowerCase()}?s=${size}&d=404`
}

/**
 * What main fetches for a Git/GitHub/Gravatar avatar URL at 64 px; null when it is not on a
 * trusted avatar host or fails path validation.
 */
export function avatarRequestUrl(raw: string): string | null {
  return githubAvatarCdnUrl(raw) ?? githubLegacyAvatarUrl(raw) ?? gravatarAvatarUrl(raw)
}

function allowedRedirectTarget(sourceUrl: string, location: string): string | null {
  const source = URL.parse(sourceUrl)
  const target = URL.parse(location, sourceUrl)
  if (!source || !target) return null
  if (source.host === GITHUB_WEB_HOST) {
    return githubAvatarCdnUrl(target.href, AVATAR_SIZE)
  }
  if (GRAVATAR_HOSTS.has(source.host)) {
    return gravatarAvatarUrl(target.href, AVATAR_SIZE)
  }
  return null
}

function supportsTrustedRedirect(url: string): boolean {
  const parsed = URL.parse(url)
  return parsed !== null && (parsed.host === GITHUB_WEB_HOST || GRAVATAR_HOSTS.has(parsed.host))
}

// Where GitHub and Google keep the pictures of the identities a Kettu account signs in with.
const GOOGLE_AVATAR_HOST = /^lh[3-6]\.googleusercontent\.com$/
// A picture uploaded on the website, under the account service's own address.
const UPLOADED_AVATAR_PATH =
  /^\/api\/v1\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{32}\.(?:png|jpg|webp)$/
// The account row draws a 30 px avatar.
const ACCOUNT_AVATAR_SIZE = '96'

/**
 * What main fetches for a Kettu account's avatar; null when it is neither on GitHub's or Google's
 * host nor a picture uploaded to `base`, the account service the app signs in to.
 */
export function accountAvatarRequestUrl(raw: string, base: string): string | null {
  const github = githubAvatarCdnUrl(raw, ACCOUNT_AVATAR_SIZE)
  if (github) return github
  const url = URL.parse(raw)
  if (!url || url.username || url.password) return null
  if (url.protocol === 'https:' && GOOGLE_AVATAR_HOST.test(url.host)) return url.href
  return isUploadedAvatar(url, base) ? url.href : null
}

// Same origin as the service, so plain http only when a development run signs in over it.
function isUploadedAvatar(url: URL, base: string): boolean {
  const service = URL.parse(base)
  if (!service || (service.protocol !== 'https:' && service.protocol !== 'http:')) return false
  if (url.origin !== service.origin || url.search || url.hash) return false
  const prefix = service.pathname.replace(/\/+$/, '')
  return (
    url.pathname.startsWith(prefix) && UPLOADED_AVATAR_PATH.test(url.pathname.slice(prefix.length))
  )
}

export class Avatars {
  private readonly pictures = new Map<string, string>()
  private readonly misses = new Map<string, number>()
  private readonly loads = new Map<
    string,
    { promise: Promise<string | null>; abort: AbortController }
  >()

  constructor(
    private readonly fetch: AvatarFetch,
    private readonly requestUrl: (raw: string) => string | null = avatarRequestUrl,
    private readonly now: () => number = Date.now,
  ) {}

  /** The picture at an avatar URL as a data: URL; null when it is none or did not load. */
  load(raw: string): Promise<string | null> {
    const url = this.requestUrl(raw)
    if (!url) return Promise.resolve(null)
    const picture = this.pictures.get(url)
    if (picture) {
      // Refresh LRU position on cache hit.
      this.pictures.delete(url)
      this.pictures.set(url, picture)
      return Promise.resolve(picture)
    }
    const missedAt = this.misses.get(url)
    if (missedAt !== undefined) {
      if (this.now() - missedAt < MISS_TTL_MS) return Promise.resolve(null)
      this.misses.delete(url)
    }
    const existing = this.loads.get(url)
    if (existing) return existing.promise
    const abort = new AbortController()
    const entry: { promise: Promise<string | null>; abort: AbortController } = {
      promise: Promise.resolve(null),
      abort,
    }
    entry.promise = this.read(url, abort.signal).finally(() => {
      if (this.loads.get(url) === entry) this.loads.delete(url)
    })
    this.loads.set(url, entry)
    return entry.promise
  }

  /**
   * 清理 404 miss 缓存并中止正在进行的旧拉取请求（例如代理设置变更后调用），
   * 确保新请求立即通过更新后的代理发起，而不复用旧代理上挂起超时的请求。
   */
  resetRetryState(): void {
    this.misses.clear()
    const pending = [...this.loads.values()]
    this.loads.clear()
    for (const entry of pending) {
      entry.abort.abort()
    }
  }

  private rememberMiss(url: string): void {
    this.misses.delete(url)
    this.misses.set(url, this.now())
    while (this.misses.size > MISS_CACHE_SIZE) {
      const oldest = this.misses.keys().next().value
      if (oldest === undefined) break
      this.misses.delete(oldest)
    }
  }

  private async fetchResponse(url: string, signal: AbortSignal): Promise<Response | null> {
    if (!supportsTrustedRedirect(url)) {
      return this.fetch(url, { redirect: 'error', signal })
    }
    const first = await this.fetch(url, { redirect: 'manual', signal })
    if (!REDIRECT_STATUSES.has(first.status)) return first
    const location = first.headers.get('location')
    void first.body?.cancel()
    if (!location) {
      log.warn(`${url} redirected (${first.status}) without a location`)
      return null
    }
    const nextUrl = allowedRedirectTarget(url, location)
    if (!nextUrl) {
      log.warn(`Blocked avatar redirect from ${url}`)
      return null
    }
    return this.fetch(nextUrl, { redirect: 'error', signal })
  }

  private async read(url: string, resetSignal: AbortSignal): Promise<string | null> {
    try {
      const response = await this.fetchResponse(
        url,
        AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), resetSignal]),
      )
      if (!response) return null
      if (response.status === 404) {
        void response.body?.cancel()
        if (!resetSignal.aborted) this.rememberMiss(url)
        return null
      }
      const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
      if (!response.ok || !TYPES.has(type)) {
        void response.body?.cancel()
        log.warn(`${url} answered ${response.status} ${type || 'without a type'}`)
        return null
      }
      const bytes = await readBody(response, MAX_BYTES)
      if (!bytes) {
        log.warn(`${url} is larger than ${MAX_BYTES} bytes`)
        return null
      }
      const picture = `data:${type};base64,${bytes.toString('base64')}`
      this.misses.delete(url)
      this.pictures.set(url, picture)
      while (this.pictures.size > CACHE_SIZE) {
        const oldest = this.pictures.keys().next().value
        if (oldest === undefined) break
        this.pictures.delete(oldest)
      }
      return picture
    } catch (error) {
      if (!resetSignal.aborted) {
        log.warn(`Could not read ${url}: ${describeError(error)}`)
      }
      return null
    }
  }
}
