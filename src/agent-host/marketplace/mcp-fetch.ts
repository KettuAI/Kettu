// Shared SSRF, DNS-rebinding, and redirect guards for remote MCP and OAuth HTTP requests.
// Non-local servers are pinned to public HTTPS addresses resolved through `publicLookup()`, while
// manual and curated local MCP servers may still reach user-intended localhost or LAN endpoints,
// and a plugin's server the address on this computer that the plugin declares.

import type { LookupFunction } from 'node:net'
import type { MarketServer } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import type { Env } from '../find-command'
import { isPublicHost, publicLookup } from '../plugin-runtime/network'
import { fetchThrough } from '../network'
import { stripCrossOriginHeaders, type Fetch } from '../proxy-fetch'
import type { SystemProxyResolver } from '../proxy-resolve'
import { isCuratedLocalServer } from './catalog'

export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const BODY_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
]
const DEFAULT_MAX_OAUTH_REDIRECTS = 5

/**
 * Thrown when an MCP or OAuth endpoint violates scheme, host, DNS-rebinding, or redirect bounds.
 * Kept as a plain `Error` (never `TypeError`) so the MCP SDK's CORS retry helper never swallows it.
 */
export class McpEndpointError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'McpEndpointError'
  }
}

/**
 * Whether `server` is allowed to connect to local/LAN or plain HTTP MCP addresses. `declared` says
 * that its plugin declares its address on this computer: only for a caller that keeps every request
 * to the server's origin and follows no redirect, so signing in, which goes elsewhere, passes none.
 */
export function allowsLocalMcpFetch(
  server: Pick<MarketServer, 'id' | 'source' | 'spec'>,
  declared = false,
): boolean {
  return (
    server.source === 'manual' ||
    isCuratedLocalServer(server) ||
    (server.source === 'plugin' && declared)
  )
}

/** Whether `url` is a public HTTPS address without embedded userinfo. */
export function isPublicHttpsUrl(url: URL): boolean {
  return url.protocol === 'https:' && isPublicHost(url.hostname) && !url.username && !url.password
}

/** Validates an MCP or OAuth target URL against local-vs-public policy. */
export function assertMcpUrl(url: URL, allowLocalFetch: boolean, context = 'MCP endpoint'): void {
  if (!allowLocalFetch) {
    if (!isPublicHttpsUrl(url)) {
      throw new McpEndpointError(`The ${context} must use a public HTTPS address.`)
    }
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new McpEndpointError(`The ${context} must use an http or https address.`)
  }
}

/** Parses and validates a string or URL endpoint, throwing `McpEndpointError` on violation. */
export function parseMcpUrl(
  input: string | URL,
  allowLocalFetch: boolean,
  context = 'MCP endpoint',
): URL {
  const url = input instanceof URL ? input : URL.parse(input)
  if (!url) throw new McpEndpointError(`The ${context} is not a valid URL.`)
  assertMcpUrl(url, allowLocalFetch, context)
  return url
}

export interface PublicFetchOptions {
  env?: () => Env | undefined
  platform?: Platform
  resolveSystemProxy?: SystemProxyResolver
  lookup?: LookupFunction
}

/**
 * Creates a proxy-aware fetch restricted to public HTTPS hosts and protected against DNS
 * rebinding via `publicLookup()` on direct connections.
 */
export function createPublicFetch(options: PublicFetchOptions = {}): Fetch {
  const transport = fetchThrough(
    options.env ?? (() => undefined),
    options.platform ?? (process.platform as Platform),
    {
      ...(options.resolveSystemProxy ? { resolveSystemProxy: options.resolveSystemProxy } : {}),
      lookup: options.lookup ?? publicLookup(),
      validateRedirect: (url) => assertMcpUrl(url, false, 'MCP endpoint'),
    },
  )
  return (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input)
    parseMcpUrl(raw, false, 'MCP endpoint')
    return transport(input, init)
  }) as Fetch
}

/** Default anti-DNS-rebinding public HTTPS fetch used when callers do not inject a custom fetch. */
export const defaultPublicFetch: Fetch = createPublicFetch()

