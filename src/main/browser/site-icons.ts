// The icons links in replies show. A site is recorded when a session's page or a link in Kettu
// opens it, and keeps the icon its page names; a link to a site never opened takes its icon from
// Google's favicon service. Both load through the browser's own partition, without cookies.

import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { join } from 'node:path'
import type { ClientRequestConstructorOptions, Session } from 'electron'
import { parse } from 'tldts'
import type { SiteIconEvent, SiteIconMap } from '@shared/ipc'
import { classifyHost, isPublicIpAddress, normalizeHostName } from '@shared/network-host'
import { JsonFileWriter, readJsonFile, type JsonFileFlushOptions } from '../json-file'
import { createLogger, describeError } from '../log'
import { holdUnread } from '../unread-files'
import { readBody } from '../read-body'
import { originOf } from './origins'

const log = createLogger('site-icons')

/** The largest icon kept; links draw them at 14 to 32 px. */
export const MAX_ICON_BYTES = 16 * 1024
/** The most sites kept; the one opened longest ago goes first. */
export const MAX_SITES = 200
/** The least time between two loads for one site, however often its page changes its icon. */
export const LOAD_GAP_MS = 5_000
/** The wait before a link's icon is asked for again after a failed load; it doubles each time. */
const RETRY_BASE_MS = 30_000
/** The longest that wait grows to. */
const RETRY_MAX_MS = 10 * 60_000

const TIMEOUT_MS = 10_000
const WRITE_DELAY_MS = 2_000
/** Maximum 3xx redirect hops followed while loading a site icon. */
export const MAX_ICON_REDIRECTS = 5
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
// eslint-disable-next-line no-control-regex -- reject control characters in Location headers
const HEADER_CONTROL_RE = /[\u0000-\u001f\u007f]/
// Percent-encoding takes up to three characters a byte, so no fit icon's address is longer.
const MAX_DATA_URL_LENGTH = MAX_ICON_BYTES * 3 + 256
const IMAGE_TYPE = /^image\/[a-z0-9.+-]+$/
const STORED_ICON = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/
// At 64 px Google picks a site's larger icon, which mostly has a background of its own and reads
// on a dark theme too; at 32 it often picks a tab icon drawn for light tabs.
const SERVICE_ICON_SIZE = 64

export interface IconFetchInit extends RequestInit {
  /**
   * Synchronous SSRF redirect gate invoked by transports (such as Electron `net.request`)
   * before following each 3xx hop. Returns `true` to follow the hop or `false` to cancel it.
   */
  onRedirect?: (redirectUrl: string) => boolean
  /**
   * True when the requesting page itself lives on this computer or a private/local network,
   * so private favicon targets and private DNS resolutions remain permitted. Defaults to `false`.
   */
  allowPrivate?: boolean
}

export type IconFetch = (url: string, init: IconFetchInit) => Promise<Response>

export type IconDnsLookup = (
  hostname: string,
  options: dns.LookupOptions & { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void

export type DirectIconRequest = (
  url: URL,
  options: {
    lookup: LookupFunction
    signal?: AbortSignal
    redirect?: RequestInit['redirect']
  },
) => Promise<Response>

/** Minimal subset of Electron's `IncomingMessage` consumed by `createNetIconFetch`. */
export interface NetIconResponse {
  statusCode: number
  headers: Record<string, string | string[]>
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'aborted', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

/** Minimal subset of Electron's `ClientRequest` consumed by `createNetIconFetch`. */
export interface NetIconRequest {
  on(
    event: 'redirect',
    listener: (
      statusCode: number,
      method: string,
      redirectUrl: string,
      responseHeaders: Record<string, string[]>,
    ) => void,
  ): unknown
  on(event: 'response', listener: (response: NetIconResponse) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'abort', listener: () => void): unknown
  on(event: 'close', listener: () => void): unknown
  followRedirect(): void
  abort(): void
  end(): unknown
}

export interface NetIconFetchDeps {
  request(options: ClientRequestConstructorOptions): NetIconRequest
  session: Session
  beforeRequest?: () => Promise<void>
  /**
   * DNS lookup used for public-address verification and direct pinned-IP connections
   * (`dns.lookup` by default).
   */
  lookup?: IconDnsLookup
  /**
   * Direct pinned-IP HTTP(S) transport for non-proxied public icon fetches
   * (uses `node:http` / `node:https` pinned via `createPublicIconLookup` by default).
   */
  directRequest?: DirectIconRequest
}

class RedirectBlockedError extends Error {
  constructor() {
    super('Redirect blocked by icon SSRF guard')
    this.name = 'RedirectBlockedError'
  }
}

class IconTargetBlockedError extends Error {
  readonly code = 'EACCES'

  constructor(target: string) {
    super(`Icon target blocked by private-network guard: ${target}`)
    this.name = 'IconTargetBlockedError'
  }
}

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304])

function abortError(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException('Aborted', 'AbortError')
}

function toHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        try {
          headers.append(key, item)
        } catch {
          // Ignore malformed response headers from third-party hosts.
        }
      }
    } else if (typeof value === 'string') {
      try {
        headers.set(key, value)
      } catch {
        // Ignore malformed response headers from third-party hosts.
      }
    }
  }
  return headers
}

