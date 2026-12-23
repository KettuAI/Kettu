// One http request for a plugin, answered as soon as its headers are here, with the body still to
// be read. Every way a script reaches an address over http goes through it, so the rule on where a
// connection may end up is in one place: unless the user typed the address themselves, a name that
// resolves to this computer or a private network is refused at the lookup of the connection itself,
// which leaves nothing for a second DNS answer to change.

import http from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { classifyHost } from '@shared/network-host'
import type { Platform } from '@shared/platform'
import type { Env } from '../find-command'
import {
  createProxyAgent,
  resolveProxyForUrl,
  type ResolvedProxy,
  type SystemProxyResolver,
} from '../proxy-resolve'
import {
  formatPluginNetworkError,
  isPublicClassifiedHost,
  isTimeoutError,
  publicLookup,
} from './public-address'

export interface HttpsTransportOptions {
  /** Reads the agents' environment (Settings › Advanced proxy or shell env) at each request. */
  env?: () => Env
  /** Resolves the OS system proxy when no env or custom proxy applies. */
  resolveSystemProxy?: SystemProxyResolver
  platform?: Platform
  /** Overrides direct DNS resolution; `publicLookup()` by default. */
  lookup?: LookupFunction
  /** Extra CA certificates for TLS verification (used in tests with a local HTTPS server). */
  ca?: string | Buffer | Array<string | Buffer>
  /** Also allow plain `http:` requests (still enforcing public DNS/IP checks). */
  allowHttp?: boolean
}

export interface HttpOpenRequest {
  url: URL
  method: string
  headers: Record<string, string>
  /** Sent whole; `parts` leaves the request open, for the caller to write and end. */
  body: string | Uint8Array | null | 'parts'
  /** The user typed this origin, so it may be on this computer or a private network. */
  custom: boolean
  /** Ends the request, and the reading of its answer. */
  signal: AbortSignal
}

export interface HttpAnswer {
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  /** The body, which nothing has read from yet. */
  stream: http.IncomingMessage
}

export interface HttpExchange {
  /** The request; with a body in `parts`, what the caller writes to and ends. */
  outgoing: http.ClientRequest
  /** Settles once the headers of the answer are here. */
  answer: Promise<HttpAnswer>
  /** An error of the connection as the plugin is told it, without credentials. */
  explain(error: unknown): Error
}

/** Sends one request, following no redirect. */
export type HttpOpener = (request: HttpOpenRequest) => Promise<HttpExchange>

function joinedHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value
  }
  return headers
}

async function proxyFor(
  url: URL,
  options: HttpsTransportOptions,
  platform: Platform,
): Promise<ResolvedProxy> {
  if (!options.env && !options.resolveSystemProxy) return { url: null, source: 'direct' }
  return resolveProxyForUrl(url, options.env?.() ?? {}, platform, options.resolveSystemProxy)
}

/**
 * Opens requests through the agents' proxy or the system's when one applies, and directly
 * otherwise. An address that is not `custom` is reached only where it is public: literals and
 * reserved names are refused before anything is sent, and a direct connection only ever uses the
 * public addresses its own lookup gives. A proxy resolves the name itself.
 */
export function createHttpOpener(options: HttpsTransportOptions = {}): HttpOpener {
  const platform = options.platform ?? (process.platform as Platform)
  const lookup = options.lookup ?? publicLookup()
  return async (request) => {
    const { url, custom, signal } = request
    const isHttps = url.protocol === 'https:'
    if (!isHttps && !(url.protocol === 'http:' && (custom || options.allowHttp === true))) {
      throw new Error(`Protocol ${url.protocol} is not allowed`)
    }
    const host = classifyHost(url.hostname)
    const refused = (): Error =>
      new Error(`${url.hostname} is on this computer or a private network`)
    // Node.js skips `lookup` for an IP literal, and a name reserved for private use never belongs
    // to a public server whatever the proxy says. A loopback name is left to the lookup.
    const literal = host.canonicalIp !== null || host.kind !== 'loopback'
    if (!custom && literal && !isPublicClassifiedHost(host)) throw refused()
    const told = (error: unknown, proxy: ResolvedProxy): Error => {
      const cause = signal.aborted ? signal.reason : error
      if (signal.aborted && !isTimeoutError(cause)) {
        return cause instanceof Error ? cause : new Error(String(cause))
      }
      return formatPluginNetworkError(cause, url, proxy)
    }
    if (signal.aborted) throw told(null, { url: null, source: 'direct' })
    const proxy = await proxyFor(url, options, platform)
    if (!custom && proxy.url && !isPublicClassifiedHost(host)) throw refused()
    if (signal.aborted) throw told(null, proxy)

    const trust = options.ca !== undefined ? { ca: options.ca } : {}
    const agent = proxy.url ? createProxyAgent(proxy.url, isHttps, trust) : false
    const outgoing = (isHttps ? https : http).request(url, {
      method: request.method,
      headers: request.headers,
      agent,
      signal,
      ...(agent || custom ? {} : { lookup }),
      ...(isHttps ? trust : {}),
    })
    const answer = new Promise<HttpAnswer>((resolve, reject) => {
      outgoing.on('response', (stream) => {
        // Whoever reads it listens too; an answer nobody reads must not bring the host down.
        stream.on('error', () => {})
        const headers = joinedHeaders(stream.headers)
        resolve({ status: stream.statusCode ?? 0, headers, stream })
      })
      outgoing.on('error', (error) => reject(told(error, proxy)))
      // A request whose proxy has not let it through yet has no socket to be closed with.
      const onAbort = (): void => {
        if (agent) agent.destroy()
        reject(told(null, proxy))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      outgoing.on('close', () => {
        signal.removeEventListener('abort', onAbort)
        if (agent) agent.destroy()
        reject(told(new Error('The connection closed before it answered'), proxy))
      })
    })
    // One still being written has nobody waiting for its answer yet.
    answer.catch(() => {})
    if (request.body !== 'parts') outgoing.end(request.body ?? undefined)
    return { outgoing, answer, explain: (error) => told(error, proxy) }
  }
}

export class ResponseTooLarge extends Error {
  constructor(maxBytes: number) {
    super(`The response is larger than ${Math.ceil(maxBytes / 1024)} KB`)
  }
}

export interface ReadWholeOptions {
  maxBytes: number
  /** Gives the first `maxBytes` of a larger body instead of failing. */
  truncate?: boolean
}

/** Reads an answer to its end, or fails once it is larger than it may be. */
export async function readWhole(
  exchange: HttpExchange,
  options: ReadWholeOptions,
): Promise<{ body: Buffer; truncated: boolean }> {
  const { stream, headers } = await exchange.answer
  const { maxBytes, truncate } = options
  const tooLarge = (): Error => {
    stream.destroy()
    return new ResponseTooLarge(maxBytes)
  }
  if (!truncate && Number(headers['content-length']) > maxBytes) throw tooLarge()
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= maxBytes) {
        chunks.push(chunk)
        return
      }
      if (!truncate) return reject(tooLarge())
      chunks.push(chunk)
      stream.destroy()
      resolve({ body: Buffer.concat(chunks).subarray(0, maxBytes), truncated: true })
    })
    stream.on('end', () => resolve({ body: Buffer.concat(chunks), truncated: false }))
    stream.on('error', (error) => reject(exchange.explain(error)))
    stream.on('close', () => reject(exchange.explain(new Error('The connection was cut off'))))
  })
}
