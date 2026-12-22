// Host-managed WebSocket connections for Kettu plugins (`network.ws.open/send/close`).
// Enforces the same `network:<domain>` public-only allowlist and `network.custom` explicit-origin
// lock as `network.fetch`, honors Settings › Advanced, environment, and OS system proxies (HTTP,
// HTTPS, and SOCKS5), caps open sockets and frame sizes per plugin, supports both UTF-8 text and
// base64-encoded binary frames (e.g. Feishu pbbp2 protobuf), and tears down all sockets on unload.

import { randomUUID } from 'node:crypto'
import type http from 'node:http'
import type https from 'node:https'
import WebSocket, { type RawData } from 'ws'
import type { Platform } from '@shared/platform'
import { PLUGIN_WS_EVENTS, PLUGIN_WS_LIMITS } from '@shared/plugin-bot-channels'
import type { Env } from '../find-command'
import { t } from '../i18n'
import {
  createProxyAgent,
  resolveProxyForUrl,
  resolveProxyFromEnv,
  type ResolvedProxy,
  type SystemProxyResolver,
} from '../proxy-resolve'
import type { PluginActivityFact } from './activity'
import type { PluginApiCall, PluginCallContext } from './call'
import {
  checkPluginNetworkTarget,
  FETCH_URL_CHARS,
  formatPluginNetworkError,
  publicLookup,
  requestBytes,
} from './network'

const MAX_HEADERS = 32
const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/
// RFC 6455 / RFC 7230 token characters accepted in Sec-WebSocket-Protocol.
const PROTOCOL_TOKEN = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'proxy-authorization',
  'proxy-connection',
])

export interface PluginWebSocketsDeps {
  deliver(pluginId: string, event: string, payload: unknown): void
  customOrigins?: (pluginId: string) => readonly string[]
  /** How many Bot channel connections a plugin runs, each of which may hold a socket. */
  connections?: (pluginId: string) => number
  /** A plugin was refused a socket, or has one again after that: `refusal` says so. */
  refusalChanged?: () => void
  env?: () => Env
  /** Resolves the OS system proxy when no env or custom proxy applies. */
  resolveSystemProxy?: SystemProxyResolver
  platform?: Platform
  /** Extra CA certificates for TLS verification (primarily used in tests). */
  ca?: string | Buffer | Array<string | Buffer>
  log?: (level: 'info' | 'warn', message: string) => void
  /** Test seam allowing an alternate WebSocket implementation. */
  createSocket?: (
    url: string,
    protocols: string[] | undefined,
    options: WebSocket.ClientOptions,
  ) => WebSocket
}

interface ManagedSocket {
  id: string
  pluginId: string
  ws: WebSocket | null
  /** Reports what goes over the connection. */
  record: (fact: Pick<PluginActivityFact, 'count' | 'sent' | 'received'>) => void
  agent: http.Agent | https.Agent | null
  closed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (raw === undefined) return out
  if (!isRecord(raw) || Object.keys(raw).length > MAX_HEADERS) {
    throw new Error(`headers must be an object of at most ${MAX_HEADERS} strings`)
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!HEADER_NAME.test(name) || typeof value !== 'string' || value.length > 8192) {
      throw new Error(`Header "${name.slice(0, 100)}" is invalid`)
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new Error(`Header "${name}" is managed by Kettu`)
    }
    out[name] = value
  }
  return out
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

export class PluginWebSockets {
  private readonly sockets = new Map<string, ManagedSocket>()
  /** What a plugin was told when it had all the sockets it may have, until it gets one again. */
  private readonly refused = new Map<string, string>()
  private readonly platform: Platform

  constructor(private readonly deps: PluginWebSocketsDeps) {
    this.platform = deps.platform ?? (process.platform as Platform)
  }

  /** Why a plugin was last refused a socket, for its page; null when nothing holds it back. */
  refusal(pluginId: string): string | null {
    return this.refused.get(pluginId) ?? null
  }

