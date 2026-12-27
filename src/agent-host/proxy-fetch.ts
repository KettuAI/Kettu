// The host's requests to the internet, through the proxy npm and git take: the custom one from
// Settings › Advanced, else the agents' proxy variables, else the OS system proxy when available.
// The platform's fetch reads no proxy, and setting the process's proxy would send the host's
// requests to this computer there too, so a proxied request goes through `node:http` with a proxy
// agent of its own (HTTP, HTTPS, or SOCKS5).

import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { pipeline, Readable, type Transform } from 'node:stream'
import zlib from 'node:zlib'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from './find-command'
import {
  createProxyAgent,
  isLoopbackHost,
  normalizeProxyUrl,
  redactCredentialsInText,
  resolveProxyForUrl,
  type ResolvedProxy,
  type SystemProxyResolver,
} from './proxy-resolve'
import { noteRoute, onRoute } from './request-route'

export type Fetch = typeof fetch

export interface ProxyFetchOptions {
  /** Optional OS system proxy resolver used when no env/custom proxy applies. */
  resolveSystemProxy?: SystemProxyResolver
  /** Optional DNS lookup function applied to direct (non-proxied) connections. */
  lookup?: LookupFunction
  /** Optional per-hop DNS lookup selector applied to direct (non-proxied) redirected hops. */
  redirectLookup?: (url: URL, initial: URL) => LookupFunction | undefined
  /** Optional validator called on each followed redirect target before dispatching the next hop. */
  validateRedirect?: (url: URL, from: URL, initial: URL) => void | Promise<void>
}

interface ProxyFetchConfig {
  env: () => Env | undefined
  platform: Platform
  options: ProxyFetchOptions
}

const proxyFetchConfigs = new WeakMap<Fetch, ProxyFetchConfig>()

const MAX_REDIRECTS = 20
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const NULL_BODY = new Set([101, 103, 204, 205, 304])
// What the platform's fetch sends when the caller sets none.
const DEFAULT_HEADERS: Record<string, string> = {
  accept: '*/*',
  'accept-language': '*',
  'sec-fetch-mode': 'cors',
  'user-agent': 'node',
  'accept-encoding': 'gzip, deflate',
}
// Standard non-secret headers that may survive a cross-origin redirect. Everything else --
// including Authorization, Cookie, Host, and custom secret headers such as X-API-Key -- is
// stripped whenever a redirect changes origin.
const CROSS_ORIGIN_SAFE_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'range',
  'sec-fetch-mode',
  'user-agent',
])
const BODY_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
]

/**
 * Removes all origin-bound headers (credentials, cookies, Host, and custom headers such as
 * X-API-Key) before following a redirect to a different origin.
 */
export function stripCrossOriginHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (!CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) headers.delete(name)
  }
}

function hasOriginBoundHeaders(input: Parameters<Fetch>[0], init?: RequestInit): boolean {
  const hasUnsafe = (headers: RequestInit['headers'] | undefined): boolean => {
    if (!headers) return false
    for (const name of new Headers(headers).keys()) {
      if (!CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) return true
    }
    return false
  }
  if (input instanceof Request && hasUnsafe(input.headers)) return true
  return hasUnsafe(init?.headers)
}

/** Whether a URL's host is this computer, which a request never reaches through a proxy. */
export function isLoopback(hostname: string): boolean {
  return isLoopbackHost(hostname)
}

function variable(env: Env | undefined, name: string, platform: Platform): string | undefined {
  if (!env) return undefined
  const value = getEnv(env, name, platform)?.trim() || getEnv(env, name.toLowerCase(), platform)
  return value?.trim() || undefined
}

/**
 * The proxy variables a request to `url` hands Node.js's proxy agent, which also applies
 * NO_PROXY; null when it goes out without one: to this computer, or with no proxy for its scheme.
 */
export function proxyEnvFor(url: URL, env: Env | undefined, platform: Platform): Env | null {
  if (!env) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (isLoopback(url.hostname)) return null
  const name = url.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY'
  const raw = variable(env, name, platform) ?? variable(env, 'ALL_PROXY', platform)
  if (!raw) return null
  const proxy = normalizeProxyUrl(raw)
  if (!proxy) return null
  const noProxy = variable(env, 'NO_PROXY', platform)
  return { [name]: proxy, ...(noProxy ? { NO_PROXY: noProxy } : {}) }
}

/**
 * A fetch through the proxy `env` (or OS system proxy) names, read at each request. A request with
 * no proxy to take goes to the platform's fetch as it is.
 */
