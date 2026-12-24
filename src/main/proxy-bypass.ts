// A bypass list in what Chromium takes. Its rules know a range but no port on one, and drop a rule
// they cannot read, so a list with such a range becomes a PAC script that decides the same way for
// every entry. They also read `example.com` as that host alone and `.example.com` as its subdomains
// alone, where NO_PROXY and the agent host take either for both, so each is given as two rules.

import type { ProxyConfig } from 'electron'
import {
  addressGroups,
  bypassEntries,
  isBypassRange,
  parseBypassSubnet,
} from '@shared/proxy-bypass'

const PAC_TYPES: Readonly<Record<string, string>> = {
  http: 'PROXY',
  https: 'HTTPS',
  socks: 'SOCKS5',
  socks4: 'SOCKS4',
  socks5: 'SOCKS5',
}

interface PacRule {
  scheme: string | null
  port: string | null
  /** A pattern for the host. */
  host?: string
  /** A range's groups and how many of their bits count. */
  groups?: readonly number[]
  bits?: number
}

// Runs in Chromium's PAC resolver. `host` has no brackets there, and an address is in the form a
// URL normalizes it to. Chromium itself keeps loopback and link-local hosts off every proxy.
const PAC_BODY = `
function groupsOf(host) {
  var v4 = /^(\\d+)\\.(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(host)
  if (v4) return [0, 0, 0, 0, 0, 65535, v4[1] * 256 + +v4[2], v4[3] * 256 + +v4[4]]
  if (host.indexOf(':') < 0) return null
  var halves = host.split('::')
  var head = halves[0] ? halves[0].split(':') : []
  var tail = halves[1] ? halves[1].split(':') : []
  while (head.length + tail.length < 8) head.push('0')
  return head.concat(tail).map(function (group) { return parseInt(group, 16) })
}
function holds(rule, groups) {
  if (!groups) return false
  for (var i = 0; i < 8; i++) {
    var left = 16 - Math.min(16, Math.max(0, rule.bits - i * 16))
    if ((rule.groups[i] ^ groups[i]) >> left) return false
  }
  return true
}
function FindProxyForURL(url, host) {
  var parts = /^([a-z][a-z0-9+.-]*):\\/\\/(?:[^\\/?#]*@)?(?:\\[[^\\]]*\\]|[^:\\/?#]*)(?::(\\d+))?/i.exec(url)
  if (!parts) return 'DIRECT'
  var scheme = parts[1].toLowerCase()
  var port = parts[2] || (scheme === 'https' || scheme === 'wss' ? '443' : '80')
  var name = host.toLowerCase().replace(/^\\[|\\]$/g, '')
  var groups = groupsOf(name)
  for (var i = 0; i < RULES.length; i++) {
    var rule = RULES[i]
    if (rule.scheme && rule.scheme !== scheme) continue
    if (rule.port && rule.port !== port) continue
    if (rule.groups ? holds(rule, groups) : new RegExp(rule.host).test(name)) return 'DIRECT'
  }
  return scheme === 'https' || scheme === 'wss' ? SECURE : PLAIN
}
`

function hostPattern(host: string): string {
  if (host === '<local>') return '^[^.:]+$'
  const whole = host.startsWith('.') ? `*${host}` : host
  return `^${whole.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`
}

function pacRule(entry: string): PacRule | null {
  const subnet = parseBypassSubnet(entry)
  if (subnet) return { scheme: null, port: subnet.port, groups: subnet.groups, bits: subnet.bits }
  const [, scheme, rest] = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(.+)$/.exec(entry.toLowerCase()) ?? []
  // An address with several colons and no brackets is IPv6 as a whole, without a port.
  const parts = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(rest ?? '')
  const host = parts?.[1] ?? parts?.[2] ?? rest
  if (!host) return null
  return { scheme: scheme ?? null, port: parts?.[3] ?? null, host: hostPattern(host) }
}

/** `PROXY host:port` and the like, for the schemes a session's `proxyRules` name. */
function pacProxies(rules: string): { plain: string; secure: string } {
  const answer = (rule: string | undefined): string => {
    const parts = rule ? /^([a-z0-9]+):\/\/(.+)$/i.exec(rule) : null
    const type = parts && PAC_TYPES[parts[1]!.toLowerCase()]
    return parts && type ? `${type} ${parts[2]}` : 'DIRECT'
  }
  if (!/^https?=/.test(rules)) return { plain: answer(rules), secure: answer(rules) }
  const by = new Map(rules.split(';').map((part) => part.split('=', 2) as [string, string]))
  return { plain: answer(by.get('http')), secure: answer(by.get('https')) }
}

/** The domain an entry names with nothing else: no scheme, port, pattern, address or `<local>`. */
function plainDomain(entry: string): string | null {
  const name = /^\.?([^\s.:/*<>[\]-][^\s:/*<>[\]]*?)\.?$/.exec(entry)?.[1]
  return name && !addressGroups(name) ? name : null
}

/** The entries with a rule for each plain domain and one for its subdomains, none of them twice. */
function withSubdomains(entries: readonly string[]): string[] {
  const rules = new Map<string, string>()
  for (const entry of entries) {
    const domain = plainDomain(entry)
    for (const rule of domain ? [domain, `*.${domain}`] : [entry]) {
      const key = rule.toLowerCase()
      if (!rules.has(key)) rules.set(key, rule)
    }
  }
  return [...rules.values()]
}

/** A session's proxy with its bypass list in a form Chromium applies as the agent host does. */
export function withBypassRules(config: ProxyConfig): ProxyConfig {
  const entries = bypassEntries(config.proxyBypassRules ?? '')
  if (!config.proxyRules || entries.length === 0) return config
  const kept = withSubdomains(entries).filter(
    (entry) => !isBypassRange(entry) || parseBypassSubnet(entry),
  )
  if (!kept.some((entry) => parseBypassSubnet(entry)?.port)) {
    const rules = kept.map((entry) => {
      const subnet = parseBypassSubnet(entry)
      return subnet ? `${subnet.address}/${subnet.prefix}` : entry
    })
    return { ...config, proxyBypassRules: rules.join(',') }
  }
  const { plain, secure } = pacProxies(config.proxyRules)
  const rules = kept.map(pacRule).filter((rule) => rule !== null)
  const script = [
    `var RULES = ${JSON.stringify(rules)}`,
    `var PLAIN = ${JSON.stringify(plain)}`,
    `var SECURE = ${JSON.stringify(secure)}`,
    PAC_BODY,
  ].join('\n')
  return {
    mode: 'pac_script',
    pacScript: `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(script).toString('base64')}`,
  }
}
