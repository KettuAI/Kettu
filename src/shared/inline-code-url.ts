// Strict full-span web URL parser for Markdown inline code spans.
// Validates raw syntax before delegating to `URL.parse()` or `bareHostUrl()` so commands,
// assignments, placeholders, embedded credentials, and non-HTTP(S) schemes stay plain code.

import { bareHostUrl } from './bare-host-links'

const MAX_INLINE_URL_CHARS = 8_192
const EXPLICIT_HTTP = /^(https?):\/\/([^/?#]+)([/?#].*)?$/i
const IPV4_LITERAL = /^\d+\.\d+\.\d+\.\d+$/
const PORT = /^[1-9]\d{0,4}$/
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
// Disallow whitespace, backslashes, template delimiters, and quotes before parsing.
const DISALLOWED_RAW = /[\s\\<>{}"'`]/
// Reject zero-width characters and fullwidth dot lookalikes in raw hostnames.
const DISALLOWED_HOST_CHAR = /[%$\u200b-\u200d\ufeff\u3002\uff0e\uff61]/

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isValidPort(value: string): boolean {
  return PORT.test(value) && Number(value) <= 65535
}

function splitAuthority(authority: string): { rawHost: string; rawPort?: string } | null {
  // Reject any userinfo, including empty credentials such as `http://@localhost:3000`.
  if (authority.includes('@')) return null

  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close === -1) return null
    const rawHost = authority.slice(0, close + 1)
    const after = authority.slice(close + 1)
    if (after === '') return { rawHost }
    if (!after.startsWith(':')) return null
    return { rawHost, rawPort: after.slice(1) }
  }

  if (authority.includes('[') || authority.includes(']')) return null
  const colon = authority.indexOf(':')
  if (colon === -1) return authority === '' ? null : { rawHost: authority }
  // Reject multiple colons outside IPv6 brackets (e.g. Docker port mappings `host:8080:80`).
  if (authority.indexOf(':', colon + 1) !== -1) return null
  const rawHost = authority.slice(0, colon)
  if (rawHost === '') return null
  return { rawHost, rawPort: authority.slice(colon + 1) }
}

function isValidHostname(rawHost: string, parsedHostname: string): boolean {
  if (rawHost.startsWith('[')) {
    return (
      rawHost.endsWith(']') &&
      rawHost.includes(':') &&
      parsedHostname.startsWith('[') &&
      parsedHostname.endsWith(']')
    )
  }
  if (IPV4_LITERAL.test(parsedHostname)) {
    // Reject shorthand, octal, hex, integer, or trailing-dot IPv4 notations (`127.1`, `12345`).
    return rawHost === parsedHostname
  }
  if (parsedHostname.length === 0 || parsedHostname.length > 253) return false
  return parsedHostname.split('.').every((label) => DNS_LABEL.test(label))
}

/**
 * Resolves an inline-code span to a normalized `http(s)://` URL when its entire trimmed text is
 * one valid web address (explicit `http(s)://` or a bare `localhost:port` / `IP:port` supported by
 * `bareHostUrl()`), else `null`.
 */
export function parseInlineCodeWebUrl(raw: string): string | null {
  const text = raw.trim()
  if (text === '' || text.length > MAX_INLINE_URL_CHARS) return null
  if (hasControlChar(text) || DISALLOWED_RAW.test(text)) return null

  const explicit = EXPLICIT_HTTP.exec(text)
  if (explicit) {
    const authority = splitAuthority(explicit[2]!)
    if (!authority) return null
    const { rawHost, rawPort } = authority
    if (DISALLOWED_HOST_CHAR.test(rawHost)) return null
    if (rawPort !== undefined && !isValidPort(rawPort)) return null

    const parsed = URL.parse(text)
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
    if (parsed.username !== '' || parsed.password !== '') return null

    if (rawPort !== undefined) {
      const defaultPort = parsed.protocol === 'https:' ? '443' : '80'
      const expectedPort = rawPort === defaultPort ? '' : rawPort
      if (parsed.port !== expectedPort) return null
    } else if (parsed.port !== '') {
      return null
    }

    if (!isValidHostname(rawHost, parsed.hostname)) return null
    return parsed.href
  }

  return bareHostUrl(text)
}
