import { describe, expect, it } from 'vitest'
import {
  DIRECT_PAIRING_VERSION,
  HOSTED_WEB_URL,
  PAIRING_VERSION,
  pairingLink,
  type PairingPayload,
} from '@shared/remote/pairing'
import { browserLinks } from './pair-links'

const BASE: PairingPayload = {
  version: DIRECT_PAIRING_VERSION,
  hostKey: Uint8Array.from({ length: 32 }, (_, i) => i + 1),
  secret: Uint8Array.from({ length: 32 }, (_, i) => 255 - i),
  addresses: [
    { host: '192.168.1.8', port: 47821 },
    { host: 'frp.example.com', port: 60021 },
  ],
}

const RELAYED: PairingPayload = {
  ...BASE,
  version: PAIRING_VERSION,
  relay: {
    id: 'aeiscmkbkfqxdamrugy4dupb6e',
    urls: ['https://relay.kettu.sh'],
  },
}

describe('browserLinks', () => {
  it('omits cleartext http:// LAN links by default when directWeb is false', () => {
    const directOnly = pairingLink(BASE)
    expect(browserLinks(directOnly, [], true, null)).toEqual([])
    expect(browserLinks(directOnly, [], true, null, false)).toEqual([])

    const relayedLink = pairingLink(RELAYED)
    const links = browserLinks(relayedLink, [], true, null, false)
    expect(links).toHaveLength(1)
    expect(links[0]!.address).toBe(new URL(HOSTED_WEB_URL).host)
    expect(links[0]!.link.startsWith(`${HOSTED_WEB_URL}/pair#`)).toBe(true)
    expect(links.some((item) => item.link.startsWith('http://'))).toBe(false)
  })

  it('prefers the HTTPS hosted web client first and includes LAN http:// links only when directWeb is true', () => {
    const relayedLink = pairingLink(RELAYED)
    const own = [{ host: 'frp.example.com', port: 60021 }]
    const links = browserLinks(relayedLink, own, true, null, true)
    expect(links.map((item) => item.address)).toEqual([
      new URL(HOSTED_WEB_URL).host,
      '192.168.1.8:47821',
      'frp.example.com:60021',
    ])
    expect(links[0]!.link.startsWith(`${HOSTED_WEB_URL}/pair#`)).toBe(true)
    expect(links[1]!.link.startsWith('http://192.168.1.8:47821/pair#')).toBe(true)
    expect(links[2]!.link.startsWith('http://frp.example.com:60021/pair#')).toBe(true)
  })

  it('keeps an own HTTPS relay web client link when directWeb is false while omitting LAN http:// links', () => {
    const ownPayload: PairingPayload = {
      ...BASE,
      version: PAIRING_VERSION,
      relay: {
        id: 'aeiscmkbkfqxdamrugy4dupb6e',
        urls: ['https://relay.example.com'],
      },
    }
    const links = browserLinks(
      pairingLink(ownPayload),
      [],
      false,
      { url: 'https://relay.example.com', web: true },
      false,
    )
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({
      address: 'relay.example.com',
      relay: true,
    })
    expect(links[0]!.link.startsWith('https://relay.example.com/pair#')).toBe(true)
  })

  it('omits the hosted web client when cloud is disabled', () => {
    const relayedLink = pairingLink(RELAYED)
    expect(browserLinks(relayedLink, [], false, null, false)).toEqual([])
    const withDirectWeb = browserLinks(relayedLink, [], false, null, true)
    expect(withDirectWeb.map((item) => item.address)).toEqual([
      '192.168.1.8:47821',
      'frp.example.com:60021',
    ])
  })
})