export function proxyFetch(
  env: () => Env | undefined,
  platform: Platform = process.platform as Platform,
  options: ProxyFetchOptions = {},
): Fetch {
  const fetcher = (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const variables = env() ?? {}
    const href = input instanceof Request ? input.url : String(input)
    const url = URL.parse(href)
    if (!url) return globalThis.fetch(input, init)
    const initialProxy = await resolveProxyForUrl(
      url,
      variables,
      platform,
      options.resolveSystemProxy,
    )
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')
    if (
      !options.lookup &&
      !options.redirectLookup &&
      !options.validateRedirect &&
      !initialProxy.url &&
      (redirectMode !== 'follow' || !hasOriginBoundHeaders(input, init))
    ) {
      return onRoute(globalThis.fetch(input, init), url, null)
    }
    return send(
      new Request(input, init),
      variables,
      platform,
      initialProxy,
      options.resolveSystemProxy,
      options.lookup,
      options.redirectLookup,
      options.validateRedirect,
    )
  }) as Fetch
  proxyFetchConfigs.set(fetcher, { env, platform, options })
  return fetcher
}

/**
 * Derives a `proxyFetch` with additional redirect validation or lookup hooks while preserving the
 * original proxy environment and OS proxy resolver, or returns null if `fetchFn` was not created
 * by `proxyFetch`.
 */
export function withProxyFetchGuard(
  fetchFn: Fetch,
  extra: Pick<ProxyFetchOptions, 'lookup' | 'redirectLookup' | 'validateRedirect'>,
): Fetch | null {
  const config = proxyFetchConfigs.get(fetchFn)
  if (!config) return null
  const prevValidate = config.options.validateRedirect
  const nextValidate = extra.validateRedirect
  const validateRedirect: ProxyFetchOptions['validateRedirect'] =
    prevValidate && nextValidate
      ? async (url, from, initial) => {
          await prevValidate(url, from, initial)
          await nextValidate(url, from, initial)
        }
      : (nextValidate ?? prevValidate)
  return proxyFetch(config.env, config.platform, {
    ...config.options,
    ...(extra.lookup ? { lookup: extra.lookup } : {}),
    ...(extra.redirectLookup ? { redirectLookup: extra.redirectLookup } : {}),
    ...(validateRedirect ? { validateRedirect } : {}),
  })
}

async function send(
  request: Request,
  env: Env,
  platform: Platform,
  initialProxy: ResolvedProxy,
  resolveSystemProxy?: SystemProxyResolver,
  lookup?: LookupFunction,
  redirectLookup?: (url: URL, initial: URL) => LookupFunction | undefined,
  validateRedirect?: (url: URL, from: URL, initial: URL) => void | Promise<void>,
): Promise<Response> {
  const { signal } = request
  signal.throwIfAborted()
  let body = request.body ? Buffer.from(await request.arrayBuffer()) : null
  let method = request.method
  const headers = new Headers(request.headers)
  const initialUrl = new URL(request.url)
  let url = initialUrl
  for (let redirects = 0; ; redirects++) {
    const resolvedProxy =
      redirects === 0
        ? initialProxy
        : await resolveProxyForUrl(url, env, platform, resolveSystemProxy)
    const hopLookup = redirects === 0 ? lookup : (redirectLookup?.(url, initialUrl) ?? lookup)
    let status: number
    let location: string | undefined
    if (!resolvedProxy.url && !hopLookup) {
      const response = await onRoute(
        globalThis.fetch(url, {
          method,
          headers,
          ...(body !== null ? { body: new Uint8Array(body) } : {}),
          redirect: 'manual',
          signal,
        }),
        url,
        null,
      )
      status = response.status
      location = response.headers.get('location') ?? undefined
      if (!REDIRECTS.has(status) || location === undefined || request.redirect === 'manual') {
        if (redirects > 0) {
          Object.defineProperties(response, {
            url: { value: url.href, configurable: true },
            redirected: { value: true, configurable: true },
          })
        }
        return response
      }
      void response.body?.cancel()
    } else {
      const answer = await exchange({
        url,
        method,
        headers,
        body,
        proxyUrl: resolvedProxy.url,
        signal,
        ...(hopLookup ? { lookup: hopLookup } : {}),
      })
      status = answer.statusCode ?? 0
      location = answer.headers.location
      if (!REDIRECTS.has(status) || location === undefined || request.redirect === 'manual') {
        const response = toResponse(answer, url, redirects > 0, method, signal)
        return noteRoute(response, url, resolvedProxy.url)
      }
      discard(answer)
    }
    if (request.redirect === 'error') throw new TypeError('unexpected redirect')
    if (redirects >= MAX_REDIRECTS) throw new TypeError('redirect count exceeded')
    const next = URL.parse(location, url.href)
    if (!next || (next.protocol !== 'https:' && next.protocol !== 'http:')) {
      throw new TypeError(`The redirect to ${location.slice(0, 200)} is not an http(s) address`)
    }
    await validateRedirect?.(next, url, initialUrl)
    if (
      ((status === 301 || status === 302) && method === 'POST') ||
      (status === 303 && method !== 'GET' && method !== 'HEAD')
    ) {
      method = 'GET'
      body = null
      for (const name of BODY_HEADERS) headers.delete(name)
    }
    if (next.origin !== url.origin) stripCrossOriginHeaders(headers)
    url = next
  }
}

