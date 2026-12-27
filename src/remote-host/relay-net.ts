// How the remote host reaches relays. A region under the main relay's domain is an https or wss
// URL like any, checked by the system's trust store. A region at an IP address is reached only
// through the pin its signed list gives: the SHA-256 of its certificate's SubjectPublicKeyInfo,
// whatever the certificate's issuer, name or dates.

import { createHash, type X509Certificate } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { WebSocket as WsWebSocket } from 'ws'
import {
  RelayReachError,
  checkOwnRelay,
  type OwnRelayCheck,
  type OwnRelayCheckOptions,
} from '@shared/remote/own-relay'
import { MAX_RELAY_MESSAGE, encodeRelayBytes } from '@shared/remote/relay'

/** The pin of a certificate: the base64url SHA-256 of its SubjectPublicKeyInfo in DER. */
export function certificatePin(certificate: X509Certificate): string {
  const spki = certificate.publicKey.export({ type: 'spki', format: 'der' })
  return encodeRelayBytes(createHash('sha256').update(spki).digest())
}

export class PinMismatch extends Error {
  constructor(where: string) {
    super(`${where} did not show the pinned certificate`)
    this.name = 'PinMismatch'
  }
}

/**
 * A TLS connection that is ended before anything is sent on it unless the server's certificate
 * has the pinned key: Node.js emits `secureConnect` in the same turn as it would refuse a
 * certificate it does not trust, before the data written meanwhile goes out.
 */
export function pinnedConnect(options: tls.ConnectionOptions, pin: string): tls.TLSSocket {
  const host = options.host ?? 'localhost'
  const socket = tls.connect({
    ...options,
    host,
    // The pin alone vouches for the server; there is no name to check at an IP address.
    rejectUnauthorized: false,
    servername: net.isIP(host) ? '' : (options.servername ?? host),
  })
  socket.once('secureConnect', () => {
    const certificate = socket.getPeerX509Certificate()
    if (certificate && certificatePin(certificate) === pin) return
    socket.destroy(new PinMismatch(`${host}:${options.port}`))
  })
  return socket
}

/** Keeps connections to one pinned region open between requests, for timing a warm one. */
class PinnedAgent extends https.Agent {
  constructor(private readonly pin: string) {
    super({ keepAlive: true, maxSockets: 2 })
  }

  override createConnection(options: https.RequestOptions): Duplex {
    return pinnedConnect(options as tls.ConnectionOptions, this.pin)
  }
}

const agents = new Map<string, PinnedAgent>()

function agentFor(url: URL, pin: string): PinnedAgent {
  const key = `${url.origin} ${pin}`
  let agent = agents.get(key)
  if (!agent) agents.set(key, (agent = new PinnedAgent(pin)))
  return agent
}

/** Opens a WebSocket to a relay: a standard one, or one through the pin when there is one. */
export function openRelaySocket(url: string, pin?: string): WebSocket {
  if (!pin) return new WebSocket(url)
  const socket = new WsWebSocket(url, {
    createConnection: ((options: tls.ConnectionOptions) =>
      pinnedConnect(options, pin)) as unknown as typeof net.createConnection,
    perMessageDeflate: false,
    maxPayload: MAX_RELAY_MESSAGE,
    handshakeTimeout: 15_000,
  })
  // ws emits `error` as an EventEmitter does, which throws without a listener; the close event
  // that follows it is what the callers listen for.
  socket.on('error', () => {})
  return socket as unknown as WebSocket
}

export interface RelayRequest {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  pin?: string
  timeoutMs: number
}

export interface RelayResponse {
  status: number
  header(name: string): string | null
  text: string
}

/** One request to a relay, through its pin when it has one. */
export async function relayRequest(url: string, request: RelayRequest): Promise<RelayResponse> {
  const { method = 'GET', headers = {}, body, pin, timeoutMs } = request
  if (!pin) {
    const response = await fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return {
      status: response.status,
      header: (name) => response.headers.get(name),
      text: await response.text(),
    }
  }
  const target = new URL(url)
  if (target.protocol !== 'https:') throw new Error('A pinned relay is reached over https alone')
  return new Promise((resolve, reject) => {
    const req = https.request(
      target,
      {
        method,
        headers:
          body === undefined ? headers : { ...headers, 'content-length': Buffer.byteLength(body) },
        agent: agentFor(target, pin),
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          // A relay's answers are small; a long one is not a relay's.
          if (size > MAX_RELAY_MESSAGE) return req.destroy(new Error('The answer is too long'))
          chunks.push(chunk)
        })
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            header: (name) => {
              const value = res.headers[name.toLowerCase()]
              return Array.isArray(value) ? (value[0] ?? null) : (value ?? null)
            },
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new Error('The relay did not answer in time')))
    req.on('error', reject)
    req.end(body)
  })
}

/** Reads JSON from a relay, null for an answer that is none. */
export function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The errors Node.js gives for a certificate it does not trust, by their codes. */
const CERTIFICATE_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

function certificateFailure(error: unknown): boolean {
  for (let at = error as { code?: unknown; cause?: unknown } | undefined; at;) {
    if (at instanceof PinMismatch) return true
    if (typeof at.code === 'string' && CERTIFICATE_CODES.has(at.code)) return true
    at = at.cause as typeof at
  }
  return false
}

/** How long reading a relay's `GET /v1` may take. */
const RELAY_INFO_TIMEOUT_MS = 15_000

/**
 * A relay's `GET /v1`, through its pin when it has one; rejects with a RelayReachError that says
 * whether the relay could not be reached or showed a certificate that is not valid or pinned.
 */