/**
 * Resolves a public icon hostname once and verifies that every returned IP address is public.
 * Passing this `LookupFunction` to `node:http`/`node:https` pins the TCP socket directly to the
 * validated public IP(s), closing DNS-rebinding TOCTOU windows.
 */
export function createPublicIconLookup(resolve: IconDnsLookup = dns.lookup): LookupFunction {
  return (hostname, options, callback) => {
    const normalized = normalizeHostName(hostname)
    const classifiedHost = classifyHost(normalized)
    if (
      classifiedHost.hasZone ||
      classifiedHost.nonStandardIpv4Embedding ||
      (classifiedHost.kind !== 'public' && classifiedHost.kind !== 'hostname')
    ) {
      callback(new IconTargetBlockedError(hostname), '', 0)
      return
    }
    resolve(normalized, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, '', 0)
        return
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        const notFound = new Error(
          `Host resolved to no addresses: ${hostname}`,
        ) as NodeJS.ErrnoException
        notFound.code = 'ENOTFOUND'
        callback(notFound, '', 0)
        return
      }
      const verified: dns.LookupAddress[] = []
      for (const entry of addresses) {
        const classified = classifyHost(entry.address)
        if (
          classified.kind !== 'public' ||
          classified.canonicalIp === null ||
          classified.family === null ||
          classified.hasZone ||
          classified.nonStandardIpv4Embedding
        ) {
          callback(new IconTargetBlockedError(hostname), '', 0)
          return
        }
        verified.push({ address: classified.canonicalIp, family: classified.family })
      }
      if (options.all) {
        callback(null, verified)
        return
      }
      const first = verified[0]!
      callback(null, first.address, first.family)
    })
  }
}

function hasLeadingProxyDirective(pacResult: string | null | undefined): boolean {
  if (!pacResult) return false
  for (const part of pacResult.split(';')) {
    const token = part.trim()
    if (!token) continue
    const directive = token.split(/\s+/, 1)[0]!.toUpperCase()
    if (directive === 'DIRECT') return false
    if (
      directive === 'PROXY' ||
      directive === 'HTTP' ||
      directive === 'HTTPS' ||
      directive === 'SOCKS' ||
      directive === 'SOCKS4' ||
      directive === 'SOCKS5'
    ) {
      return true
    }
  }
  return false
}

async function isSessionProxied(session: Session, url: string): Promise<boolean> {
  const resolveProxy = (session as Partial<Pick<Session, 'resolveProxy'>>).resolveProxy
  if (typeof resolveProxy !== 'function') return false
  try {
    const result = await resolveProxy.call(session, url)
    return hasLeadingProxyDirective(result)
  } catch {
    return false
  }
}

/**
 * Under an explicit proxy, still reject any syntactically public hostname that resolves locally
 * to a loopback, private LAN, link-local, CGNAT, or special-use IP (e.g. `127.0.0.1.nip.io` or
 * split-horizon intranet names). Unresolved local names (`ENOTFOUND`) remain allowed so airgapped
 * corporate proxies can resolve public hostnames remotely.
 */
