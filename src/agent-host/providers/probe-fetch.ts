// Redirect and anti-DNS-rebinding guard for model provider probes, model listings, and balance
// lookups. Preserves user-configured local/private endpoints while blocking redirects from public
// endpoints (or across origins) to loopback, private, link-local, or cloud metadata addresses.

import type { LookupFunction } from 'node:net'
import { normalizeHostName } from '@shared/network-host'
import { hostFetch } from '../network'
import { isPublicHost, publicLookup } from '../plugin-runtime/public-address'
import { stripCrossOriginHeaders, withProxyFetchGuard, type Fetch } from '../proxy-fetch'

const MAX_PROVIDER_REDIRECTS = 20
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const BODY_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
])
// Cloud metadata hostnames under otherwise public TLDs (e.g. GCP's `.goog`).
const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  'metadata.goog',
  'metadata.google.internal',
])

export const PROVIDER_REDIRECT_BLOCKED_CODE = 'ERR_PROVIDER_REDIRECT_BLOCKED'

export class ProviderRedirectError extends TypeError {
  readonly code = PROVIDER_REDIRECT_BLOCKED_CODE

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProviderRedirectError'
  }
}

/** Whether `error` came from blocking an unsafe provider redirect or private DNS answer. */
export function isProviderRedirectError(error: unknown): boolean {
  if (error instanceof ProviderRedirectError) return true
  if (!error || typeof error !== 'object') return false
  const code = (error as NodeJS.ErrnoException).code
  if (code === PROVIDER_REDIRECT_BLOCKED_CODE || code === 'EACCES') return true
  const cause = (error as { cause?: unknown }).cause
  if (!cause || typeof cause !== 'object') return false
  const causeCode = (cause as NodeJS.ErrnoException).code
  return causeCode === PROVIDER_REDIRECT_BLOCKED_CODE || causeCode === 'EACCES'
}

/** Whether `hostname` names a public internet host (excluding loopback, private, and metadata). */
export function isPublicProviderHost(hostname: string): boolean {
  const normalized = normalizeHostName(hostname)
  if (!normalized || BLOCKED_METADATA_HOSTS.has(normalized)) return false
  return isPublicHost(hostname)
}

/**
 * Validates a redirect hop for a provider probe or model listing:
 * - Only `http:` / `https:` targets without embedded credentials are permitted.
 * - Any redirect to a loopback, private, link-local, unspecified, CGNAT, special-use, or cloud
 *   metadata host is rejected unless both `initial` and `from` are already non-public and the
 *   redirect stays on `initial.origin` (e.g. a local gateway adding a trailing slash).
 * - Public HTTPS endpoints may not downgrade to plaintext HTTP on redirect.
 */
export function validateProviderRedirect(next: URL, from: URL, initial: URL): void {
  if (next.protocol !== 'https:' && next.protocol !== 'http:') {
    throw new ProviderRedirectError(
      `Blocked provider redirect to unsupported scheme ${next.protocol}`,
    )
  }
  if (next.username || next.password) {
    throw new ProviderRedirectError('Blocked provider redirect with embedded credentials.')
  }
  const initialPublic = isPublicProviderHost(initial.hostname)
  const fromPublic = isPublicProviderHost(from.hostname)
  const nextPublic = isPublicProviderHost(next.hostname)
  const sameLocalOrigin = !initialPublic && !fromPublic && next.origin === initial.origin
  if (!nextPublic && !sameLocalOrigin) {
    throw new ProviderRedirectError(
      `Blocked redirect from ${from.hostname} to private or loopback address ${next.hostname}.`,
    )
  }
  if (initial.protocol === 'https:' && next.protocol !== 'https:' && !sameLocalOrigin) {
    throw new ProviderRedirectError(
      `Blocked insecure redirect from ${from.hostname} to ${next.protocol}//${next.host}.`,
    )
  }
}

const defaultPublicLookup = publicLookup()

/** Selects anti-DNS-rebinding `publicLookup` for redirected direct hops outside a local origin. */
export function providerRedirectLookup(
  lookup: LookupFunction = defaultPublicLookup,
): (url: URL, initial: URL) => LookupFunction | undefined {
  return (url, initial) => {
    const sameLocalOrigin = !isPublicProviderHost(initial.hostname) && url.origin === initial.origin
    return sameLocalOrigin ? undefined : lookup
  }
}

function isPlainHeaderRecord(
  headers: RequestInit['headers'] | undefined,
): headers is Record<string, string> {
  return (
    typeof headers === 'object' &&
    headers !== null &&
    !Array.isArray(headers) &&
    !(headers instanceof Headers)
  )
}

