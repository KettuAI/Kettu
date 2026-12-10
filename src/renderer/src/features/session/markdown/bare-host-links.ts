// A remark plugin that turns bare host:port addresses (IPv4, localhost, and bracketed IPv6)
// written in prose into http:// links without touching code, existing links, or invalid addresses.

import { bareHostUrl, findBareHostLinks, type BareHostLink } from '@shared/bare-host-links'

export { bareHostUrl, findBareHostLinks, type BareHostLink }

interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
}

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

// Nodes whose contents stay literal rather than receiving prose autolinking.
const SKIP = new Set([
  'link',
  'linkReference',
  'inlineCode',
  'code',
  'html',
  'definition',
  'inlineMath',
  'math',
])

function split(text: string): MdNode[] | null {
  const found = findBareHostLinks(text)
  if (found.length === 0) return null
  const out: MdNode[] = []
  let last = 0
  for (const { from, to, url } of found) {
    if (from > last) out.push({ type: 'text', value: text.slice(last, from) })
    out.push({ type: 'link', url, children: [{ type: 'text', value: text.slice(from, to) }] })
    last = to
  }
  if (last < text.length) out.push({ type: 'text', value: text.slice(last) })
  return out
}

/** Turns bare host:port addresses in prose and Markdown link targets into http:// links. */
export function bareHostLinks() {
  const visit = (node: MdNode): void => {
    if (node.type === 'link' && node.url) {
      node.url = bareHostUrl(node.url) ?? node.url
    }
    if (!node.children || SKIP.has(node.type)) return
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text' && child.value) return split(child.value) ?? [child]
      visit(child)
      return [child]
    })
  }
  return visit
}

// remark-rehype percent-encodes `[` and `]` in link URLs via mdurl, turning valid IPv6 literals
// such as `http://[::1]:4173/` into `http://%5B::1%5D:4173/`, which `new URL()` and rehype-harden
// reject. Restore brackets only when the decoded address parses as a valid http(s) IPv6 URL.
const ENCODED_IPV6_HREF = /^(https?:\/\/)%5B([0-9A-Fa-f:.]{2,45})%5D((?::\d{1,5})?(?:[/?#].*)?)$/i

/** Restores percent-encoded IPv6 host brackets on anchor hrefs before rehype-harden validates them. */
export function restoreIpv6Hrefs() {
  const visit = (node: HastNode): void => {
    if (
      node.type === 'element' &&
      node.tagName === 'a' &&
      typeof node.properties?.href === 'string'
    ) {
      const match = ENCODED_IPV6_HREF.exec(node.properties.href)
      if (match) {
        const candidate = `${match[1]}[${match[2]}]${match[3]}`
        const parsed = URL.parse(candidate)
        if (
          parsed &&
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          parsed.username === '' &&
          parsed.password === '' &&
          parsed.hostname.startsWith('[') &&
          parsed.hostname.endsWith(']')
        ) {
          node.properties.href = parsed.href
        }
      }
    }
    node.children?.forEach(visit)
  }
  return visit
}