async function rejectLocallyPrivateDns(
  rawHostname: string,
  resolve: IconDnsLookup,
  signal?: AbortSignal,
): Promise<void> {
  const classified = classifyHost(rawHostname)
  if (classified.canonicalIp !== null) {
    if (classified.kind !== 'public' || classified.hasZone || classified.nonStandardIpv4Embedding) {
      throw new IconTargetBlockedError(rawHostname)
    }
    return
  }
  if (classified.kind !== 'hostname') {
    throw new IconTargetBlockedError(rawHostname)
  }
  const hostname = normalizeHostName(rawHostname)
  await new Promise<void>((promiseResolve, promiseReject) => {
    if (signal?.aborted) {
      promiseReject(abortError(signal))
      return
    }
    let settled = false
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (error !== undefined) promiseReject(error)
      else promiseResolve()
    }
    const onAbort = (): void => {
      finish(abortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    resolve(hostname, { all: true }, (error, addresses) => {
      if (error || !Array.isArray(addresses)) {
        finish()
        return
      }
      for (const entry of addresses) {
        if (!isPublicIpAddress(entry.address)) {
          finish(new IconTargetBlockedError(hostname))
          return
        }
      }
      finish()
    })
  })
}

function defaultDirectIconRequest(
  url: URL,
  options: { lookup: LookupFunction; signal?: AbortSignal; redirect?: RequestInit['redirect'] },
): Promise<Response> {
  const { lookup, signal, redirect } = options
  if (signal?.aborted) return Promise.reject(abortError(signal))

  const isHttps = url.protocol === 'https:'
  if (!isHttps && url.protocol !== 'http:') {
    return Promise.reject(new IconTargetBlockedError(url.href))
  }

  const classified = classifyHost(url.hostname)
  if (
    classified.hasZone ||
    classified.nonStandardIpv4Embedding ||
    (classified.kind !== 'public' && classified.kind !== 'hostname')
  ) {
    return Promise.reject(new IconTargetBlockedError(url.href))
  }

  const isIpLiteral = classified.canonicalIp !== null && classified.family !== null
  const host = isIpLiteral ? classified.canonicalIp! : normalizeHostName(url.hostname)
  const path = `${url.pathname}${url.search}`

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    let streamClosed = false
    let req: http.ClientRequest | null = null
    let activeRes: http.IncomingMessage | null = null

    const detachAbort = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }

    const finishReject = (error: unknown): void => {
      if (settled) return
      settled = true
      streamClosed = true
      detachAbort()
      reject(error)
    }

    const closeStreamWithError = (error: unknown): void => {
      if (streamClosed) return
      streamClosed = true
      detachAbort()
      try {
        streamController?.error(error)
      } catch {
        // Stream may already be errored or cancelled.
      }
    }

    const onAbort = (): void => {
      const err = abortError(signal)
      if (!settled) {
        finishReject(err)
      } else {
        closeStreamWithError(err)
      }
      activeRes?.destroy()
      req?.destroy(err)
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const headers: http.OutgoingHttpHeaders = {
      'user-agent': 'Kettu',
      accept: 'image/avif,image/webp,image/png,image/svg+xml,image/x-icon,image/*,*/*;q=0.5',
      'accept-encoding': 'identity',
    }

    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: host,
      ...(url.port !== '' ? { port: url.port } : {}),
      path,
      method: 'GET',
      agent: false,
      headers,
      ...(isIpLiteral ? { family: classified.family! } : { lookup }),
      ...(isHttps && !isIpLiteral ? { servername: host } : {}),
    }

    const handleResponse = (res: http.IncomingMessage): void => {
      if (settled) {
        res.destroy()
        return
      }
      activeRes = res
      const status = res.statusCode ?? 0
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        finishReject(new Error(`Invalid HTTP status code: ${String(status)}`))
        res.on('error', () => {})
        res.destroy()
        req?.destroy()
        return
      }
      const responseHeaders = toHeaders(res.headers)
      if (REDIRECT_STATUSES.has(status)) {
        if (redirect !== 'manual') {
          finishReject(new RedirectBlockedError())
        } else {
          settled = true
          streamClosed = true
          detachAbort()
          resolve(new Response(null, { status, headers: responseHeaders }))
        }
        res.on('error', () => {})
        res.destroy()
        req?.destroy()
        return
      }
      if (NULL_BODY_STATUSES.has(status)) {
        settled = true
        streamClosed = true
        detachAbort()
        res.on('error', () => {})
        res.destroy()
        req?.destroy()
        resolve(new Response(null, { status, headers: responseHeaders }))
        return
      }
      const contentEncoding = responseHeaders.get('content-encoding')?.trim().toLowerCase()
      if (contentEncoding && contentEncoding !== 'identity') {
        finishReject(new Error(`Unsupported icon content-encoding: ${contentEncoding}`))
        res.on('error', () => {})
        res.destroy()
        req?.destroy()
        return
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller
          res.on('end', () => {
            if (streamClosed) return
            streamClosed = true
            detachAbort()
            try {
              controller.close()
            } catch {
              // Already closed or cancelled.
            }
          })
          res.on('error', (error) => {
            closeStreamWithError(error)
          })
          res.on('aborted', () => {
            closeStreamWithError(abortError(signal))
          })
          res.on('close', () => {
            if (!streamClosed) {
              closeStreamWithError(
                signal?.aborted
                  ? abortError(signal)
                  : new Error('Response closed before completing'),
              )
            }
          })
          res.on('data', (chunk: Buffer) => {
            if (streamClosed) return
            try {
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
            } catch {
              // Stream cancelled or closed concurrently.
            }
          })
        },
        cancel() {
          if (streamClosed) return
          streamClosed = true
          detachAbort()
          res.destroy()
          req?.destroy()
        },
      })
      settled = true
      resolve(new Response(body, { status, headers: responseHeaders }))
    }

    try {
      req = isHttps
        ? https.request(requestOptions, handleResponse)
        : http.request(requestOptions, handleResponse)
    } catch (error) {
      finishReject(error)
      return
    }

    req.on('error', (error) => {
      if (!settled) {
        finishReject(error)
      } else if (!streamClosed) {
        closeStreamWithError(error)
      }
    })

    req.on('close', () => {
      if (!settled) {
        finishReject(
          signal?.aborted
            ? abortError(signal)
            : new Error('Request closed before receiving response'),
        )
      }
    })

    req.end()
  })
}

