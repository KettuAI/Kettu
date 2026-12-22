// `network.fetch` and `network.download`: how a plugin's script reaches the network over http, and
// the checks and transports `network.upload` shares with them.
// They reach only the domains its `network:<domain>` permissions name, over https on the default
// port, with no redirect followed and no address on this computer or a private network, so what
// the plugin was granted is all it can reach. Direct connections filter resolved addresses
// through `publicLookup`; proxied connections honor Settings › Advanced, environment proxy
// variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`), or the OS system proxy (HTTP,
// HTTPS, or SOCKS5) while still rejecting loopback, private IP, and local/internal hosts before
// tunneling.

import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { classifyHost, isPublicIpAddress, type ClassifiedHost } from '@shared/network-host'
import type { Platform } from '@shared/platform'
import { PLUGIN_DOWNLOAD_TIMEOUT_MS } from '@shared/plugin-host'
import { PLUGIN_SYNC_LIMITS } from '@shared/plugin-sync'
import { customUrlOrigin } from '@shared/plugin-bot-channels'
import { domainCovers } from '@shared/plugins'
import type { Env } from '../find-command'
import { t } from '../i18n'
import {
  createProxyAgent,
  redactCredentialsInText,
  redactProxyUrl,
  resolveProxyForUrl,
  type ResolvedProxy,
  type SystemProxyResolver,
} from '../proxy-resolve'
import { grantedDomains, type PluginApiCall } from './call'
import { PLUGIN_FILE_MAX_BYTES, type PluginFiles } from './files'

export const FETCH_URL_CHARS = 2048
export const FETCH_REQUEST_BYTES = 256 * 1024
export const FETCH_RESPONSE_BYTES = 256 * 1024
/**
 * Expanded `network.fetch` body caps for plugins that declare `syncBackend`.
 * Adds 512 KiB of envelope headroom above `PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes` (2 MiB)
 * while staying within `PLUGIN_SYNC_MESSAGE_LIMIT_CHARS` (3 MiB) after `hostCall` JSON framing.
 */
export const FETCH_SYNC_REQUEST_BYTES = PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes + 512 * 1024
export const FETCH_SYNC_RESPONSE_BYTES = PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes + 512 * 1024
export const FETCH_TIMEOUT_MS = 20_000
export const FETCH_MIN_TIMEOUT_MS = 1_000
export const FETCH_MAX_TIMEOUT_MS = 60_000
// What a failed download hands back of its body, enough for a platform's error message.
const DOWNLOAD_ERROR_BODY_BYTES = 4096
const MAX_HEADERS = 50
// 允许常规 REST 方法以及 WebDAV 目录与属性查询方法（MKCOL / PROPFIND）。
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'MKCOL', 'PROPFIND'] as const
const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/
// The connection's own fields, which the transport sets.
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'expect',
  'proxy-authorization',
  'proxy-connection',
])
// As the manifest writes a domain: lowercase labels and a letters-only last one.
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

const DIRECT_UNREACHABLE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
])

export interface HttpRequest {
  url: URL
  method: string
  headers: Record<string, string>
  body: string | Uint8Array | null
  /** Optional response body cap in bytes; defaults to `FETCH_RESPONSE_BYTES`. */
  maxResponseBytes?: number
  signal: AbortSignal
}

