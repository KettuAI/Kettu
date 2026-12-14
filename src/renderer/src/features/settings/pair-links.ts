// The links a browser opens a pairing code with, one for each of the host's addresses.

import { addressKey, addressText } from '@shared/remote/address'
import {
  browserPairingLink,
  HOSTED_WEB_URL,
  hostedPairingLink,
  ownRelayPairingLink,
  parsePairingLink,
} from '@shared/remote/pairing'
import type { DirectAddress } from '@shared/remote/protocol'
import { relayOrigin } from '@shared/remote/relay'

export interface OwnRelayLinkSource {
  url: string
  web: boolean
  name?: string | null
}

/**
 * The browser's links: for a code with a Kettu cloud relay the hosted HTTPS web client's first,
 * which works on any network with the account, unless Kettu's cloud is off here; for any enabled
 * self-hosted relay serving the web client, its pairing link; then cleartext `http://` LAN
 * addresses only when `directWeb` is explicitly enabled, with the ones this computer found first.
 */
export function browserLinks(
  appLink: string | null,
  own: DirectAddress[],
  cloud: boolean,
  /** Enabled self-hosted relay(s) reported by the host, when the code carries them. */
  ownRelay: OwnRelayLinkSource | readonly OwnRelayLinkSource[] | null,
  /** Whether the host serves the web client over cleartext HTTP on its direct port. */
  directWeb = false,
): { address: string; link: string; relay?: true }[] {
  const payload = appLink ? parsePairingLink(appLink) : null
  if (!payload) return []
  const owned = new Set(own.map(addressKey))
  const found = payload.addresses.filter((address) => !owned.has(addressKey(address)))
  const theirs = payload.addresses.filter((address) => owned.has(addressKey(address)))
  const ownList: readonly OwnRelayLinkSource[] = Array.isArray(ownRelay)
    ? ownRelay
    : ownRelay
      ? [ownRelay]
      : []
  const ownOrigins = new Set(ownList.map((entry) => relayOrigin(entry.url) ?? entry.url))
  const hasOfficial =
    payload.relay?.urls.some((url) => !ownOrigins.has(relayOrigin(url) ?? url)) ?? false
  const hosted = cloud && (ownList.length === 0 || hasOfficial) ? hostedPairingLink(payload) : null
  const relayed: { address: string; link: string; relay: true }[] = []
  const seenRelayed = new Set<string>()
  if (payload.relay) {
    for (const entry of ownList) {
      if (!entry.web) continue
      const origin = relayOrigin(entry.url) ?? entry.url
      if (seenRelayed.has(origin)) continue
      seenRelayed.add(origin)
      const link = ownRelayPairingLink(payload, entry.url)
      if (!link) continue
      const host = URL.parse(entry.url)?.host ?? entry.url
      relayed.push({
        address: entry.name?.trim() ? `${entry.name.trim()} (${host})` : host,
        link,
        relay: true,
      })
    }
  }
  const direct = directWeb
    ? [...found, ...theirs].flatMap((address) => {
        const link = browserPairingLink(address, payload)
        return link ? [{ address: addressText(address), link }] : []
      })
    : []
  return [
    ...(hosted ? [{ address: new URL(HOSTED_WEB_URL).host, link: hosted }] : []),
    ...relayed,
    ...direct,
  ]
}