function requestViaElectronNet(
  deps: NetIconFetchDeps,
  url: string,
  init: IconFetchInit,
  allowPrivate: boolean,
  signal?: AbortSignal,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let blocked = false
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    let streamClosed = false
    let req: NetIconRequest | null = null

    const detachAbort = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }

    const finishReject = (error: unknown): void => {
      if (settled) return
      settled = true
      streamClosed = true
      detachAbort()
      reject(error)
    }

    const closeStreamWithError = (error: unknown): void => {
      if (streamClosed) return
      streamClosed = true
      detachAbort()
      try {
        streamController?.error(error)
      } catch {
        // Stream may already be errored or cancelled.
      }
    }

    const onAbort = (): void => {
      const err = abortError(signal)
      req?.abort()
      if (!settled) {
        finishReject(err)
      } else {
        closeStreamWithError(err)
      }
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      req = deps.request({
        method: 'GET',
        url,
        session: deps.session,
        credentials: init.credentials ?? 'omit',
        cache: init.cache ?? 'force-cache',
        redirect: 'manual',
      })
    } catch (error) {
      finishReject(error)
      return
    }

    const activeReq = req

    activeReq.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled || signal?.aborted) {
        activeReq.abort()
        return
      }
      if (!allowPrivate) {
        // Never follow public redirects synchronously inside Electron `net.request`: return the
        // 3xx hop so `SiteIcons.fetchIcon` validates the target host and re-runs proxy + DNS/IP
        // pinning guards on every hop. Fail closed unless the caller opted into `redirect: 'manual'`.
        if (
          init.redirect === 'manual' &&
          REDIRECT_STATUSES.has(statusCode) &&
          typeof redirectUrl === 'string' &&
          redirectUrl.length > 0 &&
          !HEADER_CONTROL_RE.test(redirectUrl)
        ) {
          const headers = toHeaders(responseHeaders ?? {})
          try {
            headers.set('location', redirectUrl)
          } catch {
            blocked = true
            activeReq.abort()
            finishReject(new RedirectBlockedError())
            return
          }
          settled = true
          streamClosed = true
          detachAbort()
          activeReq.abort()
          resolve(new Response(null, { status: statusCode, headers }))
          return
        }
        blocked = true
        activeReq.abort()
        finishReject(new RedirectBlockedError())
        return
      }
      // Fail closed: follow local redirects only when the synchronous guard explicitly allows them.
      let allowed = false
      try {
        allowed = typeof init.onRedirect === 'function' && init.onRedirect(redirectUrl) === true
      } catch {
        // Keep allowed = false if the redirect guard throws.
      }
      if (allowed) {
        activeReq.followRedirect()
        return
      }
      blocked = true
      activeReq.abort()
      finishReject(new RedirectBlockedError())
    })

    activeReq.on('response', (res) => {
      if (settled) return
      const status = res.statusCode
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        activeReq.abort()
        finishReject(new Error(`Invalid HTTP status code: ${String(status)}`))
        return
      }
      const headers = toHeaders(res.headers)
      if (NULL_BODY_STATUSES.has(status)) {
        settled = true
        streamClosed = true
        detachAbort()
        res.on('error', () => {})
        resolve(new Response(null, { status, headers }))
        return
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller
          // Attach 'end' before 'data' as required by Electron's IncomingMessage contract.
          res.on('end', () => {
            if (streamClosed) return
            streamClosed = true
            detachAbort()
            try {
              controller.close()
            } catch {
              // Already closed or cancelled.
            }
          })
          res.on('error', (error) => {
            closeStreamWithError(error)
          })
          res.on('aborted', () => {
            closeStreamWithError(abortError(signal))
          })
          res.on('data', (chunk) => {
            if (streamClosed) return
            try {
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
            } catch {
              // Stream cancelled or closed concurrently.
            }
          })
        },
        cancel() {
          if (streamClosed) return
          streamClosed = true
          detachAbort()
          activeReq.abort()
        },
      })
      settled = true
      resolve(new Response(body, { status, headers }))
    })

    // Keep an 'error' listener attached for the request's full lifetime so post-abort errors
    // from Chromium's SimpleURLLoader never become unhandled EventEmitter exceptions.
    activeReq.on('error', (error) => {
      if (!settled) {
        finishReject(blocked ? new RedirectBlockedError() : error)
      } else if (!streamClosed) {
        closeStreamWithError(error)
      }
    })

    activeReq.on('abort', () => {
      if (!settled) {
        finishReject(blocked ? new RedirectBlockedError() : abortError(signal))
      }
    })

    activeReq.on('close', () => {
      if (!settled) {
        finishReject(
          blocked
            ? new RedirectBlockedError()
            : signal?.aborted
              ? abortError(signal)
              : new Error('Request closed before receiving response'),
        )
      } else if (!streamClosed) {
        closeStreamWithError(abortError(signal))
      }
    })

    try {
      activeReq.end()
    } catch (error) {
      finishReject(error)
    }
  })
}

/**
 * Adapts icon loading into an SSRF-hardened `IconFetch`:
 * - Public-page direct fetches pin DNS resolution through `createPublicIconLookup` on `node:http`
 *   / `node:https`, blocking private/internal DNS suffixes, private IP answers, and DNS rebinding.
 * - Public-page proxied fetches enforce the private-hostname policy plus a pre-dispatch local DNS
 *   check before delegating to Electron `net.request`, returning 3xx hops manually so every
 *   redirect target re-runs proxy and DNS guards.
 * - Local/private-page fetches (`allowPrivate: true`) use Electron `net.request` on the browser
 *   session with synchronous `init.onRedirect` validation.
 */