export interface HttpResponse {
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  /** The body as UTF-8 text. */
  body: string
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>

export interface BinaryHttpRequest {
  url: URL
  headers: Record<string, string>
  maxBytes: number
  /** When true, resolves with the first `maxBytes` prefix instead of rejecting larger responses. */
  truncate?: boolean
  signal: AbortSignal
}

export interface BinaryHttpResponse {
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  body: Buffer
  truncated?: boolean
}

export type BinaryHttpTransport = (request: BinaryHttpRequest) => Promise<BinaryHttpResponse>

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

// 198.18/15 stays public in `isPublicIpAddress`: proxy tools in fake-IP mode answer every name
// from it and route what follows, so blocking it would cut off every user of one.
/** Whether an address is outside this computer and its private networks, so a plugin may reach it. */
export function isPublicAddress(address: string): boolean {
  return isIP(address) !== 0 && isPublicIpAddress(address)
}

function isPublicClassifiedHost(classified: ClassifiedHost): boolean {
  if (classified.hasZone || classified.nonStandardIpv4Embedding) return false
  return classified.kind === 'public' || classified.kind === 'hostname'
}

/**
 * Whether a host name itself may be reached by a plugin or public fetch: neither a loopback,
 * private, or special-use IP literal nor a reserved, local, or internal DNS name (such as
 * `.test`, `.local`, `.internal`, `.home.arpa`, `.invalid`, or single-label intranet hosts).
 * Direct connections also filter resolved addresses through `publicLookup`; proxied connections
 * rely on this check because the proxy resolves the name.
 */
export function isPublicHost(hostname: string): boolean {
  return isPublicClassifiedHost(classifyHost(hostname))
}

type Resolve = (
  hostname: string,
  options: dns.LookupOptions & { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void

/** A lookup that resolves as usual and then keeps only the public addresses, or fails. */
export function publicLookup(resolve: Resolve = dns.lookup): LookupFunction {
  return (hostname, options, callback) => {
    if (!isPublicHost(hostname)) {
      const refused = new Error(
        `${hostname} resolves to an address on this computer or a private network`,
      ) as NodeJS.ErrnoException
      refused.code = 'EACCES'
      return callback(refused, '', 0)
    }
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0)
      const allowed = addresses.filter((item) => isPublicAddress(item.address))
      const first = allowed[0]
      if (!first) {
        const refused = new Error(
          `${hostname} resolves to an address on this computer or a private network`,
        ) as NodeJS.ErrnoException
        refused.code = 'EACCES'
        return callback(refused, '', 0)
      }
      if (options.all) return callback(null, allowed)
      callback(null, first.address, first.family)
    })
  }
}

/** Whether an abort/transport error came from a timeout rather than an explicit cancellation. */
export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  if (name === 'TimeoutError') return true
  const code = (error as NodeJS.ErrnoException).code
  if (
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ERR_HTTP_SOCKET_TIMEOUT'
  ) {
    return true
  }
  const message = (error as { message?: unknown }).message
  return (
    typeof message === 'string' &&
    /operation was aborted due to timeout|opening handshake has timed out|timed out/i.test(message)
  )
}

function compactErrorDetail(error: unknown): string {
  const code =
    error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined
  const rawMessage = error instanceof Error ? error.message : String(error)
  const sanitized = redactCredentialsInText(rawMessage).replace(/\s+/g, ' ').trim()
  const base = sanitized || code || 'network error'
  return base.length > 72 ? `${base.slice(0, 69)}...` : base
}

/**
 * Turns low-level timeout and proxy/connection failures into concise, actionable, credential-free
 * errors while preserving security rejections and explicit non-timeout aborts verbatim.
 */
export function formatPluginNetworkError(
  error: unknown,
  url: URL,
  resolvedProxy: ResolvedProxy,
): Error {
  const host = url.hostname || url.host
  if (isTimeoutError(error)) {
    const message = resolvedProxy.url
      ? t('plugins.network.timeoutProxy', { host, proxy: redactProxyUrl(resolvedProxy.url) })
      : t('plugins.network.timeoutDirect', { host })
    return new Error(message, { cause: error })
  }

  const code =
    error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined
  if (resolvedProxy.url) {
    const message = t('plugins.network.proxyFailed', {
      host,
      proxy: redactProxyUrl(resolvedProxy.url),
      detail: compactErrorDetail(error),
    })
    return new Error(message, { cause: error })
  }

  if (code && DIRECT_UNREACHABLE_CODES.has(code)) {
    const message = t('plugins.network.unreachable', {
      host,
      detail: compactErrorDetail(error),
    })
    return new Error(message, { cause: error })
  }

  return error instanceof Error ? error : new Error(String(error))
}

function abortReasonToError(reason: unknown, url: URL, resolvedProxy: ResolvedProxy): unknown {
  if (isTimeoutError(reason)) return formatPluginNetworkError(reason, url, resolvedProxy)
  return reason
}

