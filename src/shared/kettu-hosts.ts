// The hosts of Kettu's own services: the account and sharing, the relays, push and the published
// pages, all on kettu.sh, kettu.page or a subdomain of either. With the services off, a computer
// sends them nothing unless the caller explicitly enables anonymous read-only reads of the public
// Marketplace catalog, in which case only those public read-only paths pass without credentials or
// identifying headers.

import { AccountNetworkError, type AccountFetch } from './account-api'
import { HANDLE, LISTING_ID, VERSION } from './market-publish'
import { marketplaceAddress } from './marketplace-links'

const KETTU_DOMAINS = ['kettu.sh', 'kettu.page']
const PUBLIC_MARKET_HOSTS = new Set(['kettu.sh', 'www.kettu.sh'])
const MARKET_API_PREFIX = '/api/v1/marketplace'
const PLAIN_ICON_SEGMENT = /^[A-Za-z0-9._~-]+$/
const PICTURE_VERSION = /^(?:\?v=[A-Za-z0-9._-]{1,128})?$/
const ISSUE_ID = /^[A-Za-z0-9_-]{1,64}$/
const LISTING_PARTS = new Set(['history', 'issues', 'tips'])
const ALLOWED_PUBLIC_HEADERS = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'content-type',
  'if-modified-since',
  'if-none-match',
])

export interface GuardKettuFetchOptions {
  /**
   * When provided and returning `true`, permits strictly anonymous, read-only public Marketplace
   * catalog calls (directory, listing, standings, version, file, icon/preview) even while `cloud`
   * is off. Never pass this to account, relay, push, or sharing fetches.
   */
  publicMarketplace?: () => boolean
}

/**
 * Whether `url` is on one of Kettu's domains or a subdomain of one, or at one of `origins`, as a
 * development run's own copy of a service.
 */
export function isKettuServiceUrl(url: string, origins: readonly string[] = []): boolean {
  const parsed = URL.parse(url)
  if (!parsed) return false
  // The parser lowercases the host; a trailing dot names the same one.
  const host = parsed.hostname.replace(/\.$/, '')
  if (KETTU_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))) return true
  return (
    parsed.origin !== 'null' &&
    origins.some((origin) => URL.parse(origin)?.origin === parsed.origin)
  )
}

function isAllowedPublicMarketplaceOrigin(parsed: URL, origins: readonly string[]): boolean {
  if (origins.length > 0) {
    return (
      parsed.origin !== 'null' &&
      origins.some((origin) => URL.parse(origin)?.origin === parsed.origin)
    )
  }
  const host = parsed.hostname.replace(/\.$/, '')
  return parsed.protocol === 'https:' && PUBLIC_MARKET_HOSTS.has(host)
}

