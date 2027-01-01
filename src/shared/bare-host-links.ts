// Pure matcher for bare host:port addresses (IPv4, localhost, and bracketed IPv6) in plain text.

/** A bare host:port match in plain text and the normalized http:// URL it resolves to. */
export interface BareHostLink {
  from: number
  to: number
  url: string
}

// Match IPv4, localhost (including *.localhost), or bracketed IPv6 followed by a port and an
// optional ASCII path/query/hash suffix. Lookbehind rejects schemes (`ws://`, `http:`), paths,
// userinfo (`user@`), dotted continuations (`1.2.3.4.5:80`), and identifier prefixes (`v1.2.3.4`).
// When no suffix follows, lookahead rejects trailing word chars, `@` userinfo tricks, port ranges
// (`:8000-8010`), Docker port mappings (`:8080:80`), and dotted continuations (`:80.1`).
const BARE_HOST_PORT =
  /(?<![A-Za-z0-9_.@/:=?&%#~+\\-])(?:(\d+)\.(\d+)\.(\d+)\.(\d+)|((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){0,8}localhost)|(\[[0-9A-Fa-f:.]{2,45}\])):(\d+)(?:([/?#][A-Za-z0-9\-._~:/?#[\]@!$&()*+,;=%{}|^]*)|(?![A-Za-z0-9_@\\-]|:\S|\.[A-Za-z0-9]))/gi

const OCTET = /^(?:0|[1-9]\d{0,2})$/
const PORT = /^[1-9]\d{0,4}$/
const SENTENCE_END = /[.,;:!?]/
const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

function isValidOctet(value: string): boolean {
  return OCTET.test(value) && Number(value) <= 255
}

function isValidPort(value: string): boolean {
  return PORT.test(value) && Number(value) <= 65535
}

/** Trims trailing sentence punctuation and unmatched closing brackets from a URL suffix. */
function trimSuffix(suffix: string): string {
  // The brackets of what is kept so far: counting them anew for every one taken off would make a
  // long run of them freeze the page.
  const kept: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 }
  for (const char of suffix) if (char in kept) kept[char]!++
  let end = suffix.length
  for (; end > 0; end--) {
    const last = suffix[end - 1]!
    if (SENTENCE_END.test(last)) continue
    const opener = OPENER[last]
    if (!opener || kept[opener]! >= kept[last]!) break
    kept[last]!--
  }
  return suffix.slice(0, end)
}

/** Finds bare IPv4/localhost/IPv6 host:port web addresses in plain text. */
export function findBareHostLinks(text: string): BareHostLink[] {
  const links: BareHostLink[] = []
  for (const match of text.matchAll(BARE_HOST_PORT)) {
    const [, o1, o2, o3, o4, localhostHost, ipv6Host, portStr, rawSuffix] = match
    if (!portStr || !isValidPort(portStr)) continue

    let host: string
    if (o1 !== undefined) {
      if (!isValidOctet(o1) || !isValidOctet(o2!) || !isValidOctet(o3!) || !isValidOctet(o4!)) {
        continue
      }
      host = `${o1}.${o2}.${o3}.${o4}`
    } else if (localhostHost !== undefined) {
      host = localhostHost
    } else if (ipv6Host !== undefined) {
      if (!ipv6Host.includes(':')) continue
      host = ipv6Host
    } else {
      continue
    }

    const suffix = rawSuffix ? trimSuffix(rawSuffix) : ''
    const written = `${host}:${portStr}${suffix}`
    const parsed = URL.parse(`http://${written}`)
    if (!parsed || parsed.protocol !== 'http:') continue
    if (parsed.username !== '' || parsed.password !== '') continue
    const expectedPort = portStr === '80' ? '' : portStr
    if (parsed.port !== expectedPort) continue
    if (o1 !== undefined && parsed.hostname !== host) continue
    if (localhostHost !== undefined && parsed.hostname !== host.toLowerCase()) continue
    if (
      ipv6Host !== undefined &&
      !(parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']'))
    ) {
      continue
    }

    links.push({ from: match.index, to: match.index + written.length, url: parsed.href })
  }
  return links
}

/** The normalized http:// URL when the whole string is one bare host:port address, else null. */
export function bareHostUrl(text: string): string | null {
  const [link] = findBareHostLinks(text)
  return link && link.from === 0 && link.to === text.length ? link.url : null
}