async function resolveTransportProxy(
  url: URL,
  options: HttpsTransportOptions,
  platform: Platform,
): Promise<ResolvedProxy> {
  const env = options.env ? options.env() : {}
  if (!options.env && !options.resolveSystemProxy) {
    return { url: null, source: 'direct' }
  }
  return resolveProxyForUrl(url, env, platform, options.resolveSystemProxy)
}

function resolveResponseLimitBytes(limit: number | undefined): number {
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    return Math.floor(limit)
  }
  return FETCH_RESPONSE_BYTES
}

/**
 * Sends the request over https, through the agents' proxy or OS system proxy when one applies
 * and directly to a public address otherwise, reading at most `request.maxResponseBytes`
 * (defaulting to `FETCH_RESPONSE_BYTES`).
 */
export function createHttpsTransport(options: HttpsTransportOptions = {}): HttpTransport {
  const platform = options.platform ?? (process.platform as Platform)
  const lookup = options.lookup ?? publicLookup()
  return async (request) => {
    // Node.js skips `lookup` when connecting directly to an IP literal, and private/reserved DNS
    // names never belong on public fetches regardless of proxy settings.
    const classifiedHost = classifyHost(request.url.hostname)
    if (
      (classifiedHost.canonicalIp !== null || classifiedHost.kind !== 'loopback') &&
      !isPublicClassifiedHost(classifiedHost)
    ) {
      throw new Error(`${request.url.hostname} is on this computer or a private network`)
    }
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, { url: null, source: 'direct' })
    }
    const resolvedProxy = await resolveTransportProxy(request.url, options, platform)
    if (resolvedProxy.url && !isPublicClassifiedHost(classifiedHost)) {
      throw new Error(`${request.url.hostname} is on this computer or a private network`)
    }
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, resolvedProxy)
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const agent = resolvedProxy.url
        ? createProxyAgent(resolvedProxy.url, true, {
            ...(options.ca !== undefined ? { ca: options.ca } : {}),
          })
        : false
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        request.signal.removeEventListener('abort', onAbort)
        if (agent) agent.destroy()
        callback()
      }
      const onAbort = (): void => {
        const reason = request.signal.reason
        outgoing.destroy(reason instanceof Error ? reason : undefined)
        finish(() => reject(abortReasonToError(reason, request.url, resolvedProxy)))
      }
      const outgoing = https.request(
        request.url,
        {
          method: request.method,
          headers: request.headers,
          ...(agent ? {} : { lookup }),
          agent,
          signal: request.signal,
          ...(options.ca !== undefined ? { ca: options.ca } : {}),
        },
        (response) => {
          const maxResponseBytes = resolveResponseLimitBytes(request.maxResponseBytes)
          const chunks: Buffer[] = []
          let size = 0
          const tooLarge = (): void => {
            response.destroy()
            finish(() =>
              reject(
                new Error(`The response is larger than ${Math.ceil(maxResponseBytes / 1024)} KB`),
              ),
            )
          }
          if (Number(response.headers['content-length']) > maxResponseBytes) return tooLarge()
          const encoding = response.headers['content-encoding']
          if (typeof encoding === 'string' && encoding.toLowerCase() !== 'identity') {
            response.destroy()
            return finish(() =>
              reject(new Error(`The response is encoded as ${encoding.slice(0, 40)}`)),
            )
          }
          response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > maxResponseBytes) return tooLarge()
            chunks.push(chunk)
          })
          response.on('error', (error) =>
            finish(() => reject(formatPluginNetworkError(error, request.url, resolvedProxy))),
          )
          response.on('end', () => {
            const headers: Record<string, string> = {}
            for (const [name, value] of Object.entries(response.headers)) {
              if (value !== undefined) {
                headers[name] = Array.isArray(value) ? value.join(', ') : value
              }
            }
            finish(() =>
              resolve({
                status: response.statusCode ?? 0,
                headers,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            )
          })
        },
      )
      request.signal.addEventListener('abort', onAbort, { once: true })
      outgoing.on('error', (error) =>
        finish(() => {
          if (request.signal.aborted) {
            return reject(abortReasonToError(request.signal.reason, request.url, resolvedProxy))
          }
          reject(formatPluginNetworkError(error, request.url, resolvedProxy))
        }),
      )
      outgoing.end(request.body ?? undefined)
    })
  }
}