export function createNetIconFetch(deps: NetIconFetchDeps): IconFetch {
  const resolveDns = deps.lookup ?? dns.lookup
  const publicLookup = createPublicIconLookup(resolveDns)
  const directFetch = deps.directRequest ?? defaultDirectIconRequest

  return async (url, init) => {
    const signal = init.signal ?? undefined
    if (signal?.aborted) throw abortError(signal)

    const allowPrivate = init.allowPrivate === true
    const parsedUrl = URL.parse(url)
    if (
      parsedUrl === null ||
      (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
      (!allowPrivate && !isPublicIconTarget(parsedUrl))
    ) {
      throw new IconTargetBlockedError(url)
    }

    if (deps.beforeRequest) await deps.beforeRequest()
    if (signal?.aborted) throw abortError(signal)

    if (!allowPrivate) {
      const proxied = await isSessionProxied(deps.session, parsedUrl.href)
      if (signal?.aborted) throw abortError(signal)

      if (!proxied) {
        return directFetch(parsedUrl, { lookup: publicLookup, signal, redirect: init.redirect })
      }

      await rejectLocallyPrivateDns(parsedUrl.hostname, resolveDns, signal)
      if (signal?.aborted) throw abortError(signal)
    }

    return requestViaElectronNet(deps, parsedUrl.href, init, allowPrivate, signal)
  }
}

interface Site {
  icon: string | null
  /** The address the icon came from, so a page naming it again does not load it again. */
  source: string | null
}

/** The wait before a link's icon is asked for again after `failures` failed loads in a row. */
function retryDelay(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(failures - 1, 0), RETRY_MAX_MS)
}

/** A site's icon loads: the one in flight and the one waiting for the gap to pass. */
interface Loading {
  /** When the last load started. */
  started: number
  current: { source: string; controller: AbortController } | null
  /** The latest address named within the gap, loaded once it has passed. */
  waiting: string | null
  timer: ReturnType<typeof setTimeout> | null
}

export interface SiteIconsDeps {
  /** Loads through the browser's partition, with its cache. */
  fetch: IconFetch
  changed(event: SiteIconEvent): void
}

/**
 * Whether a page's origin is on this computer or a private/local network.
 * Special-use non-LAN origins (such as `.onion`, `.invalid`, or multicast IPs) and invalid hosts
 * return `false` so they are never elevated to local trust.
 */
function isPrivatePageOrigin(url: URL): boolean {
  const { kind } = classifyHost(url.hostname)
  return (
    kind === 'loopback' ||
    kind === 'unspecified' ||
    kind === 'private-lan' ||
    kind === 'link-local' ||
    kind === 'cgnat' ||
    kind === 'private-hostname'
  )
}

/** Whether a favicon or redirect target URL is allowed for a non-local page (fail-closed). */
function isPublicIconTarget(url: URL): boolean {
  const classified = classifyHost(url.hostname)
  if (classified.hasZone || classified.nonStandardIpv4Embedding) return false
  return classified.kind === 'public' || classified.kind === 'hostname'
}

/** Resolves and validates a 3xx redirect `Location` header against the SSRF boundary. */
function resolveRedirectUrl(
  currentUrl: string,
  location: string,
  allowPrivate: boolean,
): string | null {
  const trimmed = location.trim()
  if (trimmed.length === 0 || HEADER_CONTROL_RE.test(trimmed)) return null
  const next = URL.parse(trimmed, currentUrl)
  if (next === null) return null
  if (next.protocol !== 'http:' && next.protocol !== 'https:') return null
  if (!allowPrivate && !isPublicIconTarget(next)) return null
  return next.href
}

/**
 * The icon a page names that may be kept: its first http(s) or `data:` one. A page on the
 * internet cannot make main load from this computer or a private network.
 */
export function pickFavicon(favicons: readonly unknown[], pageUrl: string): string | null {
  const page = URL.parse(pageUrl)
  const local = page !== null && isPrivatePageOrigin(page)
  for (const favicon of favicons) {
    if (typeof favicon !== 'string') continue
    const url = URL.parse(favicon)
    if (url?.protocol === 'data:') return favicon
    if (url?.protocol !== 'http:' && url?.protocol !== 'https:') continue
    if (local || isPublicIconTarget(url)) return favicon
  }
  return null
}

function serviceIconUrl(domain: string): string {
  const query = new URLSearchParams({ domain, sz: String(SERVICE_ICON_SIZE) })
  return `https://www.google.com/s2/favicons?${query}`
}

/**
 * The addresses of Google's favicon service to try for a link's site, in order: its full host,
 * then its registrable domain when the host is a subdomain of it. Only names under a public
 * suffix, so an address, an intranet name or a link's path never reaches Google; empty for
 * anything else.
 */
