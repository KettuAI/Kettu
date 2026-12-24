// A plain connection to a host through a proxy: CONNECT for an http or https one, the SOCKS5
// handshake for the rest. What it carries, TLS above all, is up to the caller.

import http from 'node:http'
import https from 'node:https'
import type { Socket } from 'node:net'
import { establishSocks5Tunnel, isSocks5Proxy } from '../agent-host/proxy-resolve'

export interface TunnelOptions {
  /** A normalized proxy address, which may carry a sign-in. No error names it. */
  proxyUrl: string
  host: string
  port: number
  timeoutMs: number
  signal: AbortSignal
}

export function openProxyTunnel(options: TunnelOptions): Promise<Socket> {
  options.signal.throwIfAborted()
  return isSocks5Proxy(options.proxyUrl) ? socksTunnel(options) : connectTunnel(options)
}

async function socksTunnel(options: TunnelOptions): Promise<Socket> {
  const { host, port, timeoutMs, signal } = options
  let pending: Socket | null = null
  const abort = (): void => void pending?.destroy()
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await establishSocks5Tunnel({
      proxyUrl: new URL(options.proxyUrl),
      targetHost: host,
      targetPort: port,
      timeoutMs,
      trackSocket: (socket) => (pending = socket),
    })
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function connectTunnel(options: TunnelOptions): Promise<Socket> {
  const proxy = new URL(options.proxyUrl)
  const authority = `${options.host.includes(':') ? `[${options.host}]` : options.host}:${options.port}`
  const signIn = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return new Promise((resolve, reject) => {
    const request = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(signIn === ':'
          ? {}
          : { 'proxy-authorization': `Basic ${Buffer.from(signIn).toString('base64')}` }),
      },
      agent: false,
    })
    const abort = (): void => void request.destroy(new Error('The connection is no longer needed'))
    options.signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(
      () => request.destroy(new Error('The proxy did not answer in time')),
      options.timeoutMs,
    )
    const done = (): void => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', abort)
    }
    request.once('close', done)
    request.once('connect', (answer, socket: Socket, head) => {
      done()
      const status = answer.statusCode ?? 0
      if (status < 200 || status > 299) {
        socket.destroy()
        return reject(new Error(`The proxy answered ${status}`))
      }
      if (head.length > 0) socket.unshift(head)
      resolve(socket)
    })
    request.on('error', reject)
    request.end()
  })
}