/** Sends the request directly over https, to a public address, and reads at most `FETCH_RESPONSE_BYTES`. */
export const httpsTransport: HttpTransport = createHttpsTransport()

/**
 * Sends a request to a user-configured custom origin (`network.custom`), allowing http or https,
 * custom ports and private/loopback addresses explicitly entered in the plugin's URL settings.
 */
export function createCustomHttpTransport(options: HttpsTransportOptions = {}): HttpTransport {
  const platform = options.platform ?? (process.platform as Platform)
  return async (request) => {
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, { url: null, source: 'direct' })
    }
    const isHttps = request.url.protocol === 'https:'
    const resolvedProxy = await resolveTransportProxy(request.url, options, platform)
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, resolvedProxy)
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const agent = resolvedProxy.url
        ? createProxyAgent(resolvedProxy.url, isHttps, {
            ...(options.ca !== undefined ? { ca: options.ca } : {}),
          })
        : false
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        request.signal.removeEventListener('abort', onAbort)
        if (agent) agent.destroy()
        callback()
      }
      const onAbort = (): void => {
        const reason = request.signal.reason
        outgoing.destroy(reason instanceof Error ? reason : undefined)
        finish(() => reject(abortReasonToError(reason, request.url, resolvedProxy)))
      }
      const handleResponse = (response: http.IncomingMessage): void => {
        const maxResponseBytes = resolveResponseLimitBytes(request.maxResponseBytes)
        const chunks: Buffer[] = []
        let size = 0
        const tooLarge = (): void => {
          response.destroy()
          finish(() =>
            reject(
              new Error(`The response is larger than ${Math.ceil(maxResponseBytes / 1024)} KB`),
            ),
          )
        }
        if (Number(response.headers['content-length']) > maxResponseBytes) return tooLarge()
        const encoding = response.headers['content-encoding']
        if (typeof encoding === 'string' && encoding.toLowerCase() !== 'identity') {
          response.destroy()
          return finish(() =>
            reject(new Error(`The response is encoded as ${encoding.slice(0, 40)}`)),
          )
        }
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxResponseBytes) return tooLarge()
          chunks.push(chunk)
        })
        response.on('error', (error) =>
          finish(() => reject(formatPluginNetworkError(error, request.url, resolvedProxy))),
        )
        response.on('end', () => {
          const headers: Record<string, string> = {}
          for (const [name, value] of Object.entries(response.headers)) {
            if (value !== undefined) {
              headers[name] = Array.isArray(value) ? value.join(', ') : value
            }
          }
          finish(() =>
            resolve({
              status: response.statusCode ?? 0,
              headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          )
        })
      }
      const outgoing = isHttps
        ? https.request(
            request.url,
            {
              method: request.method,
              headers: request.headers,
              agent,
              signal: request.signal,
              ...(options.ca !== undefined ? { ca: options.ca } : {}),
            },
            handleResponse,
          )
        : http.request(
            request.url,
            {
              method: request.method,
              headers: request.headers,
              agent,
              signal: request.signal,
            },
            handleResponse,
          )
      request.signal.addEventListener('abort', onAbort, { once: true })
      outgoing.on('error', (error) =>
        finish(() => {
          if (request.signal.aborted) {
            return reject(abortReasonToError(request.signal.reason, request.url, resolvedProxy))
          }
          reject(formatPluginNetworkError(error, request.url, resolvedProxy))
        }),
      )
      outgoing.end(request.body ?? undefined)
    })
  }
}

export const customHttpTransport: HttpTransport = createCustomHttpTransport()

/**
 * Sends a GET request over https (or http when `allowHttp` is true) to a public address, honoring
 * proxy settings and reading at most `request.maxBytes` raw bytes.
 */
