// The hosts the hosted web client paired with, kept for each Kettu account apart, so another account
// signed in on the same browser never lists them; and how it reaches one, through the relays it
// signs in to. The account's tokens go only to the project's relays.

import type { Platform } from '@shared/platform'
import type { RelayProblem } from '@shared/remote/hosts'
import { trustedRelay, type HostRelay } from '@shared/remote/relay'
import { dialRelay, type RelayAttempt, type RelayEndpoint } from '@shared/remote/relay-device'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import type { Dial } from '@shared/remote/link'
import { HOSTED_STORE, run } from '../storage'
import { openIfLocked, sealIfLocked } from '../lock-session'
import { relayUrl } from './config'

export interface HostedHost {
  /** The host's X25519 public key, which every handshake is encrypted to. */
  hostKey: Uint8Array
  relay: HostRelay
  /** The host's name and this browser's name there, as the last welcome said. */
  name: string
  deviceName: string
  /** The Kettu account the last welcome named, null for none; absent before accounts were kept. */
  account?: string | null
  /** The host turned this browser away as another account's, until its next welcome. */
  otherAccount?: true
  /** The name this browser shows for the host in place of its own. */
  displayName?: string
  /** As the last welcome said, and when; shown while the host is not connected. */
  platform?: Platform
  version?: string
  lastOnlineAt?: number
}

/** Whether a host is folded away as another account's than the one signed in to now. */
export function foldedHosted(host: HostedHost, accountId: string): boolean {
  if (host.otherAccount) return true
  return host.account !== undefined && host.account !== null && host.account !== accountId
}

export interface AccountHosts {
  hosts: HostedHost[]
  /** The relay id of the home, the host the page opens with. */
  current: string | null
}

/** How long the relays have to join a host. */
const RELAY_TIMEOUT_MS = 15_000

const recordOf = (accountId: string): string => `hosts:${accountId}`

function isHostedHost(value: unknown): value is HostedHost {
  const host = value as Partial<HostedHost> | null
  return (
    host?.hostKey instanceof Uint8Array &&
    typeof host.relay?.id === 'string' &&
    Array.isArray(host.relay.urls) &&
    typeof host.name === 'string' &&
    typeof host.deviceName === 'string'
  )
}

export async function loadHosts(accountId: string): Promise<AccountHosts> {
  const raw = await run('readonly', (store) => store.get(recordOf(accountId)), HOSTED_STORE)
  const value = (await openIfLocked(raw)) as Partial<AccountHosts> | undefined
  const hosts = Array.isArray(value?.hosts) ? value.hosts.filter(isHostedHost) : []
  const current = typeof value?.current === 'string' ? value.current : null
  return { hosts, current: hosts.some((h) => h.relay.id === current) ? current : null }
}

export async function saveHosts(accountId: string, hosts: AccountHosts): Promise<void> {
  const stored = await sealIfLocked(hosts)
  await run('readwrite', (store) => store.put(stored, recordOf(accountId)), HOSTED_STORE)
}

let updating: Promise<unknown> = Promise.resolve()

/**
 * Changes what is kept now, one change after another, so a page never puts back what another tab
 * added or removed since it read the list.
 */
export function updateHosts(
  accountId: string,
  change: (hosts: AccountHosts) => AccountHosts,
): Promise<void> {
  const updated = updating.then(async () =>
    saveHosts(accountId, change(await loadHosts(accountId))),
  )
  updating = updated.catch(() => {})
  return updated
}

/** Whether both are the same computer, whatever its relay or name became. */
export function sameHost(a: HostedHost, b: HostedHost): boolean {
  return (
    a.hostKey.length === b.hostKey.length && a.hostKey.every((byte, i) => byte === b.hostKey[i])
  )
}

/** The hosts with `host` added, or put in place of the same one; the page's home stays. */
export function withHost(hosts: AccountHosts, host: HostedHost): AccountHosts {
  const others = hosts.hosts.filter((h) => h.relay.id !== host.relay.id && !sameHost(h, host))
  const home = currentHost(hosts)
  return { hosts: [...others, host], current: home?.relay.id ?? host.relay.id }
}

/** The hosts with what is known of `host` in its place. */
export function replacedHost(hosts: AccountHosts, host: HostedHost): AccountHosts {
  const was = hosts.hosts.find((h) => sameHost(h, host))
  return {
    hosts: hosts.hosts.map((h) => (h === was ? host : h)),
    current: was && hosts.current === was.relay.id ? host.relay.id : hosts.current,
  }
}