interface Exchange {
  url: URL
  method: string
  headers: Headers
  body: Buffer | null
  proxyUrl: string | null
  signal: AbortSignal
  lookup?: LookupFunction
}

/** One request, through the proxy its own URL takes, so a redirect can change it. */
function exchange(options: Exchange): Promise<IncomingMessage> {
  const { url, signal, proxyUrl, lookup } = options
  const isHttps = url.protocol === 'https:'
  const client = isHttps ? https : http
  const agent = proxyUrl ? createProxyAgent(proxyUrl, isHttps) : false
  const headers: Record<string, string> = { ...DEFAULT_HEADERS }
  options.headers.forEach((value, name) => {
    headers[name] = value
  })
  if (options.body) headers['content-length'] = String(options.body.length)
  return new Promise((resolve, reject) => {
    const outgoing = client.request(
      url,
      {
        method: options.method,
        headers,
        agent,
        ...(!agent && lookup ? { lookup } : {}),
      },
      (answer) => {
        signal.removeEventListener('abort', abort)
        if (agent) {
          answer.once('close', () => agent.destroy())
        }
        resolve(answer)
      },
    )
    const abort = (): void => {
      outgoing.destroy(signal.reason as Error)
      if (agent) agent.destroy()
    }
    signal.addEventListener('abort', abort, { once: true })
    outgoing.on('error', (error) => {
      signal.removeEventListener('abort', abort)
      if (agent) agent.destroy()
      if (signal.aborted) return reject(signal.reason as Error)
      // Node names the proxy in a failed tunnel's error, with the sign-in its address carries.
      error.message = redactCredentialsInText(error.message)
      if (error.stack) error.stack = redactCredentialsInText(error.stack)
      reject(noteRoute(new TypeError(error.message, { cause: error }), url, proxyUrl))
    })
    outgoing.end(options.body ?? undefined)
  })
}

function discard(answer: IncomingMessage): void {
  answer.on('error', () => {})
  answer.resume()
}

function toResponse(
  answer: IncomingMessage,
  url: URL,
  redirected: boolean,
  method: string,
  signal: AbortSignal,
): Response {
  const status = answer.statusCode ?? 0
  if (status < 200 || status > 599) {
    answer.destroy()
    throw new TypeError(`The server answered with status ${status}`)
  }
  const headers = new Headers()
  const raw = answer.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try {
      headers.append(raw[i]!, raw[i + 1]!)
    } catch {
      // A value Headers refuses, which the platform's fetch would not pass on either.
    }
  }
  let body: ReadableStream<Uint8Array> | null = null
  if (method === 'HEAD' || NULL_BODY.has(status)) discard(answer)
  else body = webBody(answer, signal)
  let response: Response
  try {
    response = new Response(body, { status, statusText: answer.statusMessage ?? '', headers })
  } catch {
    response = new Response(body, { status, headers })
  }
  Object.defineProperties(response, {
    url: { value: url.href },
    redirected: { value: redirected },
  })
  return response
}

/** The body decoded as the platform's fetch decodes it, ended with the reason of an abort. */
function webBody(answer: IncomingMessage, signal: AbortSignal): ReadableStream<Uint8Array> {
  const decoders = decodersFor(answer.headers['content-encoding'])
  // pipeline hands back its last stream, a decoder, and destroys the others with it.
  const stream: Readable =
    decoders.length === 0 ? answer : (pipeline([answer, ...decoders], () => {}) as Transform)
  const abort = (): void => {
    stream.destroy(signal.reason as Error)
  }
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  stream.once('close', () => signal.removeEventListener('abort', abort))
  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
}

/** Decoders for a body's codings, last applied first; none when one is unknown, as fetch does. */
function decodersFor(encoding: string | undefined): Transform[] {
  if (!encoding) return []
  const codings = encoding
    .toLowerCase()
    .split(',')
    .map((coding) => coding.trim())
    .filter((coding) => coding !== '' && coding !== 'identity')
    .reverse()
  const decoders: Transform[] = []
  const flush = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }
  for (const coding of codings) {
    if (coding === 'gzip' || coding === 'x-gzip') decoders.push(zlib.createGunzip(flush))
    else if (coding === 'deflate') decoders.push(zlib.createInflate(flush))
    else if (coding === 'br') {
      decoders.push(
        zlib.createBrotliDecompress({
          flush: zlib.constants.BROTLI_OPERATION_FLUSH,
          finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
        }),
      )
    } else return []
  }
  return decoders
}