export function createBinaryHttpsTransport(
  options: HttpsTransportOptions = {},
): BinaryHttpTransport {
  const platform = options.platform ?? (process.platform as Platform)
  const lookup = options.lookup ?? publicLookup()
  const allowHttp = options.allowHttp === true
  return async (request) => {
    const isHttps = request.url.protocol === 'https:'
    if (!isHttps && !(allowHttp && request.url.protocol === 'http:')) {
      throw new Error(`Protocol ${request.url.protocol} is not allowed`)
    }
    const classifiedHost = classifyHost(request.url.hostname)
    if (
      (classifiedHost.canonicalIp !== null || classifiedHost.kind !== 'loopback') &&
      !isPublicClassifiedHost(classifiedHost)
    ) {
      throw new Error(`${request.url.hostname} is on this computer or a private network`)
    }
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, { url: null, source: 'direct' })
    }
    const resolvedProxy = await resolveTransportProxy(request.url, options, platform)
    if (resolvedProxy.url && !isPublicClassifiedHost(classifiedHost)) {
      throw new Error(`${request.url.hostname} is on this computer or a private network`)
    }
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, resolvedProxy)
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const agent = resolvedProxy.url
        ? createProxyAgent(resolvedProxy.url, isHttps, {
            ...(options.ca !== undefined ? { ca: options.ca } : {}),
          })
        : false
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        request.signal.removeEventListener('abort', onAbort)
        if (agent) agent.destroy()
        callback()
      }
      const onAbort = (): void => {
        const reason = request.signal.reason
        outgoing.destroy(reason instanceof Error ? reason : undefined)
        finish(() => reject(abortReasonToError(reason, request.url, resolvedProxy)))
      }
      const handleResponse = (response: http.IncomingMessage): void => {
        const chunks: Buffer[] = []
        let size = 0
        const headersMap = (): Record<string, string> => {
          const headers: Record<string, string> = {}
          for (const [name, value] of Object.entries(response.headers)) {
            if (value !== undefined) {
              headers[name] = Array.isArray(value) ? value.join(', ') : value
            }
          }
          return headers
        }
        const tooLarge = (): void => {
          response.destroy()
          finish(() =>
            reject(
              new Error(`The response is larger than ${Math.ceil(request.maxBytes / 1024)} KB`),
            ),
          )
        }
        const finishPrefix = (): void => {
          response.destroy()
          finish(() =>
            resolve({
              status: response.statusCode ?? 0,
              headers: headersMap(),
              body: Buffer.concat(chunks).subarray(0, request.maxBytes),
              truncated: true,
            }),
          )
        }
        if (!request.truncate && Number(response.headers['content-length']) > request.maxBytes) {
          return tooLarge()
        }
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > request.maxBytes) {
            if (request.truncate) {
              chunks.push(chunk)
              return finishPrefix()
            }
            return tooLarge()
          }
          chunks.push(chunk)
        })
        response.on('error', (error) =>
          finish(() => reject(formatPluginNetworkError(error, request.url, resolvedProxy))),
        )
        response.on('end', () => {
          finish(() =>
            resolve({
              status: response.statusCode ?? 0,
              headers: headersMap(),
              body: Buffer.concat(chunks),
            }),
          )
        })
      }
      const outgoing = isHttps
        ? https.request(
            request.url,
            {
              method: 'GET',
              headers: request.headers,
              ...(agent ? {} : { lookup }),
              agent,
              signal: request.signal,
              ...(options.ca !== undefined ? { ca: options.ca } : {}),
            },
            handleResponse,
          )
        : http.request(
            request.url,
            {
              method: 'GET',
              headers: request.headers,
              ...(agent ? {} : { lookup }),
              agent,
              signal: request.signal,
            },
            handleResponse,
          )
      request.signal.addEventListener('abort', onAbort, { once: true })
      outgoing.on('error', (error) =>
        finish(() => {
          if (request.signal.aborted) {
            return reject(abortReasonToError(request.signal.reason, request.url, resolvedProxy))
          }
          reject(formatPluginNetworkError(error, request.url, resolvedProxy))
        }),
      )
      outgoing.end()
    })
  }
}