  open(
    pluginId: string,
    permissions: readonly string[],
    rawOptions: unknown,
    record?: PluginCallContext['record'],
  ): { id: string } {
    if (!isRecord(rawOptions) || typeof rawOptions.url !== 'string') {
      throw new Error('options.url must be a WebSocket URL')
    }
    if (rawOptions.url.length > FETCH_URL_CHARS) {
      throw new Error(`URL must be at most ${FETCH_URL_CHARS} characters`)
    }
    const url = URL.parse(rawOptions.url)
    if (!url) throw new Error('The address is not a valid URL')

    let activeForPlugin = 0
    for (const item of this.sockets.values()) {
      if (item.pluginId === pluginId) activeForPlugin++
    }
    const allowed = PLUGIN_WS_LIMITS.baseSockets + (this.deps.connections?.(pluginId) ?? 0)
    if (activeForPlugin >= allowed) {
      const text = t('plugins.network.tooManySockets', { count: allowed })
      if (this.refused.get(pluginId) !== text) {
        this.refused.set(pluginId, text)
        this.deps.log?.('warn', `${pluginId}: ${text}`)
        this.deps.refusalChanged?.()
      }
      throw new Error(text)
    }

    const origins = this.deps.customOrigins?.(pluginId) ?? []
    const { custom } = checkPluginNetworkTarget(url, permissions, origins, {
      public: 'wss:',
      custom: ['wss:', 'ws:'],
    })

    const headers = parseHeaders(rawOptions.headers)
    let protocols: string[] | undefined
    if (rawOptions.protocols !== undefined) {
      if (
        !Array.isArray(rawOptions.protocols) ||
        rawOptions.protocols.length > 8 ||
        !rawOptions.protocols.every(
          (p) => typeof p === 'string' && p.length > 0 && p.length <= 128 && PROTOCOL_TOKEN.test(p),
        )
      ) {
        throw new Error('protocols must be an array of at most 8 valid subprotocol tokens')
      }
      const uniqueProtocols = new Set(rawOptions.protocols as string[])
      if (uniqueProtocols.size !== rawOptions.protocols.length) {
        throw new Error('protocols must not contain duplicates')
      }
      protocols = [...uniqueProtocols]
    }

    const id = `ws_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const managed: ManagedSocket = {
      id,
      pluginId,
      ws: null,
      record: (fact) => record?.({ kind: 'network', target: url.host, ...fact }),
      agent: null,
      closed: false,
    }

    const httpEquivalent = new URL(url.toString().replace(/^ws/, 'http'))
    const env = this.deps.env ? this.deps.env() : {}
    const { resolved, bypassedByNoProxy } = resolveProxyFromEnv(httpEquivalent, env, this.platform)

    if (resolved.url !== null || bypassedByNoProxy || !this.deps.resolveSystemProxy) {
      this.attachSocket(managed, url, httpEquivalent, custom, headers, protocols, resolved)
      this.sockets.set(id, managed)
    } else {
      // Reserve the slot while system proxy resolution is in flight so the cap and close() work.
      this.sockets.set(id, managed)
      let asyncResolved: ResolvedProxy = { url: null, source: 'direct' }
      void resolveProxyForUrl(httpEquivalent, env, this.platform, this.deps.resolveSystemProxy)
        .then((proxy) => {
          asyncResolved = proxy
          if (managed.closed || !this.sockets.has(id)) return
          this.attachSocket(managed, url, httpEquivalent, custom, headers, protocols, proxy)
        })
        .catch((error: unknown) => {
          const removed = this.sockets.get(id)
          const wasOpen = removed !== undefined && !removed.closed
          managed.closed = true
          this.sockets.delete(id)
          managed.agent?.destroy()
          managed.agent = null
          if (!wasOpen) return
          const formatted = formatPluginNetworkError(error, httpEquivalent, asyncResolved)
          this.deps.deliver(pluginId, PLUGIN_WS_EVENTS.error, {
            id,
            message: formatted.message.slice(0, 500),
          })
          this.deps.deliver(pluginId, PLUGIN_WS_EVENTS.close, {
            id,
            code: 1006,
            reason: formatted.message.slice(0, 200),
          })
        })
    }

    if (this.refused.delete(pluginId)) this.deps.refusalChanged?.()
    managed.record({ sent: requestBytes(url, headers) })
    return { id }
  }

  private attachSocket(
    managed: ManagedSocket,
    url: URL,
    httpEquivalent: URL,
    custom: boolean,
    headers: Record<string, string>,
    protocols: string[] | undefined,
    resolvedProxy: ResolvedProxy,
  ): void {
    const { id, pluginId } = managed
    const isSecure = url.protocol === 'wss:'
    const agent = resolvedProxy.url
      ? createProxyAgent(resolvedProxy.url, isSecure, {
          ...(this.deps.ca !== undefined ? { ca: this.deps.ca } : {}),
        })
      : null

    const clientOptions: WebSocket.ClientOptions = {
      headers,
      maxPayload: PLUGIN_WS_LIMITS.maxFrameBytes,
      handshakeTimeout: 15_000,
      ...(agent ? { agent } : {}),
      ...(!custom && !agent ? { lookup: publicLookup() } : {}),
      ...(isSecure && this.deps.ca !== undefined ? { ca: this.deps.ca } : {}),
    }

    let ws: WebSocket
    try {
      ws = this.deps.createSocket
        ? this.deps.createSocket(url.toString(), protocols, clientOptions)
        : protocols
          ? new WebSocket(url.toString(), protocols, clientOptions)
          : new WebSocket(url.toString(), clientOptions)
    } catch (error) {
      agent?.destroy()
      throw error
    }

    managed.agent = agent
    managed.ws = ws

    ws.on('open', () => {
      if (managed.closed || !this.sockets.has(id)) return
      this.deps.deliver(pluginId, PLUGIN_WS_EVENTS.open, { id })
    })

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (managed.closed || !this.sockets.has(id)) return
      const buf = rawDataToBuffer(data)
      if (buf.length > PLUGIN_WS_LIMITS.maxFrameBytes) {
        ws.close(1009, 'Frame too large')
        return
      }
      managed.record({ count: 0, received: buf.length })
      this.deps.deliver(pluginId, PLUGIN_WS_EVENTS.message, {
        id,
        data: isBinary ? buf.toString('base64') : buf.toString('utf8'),
        encoding: isBinary ? 'base64' : 'text',
      })
    })

    ws.on('error', (error: Error) => {
      if (managed.closed || !this.sockets.has(id)) return
      const formatted = formatPluginNetworkError(error, httpEquivalent, resolvedProxy)
      this.deps.deliver(pluginId, PLUGIN_WS_EVENTS.error, {
        id,
        message: formatted.message.slice(0, 500),
      })
    })

    ws.on('close', (code: number, reason: Buffer) => {
      const removed = this.sockets.get(id)
      if (!removed) return
      removed.closed = true
      this.sockets.delete(id)
      removed.agent?.destroy()
      this.deps.deliver(pluginId, PLUGIN_WS_EVENTS.close, {
        id,
        code,
        reason: reason.toString('utf8').slice(0, 200),
      })
    })
  }

  send(pluginId: string, rawOptions: unknown): null {
    if (
      !isRecord(rawOptions) ||
      typeof rawOptions.id !== 'string' ||
      typeof rawOptions.data !== 'string'
    ) {
      throw new Error('options.id and options.data must be strings')
    }
    const managed = this.sockets.get(rawOptions.id)
    if (!managed || managed.pluginId !== pluginId) {
      throw new Error('Unknown WebSocket id')
    }
    if (!managed.ws || managed.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }
    const encoding = rawOptions.encoding ?? 'text'
    if (encoding !== 'text' && encoding !== 'base64') {
      throw new Error('encoding must be "text" or "base64"')
    }
    const payload = encoding === 'base64' ? Buffer.from(rawOptions.data, 'base64') : rawOptions.data
    const byteLen = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length
    if (byteLen > PLUGIN_WS_LIMITS.maxFrameBytes) {
      throw new Error(`Frame exceeds ${PLUGIN_WS_LIMITS.maxFrameBytes / 1024} KB limit`)
    }
    managed.ws.send(payload)
    managed.record({ count: 0, sent: byteLen })
    return null
  }

  close(pluginId: string, rawOptions: unknown): null {
    if (!isRecord(rawOptions) || typeof rawOptions.id !== 'string') {
      throw new Error('options.id must be a string')
    }
    const managed = this.sockets.get(rawOptions.id)
    if (!managed || managed.pluginId !== pluginId) return null
    const code =
      typeof rawOptions.code === 'number' && Number.isInteger(rawOptions.code)
        ? rawOptions.code
        : 1000
    const reason = typeof rawOptions.reason === 'string' ? rawOptions.reason.slice(0, 120) : ''
    managed.closed = true
    this.sockets.delete(managed.id)
    if (managed.ws) {
      try {
        managed.ws.close(code, reason)
      } catch {
        managed.ws.terminate()
      }
    }
    managed.agent?.destroy()
    return null
  }

  /** Closes every open WebSocket owned by a plugin (on deactivate, crash, or uninstall). */
  closeAll(pluginId: string): void {
    if (this.refused.delete(pluginId)) this.deps.refusalChanged?.()
    for (const [id, managed] of [...this.sockets.entries()]) {
      if (managed.pluginId !== pluginId) continue
      managed.closed = true
      this.sockets.delete(id)
      if (managed.ws) {
        try {
          managed.ws.terminate()
        } catch {
          // Ignore teardown failures.
        }
      }
      managed.agent?.destroy()
    }
  }

  dispose(): void {
    for (const [id, managed] of [...this.sockets.entries()]) {
      managed.closed = true
      this.sockets.delete(id)
      if (managed.ws) {
        try {
          managed.ws.terminate()
        } catch {
          // Ignore teardown failures.
        }
      }
      managed.agent?.destroy()
    }
  }
}

/** Plugin API calls for host-managed WebSockets. */
export function wsCalls(sockets: PluginWebSockets): Record<string, PluginApiCall> {
  return {
    'network.ws.open': {
      permission: 'network',
      run: ({ pluginId, permissions, record }, [options]) =>
        sockets.open(pluginId, permissions, options, record),
    },
    'network.ws.send': {
      permission: 'network',
      run: ({ pluginId }, [options]) => sockets.send(pluginId, options),
    },
    'network.ws.close': {
      permission: 'network',
      run: ({ pluginId }, [options]) => sockets.close(pluginId, options),
    },
  }
}