export function linkIconUrls(url: string): string[] {
  const site = URL.parse(url)
  if (site === null) return []
  if (site.protocol !== 'http:' && site.protocol !== 'https:') return []
  if (site.username !== '' || site.password !== '') return []
  const host = site.hostname.replace(/\.$/, '')
  const name = parse(host)
  if (name.isIp !== false || name.domain === null || name.isIcann !== true) return []
  const urls = [serviceIconUrl(host)]
  if (name.domain !== host) urls.push(serviceIconUrl(name.domain))
  return urls
}

/**
 * The primary address of Google's favicon service for a link's site: only its host, and only a
 * name under a public suffix, so an address, an intranet name or a link's path never reaches
 * Google. Null for anything else.
 */
export function linkIconUrl(url: string): string | null {
  return linkIconUrls(url)[0] ?? null
}

/** A `data:` icon as it is kept: an image type, base64, and small enough; null otherwise. */
export function dataIcon(url: string): string | null {
  if (url.length > MAX_DATA_URL_LENGTH) return null
  const match = /^data:([^,]*),(.*)$/s.exec(url)
  if (!match) return null
  const [type = '', ...params] = match[1]!.split(';').map((part) => part.trim().toLowerCase())
  if (!IMAGE_TYPE.test(type)) return null
  let bytes: Buffer
  if (params.includes('base64')) {
    const text = match[2]!.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null
    bytes = Buffer.from(text, 'base64')
  } else {
    try {
      bytes = Buffer.from(decodeURIComponent(match[2]!), 'utf8')
    } catch {
      return null
    }
  }
  return iconOf(type, bytes)
}

function iconOf(type: string, bytes: Buffer): string | null {
  if (bytes.length === 0 || bytes.length > MAX_ICON_BYTES) return null
  return `data:${type};base64,${bytes.toString('base64')}`
}

/** `state/site-icons.json`, oldest first, with anything unfit left out. */
export function parseSiteIcons(raw: unknown): Map<string, Site> {
  const sites = new Map<string, Site>()
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return sites
  const list = (raw as Record<string, unknown>).sites
  if (!Array.isArray(list)) return sites
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue
    const { origin, icon, source } = entry as Record<string, unknown>
    if (typeof origin !== 'string' || originOf(origin) !== origin) continue
    const kept =
      typeof icon === 'string' &&
      STORED_ICON.test(icon) &&
      icon.length <= Math.ceil(MAX_ICON_BYTES / 3) * 4 + 64
    sites.delete(origin)
    sites.set(origin, {
      icon: kept ? icon : null,
      source: kept && typeof source === 'string' ? source : null,
    })
  }
  while (sites.size > MAX_SITES) sites.delete(sites.keys().next().value!)
  return sites
}

export class SiteIcons {
  private sites = new Map<string, Site>()
  /** Icons loaded for a link's site that the site was never opened for, by origin. */
  private readonly linked = new Map<string, string>()
  /** Icons loaded from Google's favicon service, by service URL, so subdomains share a fallback. */
  private readonly fetched = new Map<string, string>()
  private readonly loading = new Map<string, Loading>()
  /** Sites a link's icon is being loaded for. */
  private readonly asking = new Set<string>()
  /** In-flight favicon-service loads, by service URL, so concurrent fallbacks share one request. */
  private readonly fetching = new Map<string, Promise<string | null>>()
  /** Favicon-service URLs whose last load failed: when, and how many in a row. */
  private readonly failed = new Map<string, { at: number; count: number }>()
  /** Incremented on `clear()` so in-flight link loads do not write back after a clear. */
  private generation = 0
  private fileRead = false
  /** What was asked before the file was read, done in order once it is. */
  private readonly queued: (() => void)[] = []
  private readonly writer: JsonFileWriter
  /** Settles once the file is read. */
  readonly ready: Promise<void>

  private constructor(
    path: string,
    private readonly deps: SiteIconsDeps,
  ) {
    this.writer = new JsonFileWriter(path, log, WRITE_DELAY_MS)
    this.ready = this.readFile(path)
  }

  /**
   * Starts reading the file leniently: what does not fit is left out, and the file is never moved
   * aside. Until it is read, changes wait for it and `all` answers once it is.
   */
  static open(userDataPath: string, deps: SiteIconsDeps): SiteIcons {
    return new SiteIcons(join(userDataPath, 'state', 'site-icons.json'), deps)
  }

  /** Every recorded site's icon by its origin; null for a site opened without one. */
  async all(): Promise<SiteIconMap> {
    await this.ready
    const icons: SiteIconMap = {}
    for (const [origin, site] of this.sites) icons[origin] = site.icon
    return icons
  }

  /** A session's page opened `pageUrl`. */
  visited(pageUrl: string): void {
    this.whenRead(() => this.record(pageUrl))
  }