function hasRawTraversal(url: string): boolean {
  const schemeEnd = url.indexOf('://')
  if (schemeEnd < 0) return true
  const pathStart = url.indexOf('/', schemeEnd + 3)
  if (pathStart < 0) return true
  const rawPath = url.slice(pathStart).split(/[?#]/, 1)[0] ?? ''
  if (rawPath.includes('\\') || rawPath.includes('//')) return true
  return rawPath.split('/').some((seg) => seg === '.' || seg === '..')
}

function safeFileSegments(parts: readonly string[]): boolean {
  if (parts.length === 0) return false
  for (const raw of parts) {
    if (!raw || raw === '.' || raw === '..') return false
    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      return false
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      /\p{Cc}/u.test(decoded)
    ) {
      return false
    }
  }
  return true
}

function safeIconSegments(parts: readonly string[]): boolean {
  return (
    parts.length > 0 &&
    parts.every((part) => PLAIN_ICON_SEGMENT.test(part) && part !== '.' && part !== '..')
  )
}

function hasOnlyAnonymousHeaders(headers: RequestInit['headers']): boolean {
  if (!headers) return true
  const parsed = new Headers(headers)
  for (const key of parsed.keys()) {
    if (!ALLOWED_PUBLIC_HEADERS.has(key.toLowerCase())) return false
  }
  return true
}

/**
 * Whether `url` + `init` is one of the anonymous, public, read-only Marketplace catalog calls
 * (`directory`, `listing` with its `history`, `issues` and `tips`, `share`, `standings`, `version`,
 * `file`, `icon`/`preview`, `authors`, `issues`, `counts`, `plugin-recalls`)
 * with no credentials and no identifying headers.
 */
export function isPublicMarketplaceRequest(
  url: string,
  init: RequestInit = {},
  origins: readonly string[] = [],
): boolean {
  const parsed = URL.parse(url)
  if (!parsed || !isAllowedPublicMarketplaceOrigin(parsed, origins)) return false
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return false
  if (hasRawTraversal(url)) return false
  if (init.credentials === 'include') return false
  if (!hasOnlyAnonymousHeaders(init.headers)) return false

  const method = (init.method ?? 'GET').toUpperCase()
  const readOnly = method === 'GET' || method === 'HEAD'
  if (!parsed.pathname.startsWith(`${MARKET_API_PREFIX}/`)) return false
  const rest = parsed.pathname.slice(MARKET_API_PREFIX.length)

  if (rest === '/directory') {
    return readOnly
  }
  // A publisher's picture, whose address may name its version.
  const picture = /^\/authors\/([^/]+)\/avatar$/.exec(rest)
  if (picture && PICTURE_VERSION.test(parsed.search)) return readOnly && HANDLE.test(picture[1]!)
  if (parsed.search !== '') return false
  if (rest === '/listings/standings') {
    return method === 'POST'
  }
  if (!readOnly) return false
  // The recalls of malicious plugins: one list for everyone, matched on this computer.
  if (rest === '/plugin-recalls') return true
  // How often servers and skills were connected or installed, for all of them at once.
  if (rest === '/counts') return true

  // The listing a shared address names.
  if (rest.startsWith('/share/')) return marketplaceAddress(rest.slice('/share/'.length)) !== null

  const segments = rest.slice(1).split('/')
  if (segments[0] === 'icons') {
    return safeIconSegments(segments.slice(1))
  }
  if (segments[0] === 'authors') return segments.length === 2 && HANDLE.test(segments[1]!)
  if (segments[0] === 'issues') return segments.length === 2 && ISSUE_ID.test(segments[1]!)
  if (segments[0] !== 'listings') return false
  const id = segments[1]
  if (!id || !LISTING_ID.test(id)) return false
  if (segments.length === 2) return true
  // What others said about it, what each version changed, and who gave a tip.
  if (segments.length === 3 && LISTING_PARTS.has(segments[2]!)) return true
  if (segments[2] !== 'versions') return false
  const version = segments[3]
  if (!version || !VERSION.test(version)) return false
  if (segments.length === 4) return true
  if (segments.length === 5 && (segments[4] === 'icon' || segments[4] === 'preview')) return true
  if (segments[4] === 'files' && segments.length >= 6) {
    return safeFileSegments(segments.slice(5))
  }
  return false
}

/**
 * `fetch`, refusing as unreachable each request to Kettu's services while `cloud` says they are
 * off, except strictly anonymous read-only public Marketplace catalog calls when `options.publicMarketplace`
 * allows them.
 */
export function guardKettuFetch(
  fetch: AccountFetch,
  cloud: () => boolean,
  origins: readonly string[] = [],
  options?: GuardKettuFetchOptions,
): AccountFetch {
  return (url, init) => {
    if (cloud() || !isKettuServiceUrl(url, origins)) {
      return fetch(url, init)
    }
    if (options?.publicMarketplace?.() && isPublicMarketplaceRequest(url, init, origins)) {
      return fetch(url, { ...init, credentials: 'omit', redirect: 'error' })
    }
    return Promise.reject(new AccountNetworkError('Kettu’s services are off on this computer'))
  }
}