export async function readRelayInfo(url: string, pin?: string): Promise<unknown> {
  let response: RelayResponse
  try {
    response = await relayRequest(url, {
      ...(pin ? { pin } : {}),
      timeoutMs: RELAY_INFO_TIMEOUT_MS,
    })
  } catch (error) {
    throw new RelayReachError(certificateFailure(error) ? 'certificate' : 'unreachable')
  }
  if (response.status !== 200) return null
  return jsonOf(response.text)
}

/** Checks the owner's relay from this computer, as `checkOwnRelay` does. */
export function checkRelayHere(
  options: Omit<OwnRelayCheckOptions, 'fetchInfo' | 'openSocket'>,
): Promise<OwnRelayCheck> {
  return checkOwnRelay({ ...options, fetchInfo: readRelayInfo, openSocket: openRelaySocket })
}

/** Maximum response body size buffered by `createPinnedRelayFetch` (32 MiB, above sync payloads). */
export const DEFAULT_PINNED_RELAY_FETCH_MAX_BYTES = 32 * 1024 * 1024

/** Default overall request and response-body timeout for `createPinnedRelayFetch`. */
export const DEFAULT_PINNED_RELAY_FETCH_TIMEOUT_MS = 30_000

export interface PinnedRelayFetchOptions {
  /** Maximum response body bytes before destroying the request and rejecting. */
  maxResponseBytes?: number
  /** Maximum total request and response-body duration in milliseconds before timing out. */
  timeoutMs?: number
}

/**
 * Creates a `fetch`-compatible client for a self-hosted relay that validates `pin` on every HTTPS
 * connection (supporting binary `Uint8Array` bodies for `/v1/sync/*` as well as JSON), enforcing
 * a strict response byte cap and request/body timeout.
 */
export function createPinnedRelayFetch(
  pin: string | null,
  options: PinnedRelayFetchOptions = {},
): typeof fetch {
  if (!pin) return fetch
  const maxResponseBytes =
    typeof options.maxResponseBytes === 'number' &&
    Number.isSafeInteger(options.maxResponseBytes) &&
    options.maxResponseBytes > 0
      ? options.maxResponseBytes
      : DEFAULT_PINNED_RELAY_FETCH_MAX_BYTES
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PINNED_RELAY_FETCH_TIMEOUT_MS

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return fetch(input, init)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((value, key) => {
        headers[key] = value
      })
    }
    let bodyBuf: Buffer | undefined
    if (init?.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
    } else if (init?.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(init.body)
    } else if (typeof init?.body === 'string') {
      bodyBuf = Buffer.from(init.body, 'utf8')
    }
    if (bodyBuf && !headers['content-length']) {
      headers['content-length'] = String(bodyBuf.byteLength)
    }
    const signal = init?.signal
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Request aborted', 'AbortError')
    }
    return new Promise<Response>((resolve, reject) => {
      let settled = false
      let activeRes: IncomingMessage | null = null
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null
      const cleanup = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
        signal?.removeEventListener('abort', onAbort)
      }
      const settleResolve = (response: Response) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(response)
      }
      const settleReject = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const req = https.request(
        parsed,
        { method, headers, agent: agentFor(parsed, pin) },
        (res) => {
          if (settled) {
            res.destroy()
            return
          }
          activeRes = res
          const resStatus = res.statusCode ?? 502
          const contentLengthHeader = res.headers['content-length']
          const rawContentLength = Array.isArray(contentLengthHeader)
            ? contentLengthHeader[0]
            : contentLengthHeader
          if (
            method !== 'HEAD' &&
            resStatus !== 204 &&
            resStatus !== 304 &&
            rawContentLength !== undefined
          ) {
            const parsedLength = Number(rawContentLength.trim())
            if (Number.isFinite(parsedLength) && parsedLength > maxResponseBytes) {
              const error = new Error(
                `The pinned relay response exceeded ${maxResponseBytes} bytes`,
              )
              settleReject(error)
              req.destroy(error)
              res.destroy(error)
              return
            }
          }
          const chunks: Buffer[] = []
          let totalBytes = 0
          res.on('data', (chunk: Buffer) => {
            if (settled) return
            totalBytes += chunk.length
            if (totalBytes > maxResponseBytes) {
              chunks.length = 0
              const error = new Error(
                `The pinned relay response exceeded ${maxResponseBytes} bytes`,
              )
              settleReject(error)
              req.destroy(error)
              res.destroy(error)
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            if (settled) return
            const outHeaders = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') outHeaders.append(k, v)
              else if (Array.isArray(v)) {
                for (const each of v) outHeaders.append(k, each)
              }
            }
            const status = res.statusCode ?? 502
            const payload = Buffer.concat(chunks, totalBytes)
            chunks.length = 0
            const body =
              status === 204 || status === 304
                ? null
                : new Uint8Array(
                    payload.buffer as ArrayBuffer,
                    payload.byteOffset,
                    payload.byteLength,
                  )
            settleResolve(new Response(body, { status, headers: outHeaders }))
          })
          res.on('error', settleReject)
          res.on('close', () => {
            if (!settled && !res.complete) {
              settleReject(new Error('The pinned relay closed before completing the response'))
            }
          })
        },
      )
      req.on('error', settleReject)
      const onAbort = () => {
        const reason = signal?.reason ?? new DOMException('Request aborted', 'AbortError')
        settleReject(reason)
        const cause = reason instanceof Error ? reason : new Error('Request aborted')
        req.destroy(cause)
        activeRes?.destroy(cause)
      }
      const onTimeout = () => {
        const error = new DOMException(
          `The pinned relay request timed out after ${timeoutMs}ms`,
          'TimeoutError',
        )
        settleReject(error)
        req.destroy(error)
        activeRes?.destroy(error)
      }
      timeoutTimer = setTimeout(onTimeout, timeoutMs)
      req.on('close', cleanup)
      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      req.end(bodyBuf)
    })
  }) as typeof fetch
}