/** Binary GET transport for user-configured `network.custom` origins. */
export function createCustomBinaryTransport(
  options: HttpsTransportOptions = {},
): BinaryHttpTransport {
  const platform = options.platform ?? (process.platform as Platform)
  return async (request) => {
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, { url: null, source: 'direct' })
    }
    const isHttps = request.url.protocol === 'https:'
    if (!isHttps && request.url.protocol !== 'http:') {
      throw new Error(`Protocol ${request.url.protocol} is not allowed`)
    }
    const resolvedProxy = await resolveTransportProxy(request.url, options, platform)
    if (request.signal.aborted) {
      throw abortReasonToError(request.signal.reason, request.url, resolvedProxy)
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const agent = resolvedProxy.url
        ? createProxyAgent(resolvedProxy.url, isHttps, {
            ...(options.ca !== undefined ? { ca: options.ca } : {}),
          })
        : false
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        request.signal.removeEventListener('abort', onAbort)
        if (agent) agent.destroy()
        callback()
      }
      const onAbort = (): void => {
        const reason = request.signal.reason
        outgoing.destroy(reason instanceof Error ? reason : undefined)
        finish(() => reject(abortReasonToError(reason, request.url, resolvedProxy)))
      }
      const handleResponse = (response: http.IncomingMessage): void => {
        const chunks: Buffer[] = []
        let size = 0
        const headersMap = (): Record<string, string> => {
          const headers: Record<string, string> = {}
          for (const [name, value] of Object.entries(response.headers)) {
            if (value !== undefined) {
              headers[name] = Array.isArray(value) ? value.join(', ') : value
            }
          }
          return headers
        }
        const tooLarge = (): void => {
          response.destroy()
          finish(() =>
            reject(
              new Error(`The response is larger than ${Math.ceil(request.maxBytes / 1024)} KB`),
            ),
          )
        }
        const finishPrefix = (): void => {
          response.destroy()
          finish(() =>
            resolve({
              status: response.statusCode ?? 0,
              headers: headersMap(),
              body: Buffer.concat(chunks).subarray(0, request.maxBytes),
              truncated: true,
            }),
          )
        }
        if (!request.truncate && Number(response.headers['content-length']) > request.maxBytes) {
          return tooLarge()
        }
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > request.maxBytes) {
            if (request.truncate) {
              chunks.push(chunk)
              return finishPrefix()
            }
            return tooLarge()
          }
          chunks.push(chunk)
        })
        response.on('error', (error) =>
          finish(() => reject(formatPluginNetworkError(error, request.url, resolvedProxy))),
        )
        response.on('end', () => {
          finish(() =>
            resolve({
              status: response.statusCode ?? 0,
              headers: headersMap(),
              body: Buffer.concat(chunks),
            }),
          )
        })
      }
      const outgoing = isHttps
        ? https.request(
            request.url,
            {
              method: 'GET',
              headers: request.headers,
              agent,
              signal: request.signal,
              ...(options.ca !== undefined ? { ca: options.ca } : {}),
            },
            handleResponse,
          )
        : http.request(
            request.url,
            {
              method: 'GET',
              headers: request.headers,
              agent,
              signal: request.signal,
            },
            handleResponse,
          )
      request.signal.addEventListener('abort', onAbort, { once: true })
      outgoing.on('error', (error) =>
        finish(() => {
          if (request.signal.aborted) {
            return reject(abortReasonToError(request.signal.reason, request.url, resolvedProxy))
          }
          reject(formatPluginNetworkError(error, request.url, resolvedProxy))
        }),
      )
      outgoing.end()
    })
  }
}

export const customBinaryTransport: BinaryHttpTransport = createCustomBinaryTransport()