  /**
   * The page at `pageUrl` named its icons; the first fit one is loaded and kept for its origin.
   * A site starts at most one load per `LOAD_GAP_MS`, a `data:` icon's included, as a page that
   * draws its icon on a canvas names a new one each frame; what its page names in between waits,
   * and only the latest of it loads.
   */
  async favicons(pageUrl: string, favicons: readonly unknown[]): Promise<void> {
    const origin = originOf(pageUrl)
    const source = pickFavicon(favicons, pageUrl)
    if (origin === null || source === null) return
    if (!this.fileRead) await this.ready
    if (!this.sites.has(origin)) this.record(pageUrl)
    await this.request(origin, source)
  }

  /**
   * A link in a reply has no icon for its site: loads it from Google's favicon service, trying
   * the full host first and its registrable domain next when the full host has no icon, and sends
   * it again to a window that asks later, without counting the site as opened, which the
   * first-visit confirmation reads. A loaded icon is never loaded again; a failed source, such as
   * the service answering a host it has no icon for with a 404, is tried again once `retryDelay`
   * has passed. Only the hosts `linkIconUrls` allows.
   */
  async link(url: string): Promise<void> {
    const sources = linkIconUrls(url)
    const origin = originOf(url)
    if (sources.length === 0 || origin === null || this.sites.get(origin)?.icon) return
    const linked = this.linked.get(origin)
    // A window that was reloaded or opened since has lost the icon sent before, so it is sent again.
    if (linked !== undefined) {
      this.deps.changed({ kind: 'link', origin, icon: linked })
      return
    }
    if (this.asking.has(origin)) return
    const gen = this.generation
    this.asking.add(origin)
    let icon: string | null = null
    try {
      for (const source of sources) {
        icon = await this.fetchLinkSource(source, gen)
        if (icon !== null || this.generation !== gen) break
      }
    } finally {
      if (this.generation === gen) this.asking.delete(origin)
    }
    if (icon === null || this.generation !== gen) return
    this.linked.set(origin, icon)
    this.deps.changed({ kind: 'link', origin, icon })
  }

  /** Forgets every site, with the browser's other data, and writes that at once. */
  async clear(): Promise<void> {
    this.whenRead(() => {
      this.generation++
      for (const loading of this.loading.values()) stop(loading)
      this.loading.clear()
      this.asking.clear()
      this.fetching.clear()
      this.linked.clear()
      this.fetched.clear()
      this.failed.clear()
      this.sites.clear()
      this.deps.changed({ kind: 'cleared' })
      this.save()
    })
    await this.flush()
  }

  async flush(options?: JsonFileFlushOptions): Promise<void> {
    await this.ready
    await this.writer.flush(options)
  }

  private async readFile(path: string): Promise<void> {
    try {
      const read = await readJsonFile(path)
      if (read.kind === 'ok') this.sites = parseSiteIcons(read.value)
      else if (read.kind === 'unreadable')
        log.warn(`Could not read site-icons.json: ${read.reason}`)
      else if (read.kind === 'failed')
        holdUnread(path, read.reason, {
          writer: this.writer,
          log,
          take: (value) => {
            this.sites = parseSiteIcons(value)
          },
        })
    } finally {
      this.fileRead = true
      for (const run of this.queued.splice(0)) run()
    }
  }

  private whenRead(run: () => void): void {
    if (this.fileRead) run()
    else this.queued.push(run)
  }

  private loadingOf(origin: string): Loading {
    let loading = this.loading.get(origin)
    if (!loading) {
      loading = { started: -Infinity, current: null, waiting: null, timer: null }
      this.loading.set(origin, loading)
    }
    return loading
  }

  private record(pageUrl: string): void {
    const origin = originOf(pageUrl)
    if (origin === null) return
    const site = this.sites.get(origin)
    this.sites.delete(origin)
    this.sites.set(origin, site ?? { icon: null, source: null })
    if (!site) this.deps.changed({ kind: 'set', origin, icon: null })
    while (this.sites.size > MAX_SITES) {
      const oldest = this.sites.keys().next().value!
      this.sites.delete(oldest)
      const loading = this.loading.get(oldest)
      if (loading) stop(loading)
      this.loading.delete(oldest)
      this.deps.changed({ kind: 'removed', origin: oldest })
    }
    this.save()
  }

  /** Starts `source`'s load, or holds it to the site's gap and loads the latest one asked. */
  private request(origin: string, source: string): Promise<void> | void {
    const loading = this.loadingOf(origin)
    if (this.sites.get(origin)?.source === source) {
      stop(loading)
    } else if (loading.current?.source === source) {
      unwait(loading)
    } else {
      const wait = loading.started + LOAD_GAP_MS - Date.now()
      if (wait <= 0) return this.load(origin, loading, source)
      loading.waiting = source
      loading.timer ??= setTimeout(() => {
        const next = loading.waiting
        unwait(loading)
        if (next !== null && this.sites.get(origin)?.source !== next) {
          void this.load(origin, loading, next)
        }
      }, wait)
    }
  }

