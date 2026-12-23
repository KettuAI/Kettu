// The address ranges in a "No proxy for" list, a NO_PROXY variable or the system's exceptions:
// `10.0.0.0/8`, `fc00::/7`, and either with a port, `10.0.0.0/8:8080` or `[fc00::]/7:8080`. The
// desktop's sessions, the agent host, the daemon and Settings all read them here, so they agree on
// what a range covers and on which entries are none. Only an address is ever matched against one:
// a name is not looked up to see where it leads.

import { parseIpv6, parseStrictDottedIpv4 } from './network-host'

export interface BypassSubnet {
  /** As written, without brackets. */
  address: string
  /** As written: up to 32 for IPv4 and 128 for IPv6. */
  prefix: number
  port: string | null
  /** The address as eight 16-bit groups; an IPv4 one as `::ffff:a.b.c.d`. */
  groups: readonly number[]
  /** How many bits of `groups` count. */
  bits: number
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
const RANGE = /^(?:\[([^[\]/]+)\]|([^[\]/]+))\/(\d{1,3})(?::(\d{1,5}))?$/
const RANGE_IN_BRACKETS = /^\[([^[\]/]+)\/(\d{1,3})\](?::(\d{1,5}))?$/

/** The entries of a list, which commas, semicolons and line breaks separate. */
export function bypassEntries(list: string): string[] {
  return list
    .split(/[,;\r\n]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/** Whether an entry is meant as a range: nothing else in a list holds a slash after a scheme. */
export function isBypassRange(entry: string): boolean {
  return entry.replace(SCHEME, '').includes('/')
}

/** An address as eight groups, or null for a name. */
export function addressGroups(host: string): number[] | null {
  const v4 = parseStrictDottedIpv4(host)
  if (v4) return [0, 0, 0, 0, 0, 0xffff, (v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]]
  const v6 = parseIpv6(host)
  return v6 && !v6.hasZone ? v6.groups : null
}

/** The range an entry names, or null when it is written wrong. */
export function parseBypassSubnet(entry: string): BypassSubnet | null {
  const plain = RANGE.exec(entry)
  const inside = plain ? null : RANGE_IN_BRACKETS.exec(entry)
  if (!plain && !inside) return null
  const bracketed = plain ? plain[1] : inside![1]
  const address = (bracketed ?? plain![2]!).toLowerCase()
  const prefix = Number(plain ? plain[3] : inside![2])
  const port = (plain ? plain[4] : inside![3]) ?? null
  const v4 = !address.includes(':')
  if (v4 && bracketed !== undefined) return null
  if (prefix > (v4 ? 32 : 128)) return null
  if (port !== null && (Number(port) < 1 || Number(port) > 65_535)) return null
  const groups = addressGroups(address)
  if (!groups) return null
  return {
    address,
    prefix,
    port: port === null ? null : String(Number(port)),
    groups,
    bits: v4 ? prefix + 96 : prefix,
  }
}

export function subnetHolds(
  subnet: Pick<BypassSubnet, 'groups' | 'bits'>,
  address: readonly number[],
): boolean {
  return subnet.groups.every((group, index) => {
    const left = 16 - Math.min(16, Math.max(0, subnet.bits - index * 16))
    return (group ^ address[index]!) >> left === 0
  })
}

/** The entries of a list that are meant as a range but name none, and so have no effect. */
export function wrongBypassRanges(list: string): string[] {
  return bypassEntries(list).filter((entry) => isBypassRange(entry) && !parseBypassSubnet(entry))
}

/** Whether a list holds a range that has an effect. */
export function hasBypassRange(list: string): boolean {
  return bypassEntries(list).some((entry) => parseBypassSubnet(entry) !== null)
}