function cloneHeadersMap(
  input: Parameters<Fetch>[0],
  init?: RequestInit,
): { plain: boolean; headers: Record<string, string> | Headers } {
  if (init?.headers === undefined && input instanceof Request) {
    return { plain: false, headers: new Headers(input.headers) }
  }
  if (init?.headers === undefined) {
    return { plain: true, headers: {} }
  }
  if (isPlainHeaderRecord(init.headers)) {
    return { plain: true, headers: { ...init.headers } }
  }
  return { plain: false, headers: new Headers(init.headers) }
}

function stripBodyHeaders(headers: Record<string, string> | Headers): void {
  if (headers instanceof Headers) {
    for (const name of BODY_HEADERS) headers.delete(name)
    return
  }
  for (const key of Object.keys(headers)) {
    if (BODY_HEADERS.has(key.toLowerCase())) delete headers[key]
  }
}

function stripUnsafeCrossOriginHeaders(headers: Record<string, string> | Headers): void {
  if (headers instanceof Headers) {
    stripCrossOriginHeaders(headers)
    return
  }
  const probe = new Headers(headers)
  stripCrossOriginHeaders(probe)
  for (const key of Object.keys(headers)) {
    if (!probe.has(key.toLowerCase())) delete headers[key]
  }
}

const guardedFetches = new WeakSet<Fetch>()

export interface ProviderProbeFetchOptions {
  maxRedirects?: number
  lookup?: LookupFunction
}

/**
 * Wraps `baseFetch` with provider redirect validation (and anti-DNS-rebinding `publicLookup` on
 * direct redirected hops when `baseFetch` is a `proxyFetch`). Idempotent so library and probe
 * helpers never double-wrap the same transport.
 */
export function createProviderProbeFetch(
  baseFetch: Fetch = hostFetch,
  options: ProviderProbeFetchOptions = {},
): Fetch {
  if (guardedFetches.has(baseFetch) && !options.lookup && options.maxRedirects === undefined) {
    return baseFetch
  }
  const redirectLookup = providerRedirectLookup(options.lookup ?? defaultPublicLookup)
  const derivedProxy =
    options.maxRedirects === undefined
      ? withProxyFetchGuard(baseFetch, {
          validateRedirect: validateProviderRedirect,
          redirectLookup,
        })
      : null
  if (derivedProxy) {
    guardedFetches.add(derivedProxy)
    return derivedProxy
  }

  const maxRedirects = options.maxRedirects ?? MAX_PROVIDER_REDIRECTS
  const wrapped = (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')
    if (redirectMode === 'manual' || redirectMode === 'error') {
      return baseFetch(input, init)
    }
    const href = input instanceof Request ? input.url : String(input)
    const initialUrl = URL.parse(href)
    if (!initialUrl) return baseFetch(input, init)

    let currentUrl = initialUrl
    let method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const { headers } = cloneHeadersMap(input, init)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    let body: RequestInit['body'] = init?.body
    if (body === undefined && input instanceof Request && input.body !== null) {
      body = new Uint8Array(await input.arrayBuffer())
    } else if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
      body = new Uint8Array(await new Response(body).arrayBuffer())
    }

    for (let hops = 0; ; hops++) {
      const response = await baseFetch(
        hops === 0 && typeof input === 'string' ? input : currentUrl.href,
        hops === 0 && init
          ? { ...init, redirect: 'manual' }
          : {
              method,
              headers,
              ...(body !== undefined && body !== null ? { body } : {}),
              ...(signal ? { signal } : {}),
              redirect: 'manual',
            },
      )
      const status = response.status
      const location = response.headers.get('location')
      if (!REDIRECT_STATUSES.has(status) || location === null) {
        return response
      }
      void response.body?.cancel()
      if (hops >= maxRedirects) {
        throw new ProviderRedirectError('Provider endpoint exceeded the redirect limit.')
      }
      const next = URL.parse(location, currentUrl.href)
      if (!next) {
        throw new ProviderRedirectError(
          `Blocked provider redirect to invalid location ${location.slice(0, 200)}.`,
        )
      }
      validateProviderRedirect(next, currentUrl, initialUrl)
      if (
        ((status === 301 || status === 302) && method === 'POST') ||
        (status === 303 && method !== 'GET' && method !== 'HEAD')
      ) {
        method = 'GET'
        body = undefined
        stripBodyHeaders(headers)
      }
      if (next.origin !== currentUrl.origin) {
        stripUnsafeCrossOriginHeaders(headers)
      }
      currentUrl = next
    }
  }) as Fetch
  guardedFetches.add(wrapped)
  return wrapped
}