/** The hosts without `host`; the first of the rest is the home when it was. */
export function withoutHost(hosts: AccountHosts, host: HostedHost): AccountHosts {
  const rest = hosts.hosts.filter((h) => !sameHost(h, host))
  const current = rest.some((h) => h.relay.id === hosts.current) ? hosts.current : null
  return { hosts: rest, current: current ?? rest[0]?.relay.id ?? null }
}

/** The home: the one chosen last, else the first. */
export function currentHost(hosts: AccountHosts): HostedHost | null {
  return hosts.hosts.find((h) => h.relay.id === hosts.current) ?? hosts.hosts[0] ?? null
}

/** Why the relay did not join a host, which the dial rejects with. */
export class RelayMiss extends Error {
  constructor(readonly problem: RelayProblem) {
    super(`The relay did not reach the host: ${problem}`)
    this.name = 'RelayMiss'
  }
}

/** The relay regions as a dial uses them: ranked, and told how each try went. */
export interface DialRegions {
  /** The relays to try, in order, of those the host named. */
  endpoints(hostId: string, named: string[]): RelayEndpoint[]
  dialed(url: string, outcome: RelayAttempt): void
  /** The region a connection joined through drains; `leave` closes that connection. */
  drained(url: string, leave: () => void): void
}

/** The project's relays among those a host named, the main one included. */
export function namedRelays(relay: HostRelay): string[] {
  return [...new Set([...relay.urls, relayUrl])].filter((url) => trustedRelay(url, relayUrl))
}

/**
 * Wraps `regions` so endpoints explicitly confirmed to host the target (such as live `/v1/hosts`
 * discovery results or a fresh pairing code) are dialed before speculative cold-start regions,
 * while preserving relative ordering within each group and keeping all fallback endpoints.
 */
export function prioritizeRelays(regions: DialRegions, confirmed: readonly string[]): DialRegions {
  if (confirmed.length === 0) return regions
  const known = new Set(confirmed)
  return {
    endpoints: (hostId, named) => {
      const all = regions.endpoints(hostId, named)
      const primary = all.filter((endpoint) => known.has(endpoint.url))
      if (primary.length === 0 || primary.length === all.length) return all
      const fallback = all.filter((endpoint) => !known.has(endpoint.url))
      return [...primary, ...fallback]
    },
    dialed: (url, outcome) => regions.dialed(url, outcome),
    drained: (url, leave) => regions.drained(url, leave),
  }
}

/**
 * Dials the host through its relays, the project's main one included, with the token `token`
 * gives; `missed` hears why a try did not join. `regions` says which relays that token may go to,
 * the host's regions first in the order of the whole path.
 */
export function relayDial(
  relay: HostRelay,
  token: () => Promise<string | null>,
  missed: (problem: RelayProblem | null) => void,
  regions: DialRegions,
  signal?: AbortSignal,
): Dial {
  const named = namedRelays(relay)
  return async () => {
    if (signal?.aborted) throw new DOMException('The request was aborted', 'AbortError')
    const access = await token()
    if (signal?.aborted) throw new DOMException('The request was aborted', 'AbortError')
    // Asked after the token, which says which relays may get it.
    const endpoints = regions.endpoints(relay.id, named)
    // When signed out, still allow dialing any usable tokenless own-relay endpoint on a dual-relay host.
    const usable = access ? endpoints : endpoints.filter((endpoint) => endpoint.token === null)
    if (!access && usable.length === 0) {
      missed('signed_out')
      throw new RelayMiss('signed_out')
    }
    let joined: Transport | null = null
    const result = await dialRelay({
      relays: usable,
      id: relay.id,
      token: access,
      openSocket: (url) => new WebSocket(url),
      timeoutMs: RELAY_TIMEOUT_MS,
      attempted: (url, outcome) => regions.dialed(url, outcome),
      drained: (url) => regions.drained(url, () => joined?.close()),
      ...(signal ? { signal } : {}),
    })
    if (result.kind === 'aborted') {
      throw new DOMException('The request was aborted', 'AbortError')
    }
    if (result.kind === 'joined') {
      missed(null)
      joined = await webSocketTransport(result.socket, true)
      return joined
    }
    const problem: RelayProblem =
      result.kind === 'offline'
        ? 'host_offline'
        : result.kind === 'forbidden'
          ? 'wrong_account'
          : 'unreachable'
    missed(problem)
    throw new RelayMiss(problem)
  }
}
