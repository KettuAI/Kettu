// Built-in browser address normalization and private/LAN IP HTTP-defaulting helpers.
// Pure ES2025 with no Node.js or DOM globals so main, renderer, and tests share one source of truth.

import { classifyHost, normalizeHostName } from './network-host'

const NEVER_SCHEME =
  /^(?:file|javascript|data|blob|chrome|chrome-extension|devtools|view-source|about|kettu-[a-z0-9+.-]*):/i
const EXPLICIT_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i

/** Chromium net error code for `ERR_SSL_PROTOCOL_ERROR`. */
export const ERR_SSL_PROTOCOL_ERROR_CODE = -107

/**
 * Local developer hosts on this machine (`localhost`, `*.localhost`, `*.test`, and loopback IPs).
 * Used both for defaulting bare addresses to `http://` and for the address bar's local-host indicator.
 */
export function isLocalBrowserHost(hostname: string): boolean {
  const classified = classifyHost(hostname)
  if (classified.kind === 'loopback' && !classified.hasZone) return true
  const host = normalizeHostName(hostname)
  return host.length > 5 && host.endsWith('.test')
}

/**
 * Private, LAN, CGNAT, link-local, or loopback IP literals (`10.0.0.0/8`, `172.16.0.0/12`,
 * `192.168.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`,
 * `::1`, plus IPv4-mapped IPv6 equivalents). Public IPs and all domain names return `false`.
 */
export function isPrivateOrLocalIpHost(hostname: string): boolean {
  const classified = classifyHost(hostname)
  if (
    classified.canonicalIp === null ||
    classified.hasZone ||
    classified.nonStandardIpv4Embedding
  ) {
    return false
  }
  return (
    classified.kind === 'private-lan' ||
    classified.kind === 'cgnat' ||
    classified.kind === 'loopback' ||
    classified.kind === 'link-local'
  )
}

/** Whether a bare address without an explicit scheme should default to `http://` instead of `https://`. */
export function defaultsToHttpHost(hostname: string): boolean {
  return isLocalBrowserHost(hostname) || isPrivateOrLocalIpHost(hostname)
}

function splitAuthorityAndRest(address: string): { authority: string; rest: string } {
  const sep = address.search(/[/?#]/)
  if (sep === -1) return { authority: address, rest: '' }
  return { authority: address.slice(0, sep), rest: address.slice(sep) }
}

function extractBareTarget(address: string): { host: string; target: string } {
  const { authority, rest } = splitAuthorityAndRest(address)
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']')
    const host = end === -1 ? authority : authority.slice(0, end + 1)
    return { host, target: address }
  }
  // Bare unbracketed IPv6 literal (e.g. `::1`, `fc00::1`, `fe80::1/status`, `2001:4860:4860::8888`).
  if (!authority.includes('@') && authority.includes(':')) {
    const firstColon = authority.indexOf(':')
    if (firstColon !== authority.lastIndexOf(':')) {
      const classified = classifyHost(authority)
      if (classified.canonicalIp !== null && !classified.hasZone) {
        const bracketed = `[${authority}]`
        return { host: bracketed, target: `${bracketed}${rest}` }
      }
    }
  }
  const hostPort = authority.includes('@')
    ? authority.slice(authority.lastIndexOf('@') + 1)
    : authority
  return { host: hostPort.split(':')[0] ?? '', target: address }
}

function parseHttpUrl(url: string | null): URL | null {
  if (!url) return null
  const parsed = URL.parse(url)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  if (!parsed.hostname) return null
  return parsed
}

/**
 * Normalizes user input from the built-in browser address bar into an `http://` or `https://` URL.
 * When `currentUrl` is provided and the user submits an unchanged address, a root-relative path
 * (e.g. `/next`), or a scheme-less URL targeting the same host and port, the current page's
 * protocol is preserved instead of re-inferring a default scheme. Bare private/LAN/local IPs and
 * local dev hosts otherwise default to `http://`, while public IPs and domains default to
 * `https://`. Explicit schemes are always preserved (or rejected if disallowed).
 */
export function normalizeBrowserAddress(input: string, currentUrl?: string | null): string | null {
  const text = input.trim()
  if (!text) return null
  if (NEVER_SCHEME.test(text)) return null
  if (EXPLICIT_SCHEME.test(text)) return parseHttpUrl(text)?.href ?? null

  const current = parseHttpUrl(currentUrl ?? null)
  if (current) {
    const shown = `${current.host}${current.pathname}${current.search}${current.hash}`
    if (text === shown) return current.href
    if (text.startsWith('/') && !/^\/[/\\]/.test(text)) {
      const relative = parseHttpUrl(URL.parse(text, current.href)?.href ?? null)
      if (relative && relative.origin === current.origin) return relative.href
      return null
    }
    const { target } = extractBareTarget(text)
    const candidate = parseHttpUrl(`${current.protocol}//${target}`)
    if (
      candidate &&
      candidate.username === '' &&
      candidate.password === '' &&
      candidate.host === current.host
    ) {
      return candidate.href
    }
  }

  const { host, target } = extractBareTarget(text)
  const scheme = defaultsToHttpHost(host) ? 'http://' : 'https://'
  return parseHttpUrl(scheme + target)?.href ?? null
}

/** Whether a Chromium load failure description or net error code denotes a TLS certificate error. */
export function isCertErrorDescription(description: string, errorCode?: number): boolean {
  const normalized = description.trim().replace(/^net::/i, '')
  if (normalized.startsWith('ERR_CERT_')) return true
  return typeof errorCode === 'number' && errorCode <= -200 && errorCode >= -299
}

/**
 * When an explicit `https://` load against a private/LAN/local IP fails with
 * `ERR_SSL_PROTOCOL_ERROR`, returns the corresponding `http://` URL for a one-click user fallback
 * action. Returns `null` for public IPs, domains, non-HTTPS URLs, and other errors.
 */
export function httpFallbackUrlForSslError(
  url: string | null | undefined,
  description: string,
  errorCode?: number,
): string | null {
  if (!url) return null
  const normalized = description.trim().replace(/^net::/i, '')
  if (normalized !== 'ERR_SSL_PROTOCOL_ERROR' && errorCode !== ERR_SSL_PROTOCOL_ERROR_CODE) {
    return null
  }
  const parsed = parseHttpUrl(url)
  if (!parsed || parsed.protocol !== 'https:') return null
  if (!isPrivateOrLocalIpHost(parsed.hostname)) return null
  const fallback = new URL(parsed.href)
  fallback.protocol = 'http:'
  return fallback.href
}