/** Whether an error was raised by `publicLookup()` rejecting a private/loopback DNS answer. */
export function isPrivateDnsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES') return true
  const cause = (error as { cause?: unknown }).cause
  return (
    typeof cause === 'object' &&
    cause !== null &&
    (cause as NodeJS.ErrnoException).code === 'EACCES'
  )
}

export interface GuardedOAuthFetchOptions {
  allowLocalFetch: boolean
  maxRedirects?: number
  /** Invoked whenever an SSRF, scheme, DNS-rebinding, or redirect-limit violation blocks a hop. */
  onBlocked?: (error: McpEndpointError) => void
}

/**
 * Wraps `baseFetch` for OAuth discovery, registration, and token requests:
 * - Validates every hop against `assertMcpUrl` (`https:` + `isPublicHost` when `!allowLocalFetch`).
 * - Always calls `baseFetch` with `redirect: 'manual'` so underlying transports never auto-follow.
 * - Follows bounded validated redirects (preserving legitimate public HTTPS IdP 301/302/307 hops)
 *   while stripping all custom and auth headers whenever a redirect changes origin.
 * - Normalizes `publicLookup` `EACCES` rejections into `McpEndpointError` so SDK retry helpers
 *   cannot swallow them as CORS errors.
 */
export function createGuardedOAuthFetch(
  baseFetch: Fetch,
  options: GuardedOAuthFetchOptions,
): Fetch {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_OAUTH_REDIRECTS
  const fail = (error: McpEndpointError): never => {
    options.onBlocked?.(error)
    throw error
  }
  return (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input)
    let url: URL
    try {
      url = parseMcpUrl(raw, options.allowLocalFetch, 'OAuth endpoint')
    } catch (error) {
      if (error instanceof McpEndpointError) fail(error)
      throw error
    }

    let method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      for (const [name, value] of new Headers(init.headers)) {
        headers.set(name, value)
      }
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

    let body: RequestInit['body'] = init?.body
    if (body === undefined && input instanceof Request && input.body !== null) {
      body = new Uint8Array(await input.arrayBuffer())
    } else if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
      body = new Uint8Array(await new Response(body).arrayBuffer())
    }

    for (let hops = 0; ; hops++) {
      let response: Response
      try {
        response = await baseFetch(url.href, {
          method,
          headers,
          ...(body !== undefined && body !== null ? { body } : {}),
          ...(signal ? { signal } : {}),
          redirect: 'manual',
        })
      } catch (error) {
        if (error instanceof McpEndpointError) fail(error)
        if (isPrivateDnsError(error)) {
          const message =
            error instanceof Error ? error.message : 'OAuth host resolved to a private address.'
          fail(new McpEndpointError(message, { cause: error }))
        }
        throw error
      }

      const status = response.status
      const location = response.headers.get('location')
      if (!REDIRECT_STATUSES.has(status) || location === null) {
        return response
      }

      void response.body?.cancel()
      if (init?.redirect === 'error') {
        fail(new McpEndpointError('OAuth endpoint redirected unexpectedly.'))
      }
      if (hops >= maxRedirects) {
        fail(new McpEndpointError('OAuth endpoint exceeded the redirect limit.'))
      }

      const next = URL.parse(location, url.href)
      if (!next) {
        const error = new McpEndpointError('OAuth redirect target is not a valid URL.')
        options.onBlocked?.(error)
        throw error
      }
      try {
        assertMcpUrl(next, options.allowLocalFetch, 'OAuth endpoint')
      } catch (error) {
        if (error instanceof McpEndpointError) fail(error)
        throw error
      }

      if (
        ((status === 301 || status === 302) && method === 'POST') ||
        (status === 303 && method !== 'GET' && method !== 'HEAD')
      ) {
        method = 'GET'
        body = undefined
        for (const name of BODY_HEADERS) headers.delete(name)
      }
      if (next.origin !== url.origin) {
        stripCrossOriginHeaders(headers)
      }
      url = next
    }
  }) as Fetch
}
