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

/**
 * The browser's links: for a code with the Kettu relay the hosted HTTPS web client's first, which
 * works on any network with the account, unless Kettu's cloud is off here; for one with the
 * owner's own relay that relay's web client, when it serves one; then cleartext `http://` LAN
 * addresses only when `directWeb` is explicitly enabled, with the ones this computer found first.
 */
export function browserLinks(
  appLink: string | null,
  own: DirectAddress[],
  cloud: boolean,
  /** The owner's own relay, when the code carries it. */
  ownRelay: { url: string; web: boolean } | null,
  /** Whether the host serves the web client over cleartext HTTP on its direct port. */
  directWeb = false,
): { address: string; link: string; relay?: true }[] {
  const payload = appLink ? parsePairingLink(appLink) : null
  if (!payload) return []
  const owned = new Set(own.map(addressKey))
  const found = payload.addresses.filter((address) => !owned.has(addressKey(address)))
  const theirs = payload.addresses.filter((address) => owned.has(addressKey(address)))
  const hasOfficial = payload.relay?.urls.some((url) => url !== ownRelay?.url) ?? false
  const hosted = cloud && (!ownRelay || hasOfficial) ? hostedPairingLink(payload) : null
  const relayed = ownRelay?.web && payload.relay ? ownRelayPairingLink(payload, ownRelay.url) : null
  const direct = directWeb
    ? [...found, ...theirs].flatMap((address) => {
        const link = browserPairingLink(address, payload)
        return link ? [{ address: addressText(address), link }] : []
      })
    : []
  return [
    ...(hosted ? [{ address: new URL(HOSTED_WEB_URL).host, link: hosted }] : []),
    ...(relayed
      ? [{ address: new URL(ownRelay!.url).host, link: relayed, relay: true as const }]
      : []),
    ...direct,
  ]
}