/** Checks whether a URL is authorized by the plugin's `network:<domain>` or `network.custom` grants. */
export function checkPluginNetworkTarget(
  url: URL,
  permissions: readonly string[],
  customOrigins: readonly string[],
  protocols: { public: string; custom: readonly string[] },
): { custom: boolean } {
  if (url.username !== '' || url.password !== '') {
    throw new Error('An address with a user name or password cannot be reached')
  }
  const normalized = customUrlOrigin(url.toString())
  if (
    permissions.includes('network.custom') &&
    protocols.custom.includes(url.protocol) &&
    normalized !== null &&
    customOrigins.includes(normalized)
  ) {
    return { custom: true }
  }
  if (url.protocol !== protocols.public) {
    throw new Error(`Only ${protocols.public.slice(0, -1)} addresses can be reached`)
  }
  if (url.port !== '') {
    throw new Error(`Only the default ${protocols.public.slice(0, -1)} port can be reached`)
  }
  const host = url.hostname
  const domains = grantedDomains(permissions)
  if (!HOST_NAME.test(host) || !domains.some((domain) => domainCovers(domain, host))) {
    throw new Error(
      `${host} is not among the domains this plugin may reach (${domains.join(', ')}). ` +
        `It needs the permission "network:${host}" or a configured URL setting with "network.custom".`,
    )
  }
  if (!isPublicHost(host)) {
    throw new Error(`${host} is on this computer or a private network`)
  }
  return { custom: false }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function sentHeaders(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (value === undefined) return out
  if (!isRecord(value) || Object.keys(value).length > MAX_HEADERS) {
    throw new Error(`headers must be an object of at most ${MAX_HEADERS} strings`)
  }
  for (const [name, text] of Object.entries(value)) {
    if (!HEADER_NAME.test(name) || typeof text !== 'string' || text.length > 8192) {
      throw new Error(`The header "${name.slice(0, 100)}" is not a name and a string`)
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new Error(`The header "${name}" is set by Kettu`)
    }
    out[name.toLowerCase()] = text
  }
  return out
}

export function readTimeout(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < FETCH_MIN_TIMEOUT_MS ||
    value > FETCH_MAX_TIMEOUT_MS
  ) {
    throw new Error(`timeoutMs must be between ${FETCH_MIN_TIMEOUT_MS} and ${FETCH_MAX_TIMEOUT_MS}`)
  }
  return Math.round(value)
}

/** The checked address of a plugin's request, and whether it is one of its custom origins. */
export function pluginTarget(
  target: unknown,
  pluginId: string,
  permissions: readonly string[],
  customOrigins: ((pluginId: string) => readonly string[]) | undefined,
): { url: URL; custom: boolean } {
  if (typeof target !== 'string' || target.length > FETCH_URL_CHARS) {
    throw new Error(`The address must be text of at most ${FETCH_URL_CHARS} characters`)
  }
  const url = URL.parse(target)
  if (url === null) throw new Error('The address is not a valid URL')
  const { custom } = checkPluginNetworkTarget(url, permissions, customOrigins?.(pluginId) ?? [], {
    public: 'https:',
    custom: ['https:', 'http:'],
  })
  return { url, custom }
}

export interface NetworkFetchOptions {
  /** User-configured origins from `url` settings for plugins holding `network.custom`. */
  customOrigins?: (pluginId: string) => readonly string[]
  /** Transport used for `network.custom` origins (allows http/custom ports/private hosts). */
  customTransport?: HttpTransport
  /** Whether a plugin declares `syncBackend` and receives expanded sync payload caps. */
  isSyncBackend?: (pluginId: string) => boolean
}

/** What a request takes along: its address and headers can carry as much as its body. */
export function requestBytes(
  url: URL,
  headers: Readonly<Record<string, string>>,
  body?: string,
): number {
  let bytes = Buffer.byteLength(url.pathname + url.search) + Buffer.byteLength(body ?? '')
  for (const [name, value] of Object.entries(headers)) {
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value)
  }
  return bytes
}