  /** Loads `source` for the site, stopping the load in flight. */
  private async load(origin: string, loading: Loading, source: string): Promise<void> {
    loading.current?.controller.abort()
    loading.started = Date.now()
    if (source.startsWith('data:')) {
      loading.current = null
      this.keep(origin, source, dataIcon(source))
      return
    }
    const current = { source, controller: new AbortController() }
    loading.current = current
    const originUrl = URL.parse(origin)
    const allowPrivate = originUrl !== null && isPrivatePageOrigin(originUrl)
    const icon = await this.fetchIcon(source, current.controller.signal, allowPrivate)
    if (loading.current !== current) return
    loading.current = null
    this.keep(origin, source, icon)
  }

  private keep(origin: string, source: string, icon: string | null): void {
    const site = this.sites.get(origin)
    if (!icon || !site) return
    site.source = source
    if (site.icon === icon) return
    site.icon = icon
    this.deps.changed({ kind: 'set', origin, icon })
    this.save()
  }

  /**
   * Loads one favicon-service URL for `link`, reusing a fetched icon, deduplicating concurrent
   * requests for the same source and respecting per-source failure backoff.
   */
  private async fetchLinkSource(source: string, gen: number): Promise<string | null> {
    const cached = this.fetched.get(source)
    if (cached !== undefined) return cached
    const pending = this.fetching.get(source)
    if (pending !== undefined) return pending
    const failure = this.failed.get(source)
    if (failure && Date.now() - failure.at < retryDelay(failure.count)) return null
    const load = (async () => {
      const icon = await this.fetchIcon(source, new AbortController().signal, false)
      if (this.generation !== gen) return null
      if (icon === null) {
        this.failed.set(source, { at: Date.now(), count: (failure?.count ?? 0) + 1 })
        return null
      }
      this.failed.delete(source)
      this.fetched.set(source, icon)
      return icon
    })()
    this.fetching.set(source, load)
    try {
      return await load
    } finally {
      if (this.fetching.get(source) === load) this.fetching.delete(source)
    }
  }

  private async fetchIcon(
    url: string,
    signal: AbortSignal,
    allowPrivate: boolean,
  ): Promise<string | null> {
    const initial = URL.parse(url)
    if (
      initial === null ||
      (initial.protocol !== 'http:' && initial.protocol !== 'https:') ||
      (!allowPrivate && !isPublicIconTarget(initial))
    ) {
      return null
    }
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    let currentUrl = initial.href
    const visited = new Set<string>([currentUrl])
    let redirects = 0
    let redirectBlocked = false

    const allowRedirect = (location: string): string | null => {
      if (requestSignal.aborted || redirects >= MAX_ICON_REDIRECTS) {
        redirectBlocked = true
        return null
      }
      const nextUrl = resolveRedirectUrl(currentUrl, location, allowPrivate)
      if (nextUrl === null || visited.has(nextUrl)) {
        redirectBlocked = true
        return null
      }
      redirects += 1
      visited.add(nextUrl)
      currentUrl = nextUrl
      return nextUrl
    }

    try {
      let response: Response | null = null
      for (;;) {
        if (requestSignal.aborted) return null
        // Validate every 3xx hop against the SSRF guard: across manual 3xx `Response` hops for
        // public pages (re-running proxy and DNS/IP-pinning guards on each hop), or synchronously
        // via `onRedirect` for local/private pages on Electron `net.request`.
        const hop = await this.deps.fetch(currentUrl, {
          // A page names any address as its icon; cookies would make that a signed-in request.
          credentials: 'omit',
          cache: 'force-cache',
          redirect: 'manual',
          signal: requestSignal,
          allowPrivate,
          ...(allowPrivate
            ? { onRedirect: (redirectUrl) => allowRedirect(redirectUrl) !== null }
            : {}),
        })
        if (!REDIRECT_STATUSES.has(hop.status)) {
          response = hop
          break
        }
        const location = hop.headers.get('location')
        void hop.body?.cancel()
        if (location === null) return null
        const nextUrl = allowRedirect(location)
        if (nextUrl === null) return null
      }
      const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
      if (!response.ok || !IMAGE_TYPE.test(type)) {
        void response.body?.cancel()
        return null
      }
      const bytes = await readBody(response, MAX_ICON_BYTES)
      return bytes ? iconOf(type, bytes) : null
    } catch (error) {
      if (
        !signal.aborted &&
        !redirectBlocked &&
        !(error instanceof RedirectBlockedError) &&
        !(error instanceof IconTargetBlockedError)
      ) {
        log.info(`Could not load a site's icon: ${describeError(error)}`)
      }
      return null
    }
  }

  private save(): void {
    const sites = [...this.sites].map(([origin, { icon, source }]) => ({ origin, icon, source }))
    this.writer.schedule({ version: 1, sites })
  }
}

function unwait(loading: Loading): void {
  if (loading.timer) clearTimeout(loading.timer)
  loading.timer = null
  loading.waiting = null
}

/** Stops the load in flight and the one waiting; the gap still counts from the last start. */
function stop(loading: Loading): void {
  unwait(loading)
  loading.current?.controller.abort()
  loading.current = null
}
