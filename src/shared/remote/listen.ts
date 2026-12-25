// Which of this computer's addresses direct connections listen on: every one, or only the network
// interfaces and addresses the owner picked. The settings, the command line and the environment all
// read them here; the remote host binds only addresses the system lists, so nothing here can name a
// wildcard.

import { isIpv4, isDirectHost } from './address'

/** An interface, whose addresses are followed as they change, or one address. */
export type DirectListenTarget =
  { interface: string; family?: DirectListenFamily } | { address: string }

export type DirectListenFamily = 'ipv4' | 'ipv6'

/** Every address when null; an empty list listens nowhere. */
export type DirectListen = DirectListenTarget[] | null

/** How many interfaces and addresses the owner may pick. */
export const MAX_LISTEN_TARGETS = 16

/** Windows names an interface as the owner may, up to this long. */
const MAX_INTERFACE_NAME = 256

/** An interface of the computer with the addresses direct connections can listen on. */
export interface ListenChoice {
  name: string
  addresses: string[]
}

/** One spelling per IP address, or null when `value` is not one. */
export function canonicalIp(value: string): string | null {
  if (isIpv4(value)) return value
  if (!value.includes(':') || !isDirectHost(value)) return null
  return URL.parse(`http://[${value}]/`)!.hostname.slice(1, -1)
}

/**
 * Whether a socket can be bound to this address alone: not a wildcard, an IPv4 address written as
 * IPv6, multicast, or a link-local IPv6 address, which means nothing without its interface.
 */
export function isListenAddress(value: string): boolean {
  const ip = canonicalIp(value)
  if (ip === null) return false
  if (!ip.includes(':')) {
    const first = Number(ip.split('.')[0])
    return first > 0 && first < 224
  }
  return ip !== '::' && !ip.startsWith('::ffff:') && !/^f(?:e[89ab]|f)/.test(ip)
}

function isInterfaceName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_INTERFACE_NAME &&
    value.trim() === value &&
    value !== '' &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f/,]/.test(value)
  )
}

/** The target as it is kept, or null when it is not one. */
export function parseListenTarget(value: unknown): DirectListenTarget | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { interface: name, family, address, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length > 0) return null
  if (address !== undefined) {
    if (name !== undefined || family !== undefined || typeof address !== 'string') return null
    return isListenAddress(address) ? { address: canonicalIp(address)! } : null
  }
  if (!isInterfaceName(name)) return null
  if (family === undefined) return { interface: name }
  return family === 'ipv4' || family === 'ipv6' ? { interface: name, family } : null
}

/**
 * What the owner types for a target: an IP address, an interface's name, or the name with `/ipv4`
 * or `/ipv6` for its addresses of that kind alone.
 */
export function parseListenText(text: string): DirectListenTarget | null {
  const trimmed = text.trim()
  const bare = /^\[(.+)\]$/.exec(trimmed)?.[1] ?? trimmed
  if (canonicalIp(bare) !== null) return parseListenTarget({ address: bare })
  // An address with something wrong in it is no interface's name.
  if (/^[\d.]+$/.test(trimmed) || /^\[|:.*:/.test(trimmed)) return null
  const [, name, family] = /^(.*?)(?:\/(ipv4|ipv6))?$/i.exec(trimmed) ?? []
  return parseListenTarget({
    interface: name,
    ...(family ? { family: family.toLowerCase() } : {}),
  })
}

/** A target as the owner types it, which is also one key per target. */
export function listenText(target: DirectListenTarget): string {
  if ('address' in target) return target.address
  return target.family ? `${target.interface}/${target.family}` : target.interface
}

/** What a patch or a command sets: each target valid, once, and few enough; else what is wrong. */
export function checkListen(value: unknown): DirectListen | string {
  if (value === null) return null
  if (!Array.isArray(value)) return 'must be null or a list of interfaces and addresses'
  if (value.length > MAX_LISTEN_TARGETS) return `may hold at most ${MAX_LISTEN_TARGETS} entries`
  const targets: DirectListenTarget[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const target = parseListenTarget(entry)
    if (!target) return 'may hold only names of interfaces and IP addresses, and no wildcard'
    if (seen.has(listenText(target))) return `names ${listenText(target)} twice`
    seen.add(listenText(target))
    targets.push(target)
  }
  return targets
}

/**
 * Reads a stored list leniently: what is not a target is dropped, and a value that is no list at
 * all listens nowhere, since a damaged restriction must never open every address.
 */
export function readListen(value: unknown): DirectListen {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) return []
  const targets = new Map<string, DirectListenTarget>()
  for (const entry of value) {
    const target = parseListenTarget(entry)
    if (target && targets.size < MAX_LISTEN_TARGETS) targets.set(listenText(target), target)
  }
  return [...targets.values()]
}

/** `KETTU_DIRECT_LISTEN` and `kettu direct listen`: `all`, or targets; null when one is not. */
export function parseListenWords(words: readonly string[]): { listen: DirectListen } | null {
  const all = words.some((word) => word.trim().toLowerCase() === 'all')
  if (all) return words.length === 1 ? { listen: null } : null
  const targets = words.map(parseListenText)
  if (targets.length === 0 || targets.some((target) => target === null)) return null
  const listen = checkListen(targets)
  return typeof listen === 'string' ? null : { listen }
}