/** The call's checks and its answer; `transport` sends the request that passed them. */
export function networkFetch(
  transport: HttpTransport,
  fetchOptions: NetworkFetchOptions = {},
): PluginApiCall {
  return {
    permission: 'network',
    async run({ pluginId, permissions, syncBackend, record }, [target, init]) {
      const { url, custom } = pluginTarget(
        target,
        pluginId,
        permissions,
        fetchOptions.customOrigins,
      )
      if (init !== undefined && !isRecord(init)) throw new Error('The options must be an object')
      const options = init ?? {}
      if (options.method !== undefined && typeof options.method !== 'string') {
        throw new Error('The method must be text')
      }
      const method = options.method?.toUpperCase() ?? 'GET'
      if (!(METHODS as readonly string[]).includes(method)) {
        throw new Error(`The method must be one of ${METHODS.join(', ')}`)
      }
      const allowSyncPayload = fetchOptions.isSyncBackend
        ? fetchOptions.isSyncBackend(pluginId)
        : syncBackend === true
      const maxRequestBytes = allowSyncPayload ? FETCH_SYNC_REQUEST_BYTES : FETCH_REQUEST_BYTES
      const maxResponseBytes = allowSyncPayload ? FETCH_SYNC_RESPONSE_BYTES : FETCH_RESPONSE_BYTES
      const body = options.body
      if (body !== undefined && typeof body !== 'string') throw new Error('The body must be text')
      if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
        throw new Error(`A ${method} request has no body`)
      }
      if (body !== undefined && Buffer.byteLength(body) > maxRequestBytes) {
        throw new Error(`The body is larger than ${Math.ceil(maxRequestBytes / 1024)} KB`)
      }
      const timeoutMs = readTimeout(options.timeoutMs, FETCH_TIMEOUT_MS)
      const headers = {
        'user-agent': 'Kettu',
        'accept-encoding': 'identity',
        ...sentHeaders(options.headers),
      }
      const activeTransport = custom
        ? (fetchOptions.customTransport ?? customHttpTransport)
        : transport
      // Before it goes out: a request that fails can still have taken its data along.
      record?.({ kind: 'network', target: url.host, sent: requestBytes(url, headers, body) })
      const response = await activeTransport({
        url,
        method,
        headers,
        body: body ?? null,
        maxResponseBytes,
        signal: AbortSignal.timeout(timeoutMs),
      })
      record?.({
        kind: 'network',
        target: url.host,
        count: 0,
        received: Buffer.byteLength(response.body),
      })
      return response
    },
  }
}

export interface NetworkDownloadOptions {
  /** Where the downloaded bodies are held for the plugin. */
  files: PluginFiles
  /** User-configured origins from `url` settings for plugins holding `network.custom`. */
  customOrigins?: (pluginId: string) => readonly string[]
  /** Transport used for `network.custom` origins (allows http/custom ports/private hosts). */
  customTransport?: BinaryHttpTransport
}

/**
 * `network.download`: a GET to the same addresses `network.fetch` may reach, whose body, up to
 * `PLUGIN_FILE_MAX_BYTES`, stays on the host behind a handle instead of crossing the plugin's
 * message channel.
 */
export function networkDownload(
  transport: BinaryHttpTransport,
  options: NetworkDownloadOptions,
): PluginApiCall {
  return {
    permission: 'network',
    async run({ pluginId, permissions, record }, [target, init]) {
      const { url, custom } = pluginTarget(target, pluginId, permissions, options.customOrigins)
      if (init !== undefined && !isRecord(init)) throw new Error('The options must be an object')
      const given = init ?? {}
      if (given.method !== undefined && String(given.method).toUpperCase() !== 'GET') {
        throw new Error('A download is a GET request')
      }
      if (given.body !== undefined) throw new Error('A download has no body')
      const timeoutMs = readTimeout(given.timeoutMs, PLUGIN_DOWNLOAD_TIMEOUT_MS)
      const headers = {
        'user-agent': 'Kettu',
        'accept-encoding': 'identity',
        ...sentHeaders(given.headers),
      }
      options.files.assertRoom(pluginId)
      const active = custom ? (options.customTransport ?? customBinaryTransport) : transport
      record?.({ kind: 'network', target: url.host, sent: requestBytes(url, headers) })
      const response = await active({
        url,
        headers,
        maxBytes: PLUGIN_FILE_MAX_BYTES,
        signal: AbortSignal.timeout(timeoutMs),
      })
      record?.({
        kind: 'network',
        target: url.host,
        count: 0,
        received: response.body.byteLength,
      })
      const ok = response.status >= 200 && response.status < 300
      if (!ok || response.body.byteLength === 0) {
        return {
          status: response.status,
          headers: response.headers,
          file: null,
          body: ok ? '' : response.body.subarray(0, DOWNLOAD_ERROR_BODY_BYTES).toString('utf8'),
        }
      }
      return {
        status: response.status,
        headers: response.headers,
        file: options.files.put(pluginId, new Uint8Array(response.body)),
        body: '',
      }
    },
  }
}
