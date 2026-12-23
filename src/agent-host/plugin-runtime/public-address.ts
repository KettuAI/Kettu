// Which addresses a request of a plugin may end up at, and what it is told when one fails.

import dns from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'
import { classifyHost, isPublicIpAddress, type ClassifiedHost } from '@shared/network-host'
import { t } from '../i18n'
import { redactCredentialsInText, redactProxyUrl, type ResolvedProxy } from '../proxy-resolve'

const DIRECT_UNREACHABLE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
])

// 198.18/15 stays public in `isPublicIpAddress`: proxy tools in fake-IP mode answer every name
// from it and route what follows, so blocking it would cut off every user of one.
/** Whether an address is outside this computer and its private networks, so a plugin may reach it. */
export function isPublicAddress(address: string): boolean {
  return isIP(address) !== 0 && isPublicIpAddress(address)
}

export function isPublicClassifiedHost(classified: ClassifiedHost): boolean {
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
