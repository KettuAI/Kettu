import { describe, expect, it } from 'vitest'
import {
  browserPairingLink,
  decodePairing,
  DUAL_RELAY_PAIRING_VERSION,
  encodePairing,
  hostedPairingLink,
  isPairingAttempt,
  isPairingState,
  MAX_PAIRING_ADDRESSES,
  MULTI_RELAY_PAIRING_VERSION,
  pairingCode,
  pairingLink,
  parseBrowserPairingLink,
  parsePairingLink,
  DIRECT_PAIRING_VERSION,
  ownRelayPairingLink,
  PAIRING_VERSION,
  PINNED_PAIRING_VERSION,
  type PairingPayload,
} from './pairing'
import vectors from './relay-vectors.json'

const hex = (text: string): Uint8Array =>
  Uint8Array.from(text.match(/../g)!, (byte) => parseInt(byte, 16))

const payload: PairingPayload = {
  version: DIRECT_PAIRING_VERSION,
  hostKey: Uint8Array.from({ length: 32 }, (_, i) => i),
  secret: Uint8Array.from({ length: 32 }, (_, i) => 255 - i),
  addresses: [
    { host: '192.168.1.8', port: 47821 },
    { host: 'fd3c:9a1e:5b20::8', port: 47821 },
    { host: 'frp.example.com', port: 60021 },
  ],
}

describe('pairing codes', () => {
  it('carry the version, key, secret and addresses in the fragment, in base64url', () => {
    const link = pairingLink(payload)
    expect(link.startsWith('https://kettu.sh/pair#')).toBe(true)
    const fragment = link.slice(link.indexOf('#') + 1)
    expect(fragment).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(parsePairingLink(link)).toEqual(payload)
  })

  it('takes a code without addresses', () => {
    const bare = { ...payload, addresses: [] }
    const text = encodePairing(bare)
    // The version, the key and the secret: 65 bytes.
    expect(text).toHaveLength(87)
    expect(decodePairing(text)).toEqual(bare)
  })

  it('carries at most 16 addresses', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ host: `10.0.0.${i}`, port: 1000 + i }))
    const decoded = decodePairing(encodePairing({ ...payload, addresses: many }))!
    expect(decoded.addresses).toEqual(many.slice(0, MAX_PAIRING_ADDRESSES))
  })

  it('refuses what is not a code of this version', () => {
    const text = encodePairing(payload)
    const bytes = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
      c.charCodeAt(0),
    )
    const encode = (b: Uint8Array) =>
      btoa(String.fromCharCode(...b))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    expect(decodePairing(encode(Uint8Array.of(4, ...bytes.subarray(1))))).toBeNull()
    expect(decodePairing(encode(Uint8Array.of(5, ...bytes.subarray(1))))).toBeNull()
    expect(decodePairing(encode(Uint8Array.of(6, ...bytes.subarray(1))))).toBeNull()
    expect(decodePairing(encode(bytes.subarray(0, 64)))).toBeNull()
    expect(decodePairing(encode(bytes.subarray(0, bytes.length - 1)))).toBeNull()
    expect(decodePairing('not base64!')).toBeNull()
    expect(parsePairingLink(`https://example.com/pair#${text}`)).toBeNull()
    expect(parsePairingLink('https://kettu.sh/pair')).toBeNull()
  })

  it('make a code without the relay as version 1, which devices that know only it read', () => {
    const text = encodePairing({ ...payload, version: PAIRING_VERSION })
    expect(atob(text.slice(0, 2) + '==').charCodeAt(0)).toBe(1)
    expect(decodePairing(text)).toEqual(payload)
  })

  it('carry the relay id and the relays from version 2, before the addresses', () => {
    const relayed: PairingPayload = {
      ...payload,
      version: PAIRING_VERSION,
      relay: {
        id: 'aeiscmkbkfqxdamrugy4dupb6e',
        urls: ['https://relay.kettu.sh', 'https://hk.relay.kettu.sh'],
      },
    }
    const text = encodePairing(relayed)
    expect(decodePairing(text)).toEqual(relayed)
    expect(decodePairing(encodePairing({ ...relayed, addresses: [] }))).toEqual({
      ...relayed,
      addresses: [],
    })
    // The version, the key, the secret, the id, the count and both origins.
    const bare = encodePairing({ ...relayed, addresses: [] })
    expect(bare.length).toBe(Math.ceil(((65 + 16 + 1 + 23 + 26) * 4) / 3))
  })

  it('refuse a relay part that is cut short or names no origin', () => {
    const relayed = encodePairing({
      ...payload,
      version: PAIRING_VERSION,
      addresses: [],
      relay: { id: 'aeiscmkbkfqxdamrugy4dupb6e', urls: ['https://relay.kettu.sh'] },
    })
    const bytes = Uint8Array.from(atob(relayed.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
      c.charCodeAt(0),
    )
    const encode = (b: Uint8Array) =>
      btoa(String.fromCharCode(...b))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    expect(decodePairing(encode(bytes.subarray(0, bytes.length - 3)))).toBeNull()
    const path = Uint8Array.from(bytes)
    path.set(new TextEncoder().encode('https://relay.kettu.s/'), 65 + 16 + 2)
    expect(decodePairing(encode(path))).toBeNull()
    expect(() =>
      encodePairing({
        ...payload,
        relay: { id: 'aeiscmkbkfqxdamrugy4dupb6e', urls: ['https://relay.kettu.sh/v1'] },
      }),
    ).toThrow()
    expect(() => encodePairing({ ...payload, relay: { id: 'NOT-AN-ID', urls: [] } })).toThrow()
  })

  it('carry a pinned relay as version 3, its pin after the relays', () => {
    const vector = vectors.ownRelay.pairing
    const pinned: PairingPayload = {
      version: PINNED_PAIRING_VERSION,
      hostKey: hex(vector.hostKey),
      secret: hex(vector.secret),
      relay: vector.relay,
      addresses: vector.addresses,
    }
    expect(encodePairing(pinned)).toBe(vector.text)
    expect(decodePairing(vector.text)).toEqual(pinned)
    // Without a pin the code stays version 2, which devices before the own relay read.
    const plain = encodePairing({
      ...pinned,
      relay: { id: vector.relay.id, urls: vector.relay.urls },
    })
    expect(atob(plain.slice(0, 2) + '==').charCodeAt(0)).toBe(PAIRING_VERSION)
    // A pin is cut short, or pins a relay a browser or a device reaches over plain http.
    expect(decodePairing(vector.text.slice(0, 160))).toBeNull()
    expect(() =>
      encodePairing({ ...pinned, relay: { ...vector.relay, urls: ['http://127.0.0.1:8798'] } }),
    ).toThrow()
    expect(() => encodePairing({ ...pinned, relay: { ...vector.relay, pin: 'AAAA' } })).toThrow()
  })

  it('give a browser the own relay’s web client, unless the relay is pinned', () => {
    const vector = vectors.ownRelay.pairing
    const code: PairingPayload = {
      version: PAIRING_VERSION,
      hostKey: hex(vector.hostKey),
      secret: hex(vector.secret),
      relay: { id: vector.relay.id, urls: ['https://relay.example.com'] },
      addresses: [],
    }
    const link = ownRelayPairingLink(code, 'https://relay.example.com')
    expect(link?.startsWith('https://relay.example.com/pair#')).toBe(true)
    expect(parseBrowserPairingLink(link!)).toEqual(code)
    expect(
      ownRelayPairingLink({ ...code, relay: vector.relay }, 'https://203.0.113.7:7443'),
    ).toBeNull()
  })

  it('carries both official and own relays as version 4 with exact binary layout', () => {
    const vector = vectors.ownRelay.pairing
    const pin = vector.relay.pin
    const hostKey = hex(vector.hostKey)
    const secret = hex(vector.secret)
    const relayId = vector.relay.id
    const decodeRaw = (text: string): Uint8Array =>
      Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

    // Dual relay with official origin + unpinned own relay + direct address.
    const dualUnpinned: PairingPayload = {
      version: DUAL_RELAY_PAIRING_VERSION,
      hostKey,
      secret,
      relay: {
        id: relayId,
        urls: ['https://relay.kettu.sh'],
        own: { url: 'https://relay.example.com' },
      },
      addresses: [{ host: '192.168.1.8', port: 47821 }],
    }
    const textUnpinned = encodePairing(dualUnpinned)
    const rawUnpinned = decodeRaw(textUnpinned)
    expect(rawUnpinned[0]).toBe(DUAL_RELAY_PAIRING_VERSION)
    // Header (65B) + relayId (16B) + urlCount (1B) + [22, 'https://relay.kettu.sh'] (23B)
    // + [25, 'https://relay.example.com'] (26B) + hasOwnPin=0 (1B) + addr (1+11+2 = 14B) = 146B
    expect(rawUnpinned.length).toBe(65 + 16 + 1 + 23 + 26 + 1 + 14)
    expect(rawUnpinned[81]).toBe(1)
    expect(rawUnpinned[82]).toBe(22)
    expect(rawUnpinned[82 + 23]).toBe(25)
    expect(rawUnpinned[82 + 23 + 26]).toBe(0)
    expect(decodePairing(textUnpinned)).toEqual(dualUnpinned)

    // Dual relay with multiple official origins + pinned bare-IP own relay + addresses.
    const dualPinned: PairingPayload = {
      version: DUAL_RELAY_PAIRING_VERSION,
      hostKey,
      secret,
      relay: {
        id: relayId,
        urls: ['https://relay.kettu.sh', 'https://hk.relay.kettu.sh'],
        own: { url: 'https://203.0.113.7:7443', pin },
      },
      addresses: vector.addresses,
    }
    const textPinned = encodePairing(dualPinned)
    const rawPinned = decodeRaw(textPinned)
    expect(rawPinned[0]).toBe(DUAL_RELAY_PAIRING_VERSION)
    expect(rawPinned[81]).toBe(2)
    const ownOffset = 82 + (1 + 22) + (1 + 25)
    expect(rawPinned[ownOffset]).toBe(24)
    expect(rawPinned[ownOffset + 1 + 24]).toBe(1)
    expect(decodePairing(textPinned)).toEqual(dualPinned)

    // Dual relay with 0 official URLs + own relay still encodes as v4.
    const zeroOfficial: PairingPayload = {
      version: DUAL_RELAY_PAIRING_VERSION,
      hostKey,
      secret,
      relay: {
        id: relayId,
        urls: [],
        own: { url: 'https://relay.example.com' },
      },
      addresses: [],
    }
    const textZero = encodePairing(zeroOfficial)
    expect(decodeRaw(textZero)[0]).toBe(DUAL_RELAY_PAIRING_VERSION)
    expect(decodeRaw(textZero)[81]).toBe(0)
    expect(decodePairing(textZero)).toEqual(zeroOfficial)

    // Own-only relay with urls === [own.url] stays v2/v3 for 100% backward compatibility.
    const ownOnlyPlain = encodePairing({
      version: PAIRING_VERSION,
      hostKey,
      secret,
      relay: {
        id: relayId,
        urls: ['https://relay.example.com'],
        own: { url: 'https://relay.example.com' },
      },
      addresses: [],
    })
    expect(decodeRaw(ownOnlyPlain)[0]).toBe(PAIRING_VERSION)

    const ownOnlyPinned = encodePairing({
      version: PINNED_PAIRING_VERSION,
      hostKey,
      secret,
      relay: {
        id: relayId,
        urls: ['https://203.0.113.7:7443'],
        pin,
        own: { url: 'https://203.0.113.7:7443', pin },
      },
      addresses: vector.addresses,
    })
    expect(decodeRaw(ownOnlyPinned)[0]).toBe(PINNED_PAIRING_VERSION)
    expect(ownOnlyPinned).toBe(vector.text)

    // ownRelayPairingLink produces an own-only v2 link for unpinned dual relay and null for pinned.
    const ownLink = ownRelayPairingLink(dualUnpinned, 'https://relay.example.com')
    expect(ownLink?.startsWith('https://relay.example.com/pair#')).toBe(true)
    expect(parseBrowserPairingLink(ownLink!)).toEqual({
      ...dualUnpinned,
      version: PAIRING_VERSION,
      relay: { id: relayId, urls: ['https://relay.example.com'] },
    })
    expect(ownRelayPairingLink(dualPinned, 'https://203.0.113.7:7443')).toBeNull()

    // Rejects invalid v4 binary encodings and inputs.
    const encodeRaw = (b: Uint8Array) =>
      btoa(String.fromCharCode(...b))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    const badPinFlag = Uint8Array.from(rawUnpinned)
    badPinFlag[82 + 23 + 26] = 2
    expect(decodePairing(encodeRaw(badPinFlag))).toBeNull()
    // Truncated own pin.
    expect(decodePairing(encodeRaw(rawPinned.subarray(0, ownOffset + 1 + 24 + 1 + 16)))).toBeNull()
    // Own url length = 0.
    const zeroOwnLen = Uint8Array.from(rawUnpinned)
    zeroOwnLen[82 + 23] = 0
    expect(decodePairing(encodeRaw(zeroOwnLen))).toBeNull()
    // Pin on non-https own relay is rejected on encode and decode.
    expect(() =>
      encodePairing({
        ...dualPinned,
        relay: {
          id: relayId,
          urls: ['https://relay.kettu.sh'],
          own: { url: 'http://127.0.0.1:8798', pin },
        },
      }),
    ).toThrow()
    // Construct a raw v4 buffer with http:// ownUrl and hasOwnPin = 1.
    const httpOwnUrl = new TextEncoder().encode('http://127.0.0.1:8798')
    const badHttpPin = new Uint8Array(82 + 1 + httpOwnUrl.length + 1 + 32)
    badHttpPin.set(rawZeroPrefix(rawUnpinned), 0)
    badHttpPin[81] = 0
    badHttpPin[82] = httpOwnUrl.length
    badHttpPin.set(httpOwnUrl, 83)
    badHttpPin[83 + httpOwnUrl.length] = 1
    expect(decodePairing(encodeRaw(badHttpPin))).toBeNull()
    expect(() =>
      encodePairing({
        ...dualPinned,
        relay: {
          id: relayId,
          urls: ['https://relay.kettu.sh'],
          own: { url: 'https://relay.example.com/path' },
        },
      }),
    ).toThrow()
    expect(() =>
      encodePairing({
        ...dualPinned,
        relay: {
          id: relayId,
          urls: ['https://relay.kettu.sh'],
          own: { url: 'https://203.0.113.7:7443', pin: 'AAAA' },
        },
      }),
    ).toThrow()

    function rawZeroPrefix(source: Uint8Array): Uint8Array {
      return source.subarray(0, 81)
    }
  })

  it('encodes and decodes multi-relay combination v5 payloads with exact binary layout', () => {
    const vector = vectors.ownRelay.pairing
    const pin = vector.relay.pin
    const hostKey = hex(vector.hostKey)
    const secret = hex(vector.secret)
    const relayId = vector.relay.id
    const decodeRaw = (text: string): Uint8Array =>
      Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
    const encodeRaw = (b: Uint8Array): string =>
      btoa(String.fromCharCode(...b))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')

    const multi: PairingPayload = {
      version: MULTI_RELAY_PAIRING_VERSION,
      hostKey,
      secret,
      relay: {
        id: relayId,
        urls: ['https://relay.kettu.sh', 'https://hk.relay.kettu.sh'],
        own: { url: 'https://relay-a.example.com' },
        owns: [
          { url: 'https://relay-a.example.com' },
          { url: 'https://203.0.113.7:7443', pin },
          { url: 'https://relay-c.example.com' },
        ],
        groups: ['official', 'community'],
        policy: {
          mode: 'priority',
          order: [
            'own:https://relay-a.example.com',
            'official',
            'own:https://203.0.113.7:7443',
            'community',
            'own:https://relay-c.example.com',
          ],
        },
      },
      addresses: [{ host: '192.168.1.8', port: 47821 }],
    }
    const text = encodePairing(multi)
    const raw = decodeRaw(text)
    expect(raw[0]).toBe(MULTI_RELAY_PAIRING_VERSION)
    // Flags: 0x01 (priority) | 0x02 (official) | 0x04 (community) = 0x07.
    expect(raw[81]).toBe(0x07)
    expect(raw[82]).toBe(2)
    expect(decodePairing(text)).toEqual(multi)

    // Auto mode with official-only group (0x02 flag, priority bit clear).
    const officialAuto: PairingPayload = {
      version: MULTI_RELAY_PAIRING_VERSION,
      hostKey,
      secret,
      relay: {
        id: relayId,
        urls: ['https://hk.relay.kettu.sh'],
        groups: ['official'],
        policy: { mode: 'auto', order: ['official'] },
      },
      addresses: [],
    }
    const officialAutoText = encodePairing(officialAuto)
    expect(decodeRaw(officialAutoText)[0]).toBe(MULTI_RELAY_PAIRING_VERSION)
    expect(decodeRaw(officialAutoText)[81]).toBe(0x02)
    expect(decodePairing(officialAutoText)).toEqual(officialAuto)

    // Own relays clamp at MAX_PAIRING_OWN_RELAYS (4) cleanly on encode.
    const sixOwns = Array.from({ length: 6 }, (_, i) => ({
      url: `https://relay-${i}.example.com`,
    }))
    const clamped = decodePairing(
      encodePairing({
        version: MULTI_RELAY_PAIRING_VERSION,
        hostKey,
        secret,
        relay: {
          id: relayId,
          urls: [],
          owns: sixOwns,
          groups: [],
          policy: { mode: 'priority', order: sixOwns.map((o) => `own:${o.url}`) },
        },
        addresses: [],
      }),
    )!
    expect(clamped.version).toBe(MULTI_RELAY_PAIRING_VERSION)
    expect(clamped.relay?.owns).toEqual(sixOwns.slice(0, 4))
    expect(clamped.relay?.own).toEqual(sixOwns[0])

    // Rejects malformed v5 buffers: unknown flag bits, invalid order token, truncated pin.
    const badFlags = Uint8Array.from(raw)
    badFlags[81] = 0x80
    expect(decodePairing(encodeRaw(badFlags))).toBeNull()
    expect(decodePairing(encodeRaw(raw.subarray(0, raw.length - 5)))).toBeNull()

    // Construct a v5 buffer referencing own index 2 when only 1 own relay is present.
    const ownUrlBytes = new TextEncoder().encode('https://relay-a.example.com')
    const badSlot = new Uint8Array(65 + 16 + 1 + 1 + 1 + 1 + ownUrlBytes.length + 1 + 1 + 1)
    badSlot.set(raw.subarray(0, 81), 0)
    badSlot[81] = 0x01
    badSlot[82] = 0 // officialCount
    badSlot[83] = 1 // ownCount
    badSlot[84] = ownUrlBytes.length
    badSlot.set(ownUrlBytes, 85)
    badSlot[85 + ownUrlBytes.length] = 0 // hasPin
    badSlot[86 + ownUrlBytes.length] = 1 // orderCount
    badSlot[87 + ownUrlBytes.length] = 0x12 // out-of-range own index 2
    expect(decodePairing(encodeRaw(badSlot))).toBeNull()
  })

  it('refuses to carry a host that is not one', () => {
    expect(() =>
      encodePairing({ ...payload, addresses: [{ host: 'https://x', port: 1 }] }),
    ).toThrow()
    expect(() => encodePairing({ ...payload, addresses: [{ host: 'x', port: 0 }] })).toThrow()
  })
})

describe('browser pairing links', () => {
  it('open the web client at a host address, the code in the fragment', () => {
    const link = browserPairingLink({ host: '192.168.1.8', port: 47821 }, payload)!
    expect(link.startsWith('http://192.168.1.8:47821/pair#')).toBe(true)
    expect(parseBrowserPairingLink(link)).toEqual(payload)
  })

  it('put an IPv6 address in brackets and leave out one with a zone', () => {
    const link = browserPairingLink({ host: 'fd3c:9a1e:5b20::8', port: 47821 }, payload)!
    expect(new URL(link).host).toBe('[fd3c:9a1e:5b20::8]:47821')
    expect(parseBrowserPairingLink(link)).toEqual(payload)
    expect(browserPairingLink({ host: 'fe80::1%en0', port: 47821 }, payload)).toBeNull()
  })

  it("take the app's link and a link through another address or https", () => {
    expect(parseBrowserPairingLink(`  ${pairingLink(payload)} `)).toEqual(payload)
    const code = encodePairing(payload)
    expect(parseBrowserPairingLink(`http://localhost:47821/pair#${code}`)).toEqual(payload)
    expect(parseBrowserPairingLink(`https://mac.tail1.ts.net/pair#${code}`)).toEqual(payload)
  })

  it('open the hosted web client only for a code with the relay', () => {
    expect(hostedPairingLink(payload)).toBeNull()
    const relayed: PairingPayload = {
      ...payload,
      version: PAIRING_VERSION,
      relay: { id: 'aeiscmkbkfqxdamrugy4dupb6e', urls: ['https://relay.kettu.sh'] },
    }
    const link = hostedPairingLink(relayed)!
    expect(link.startsWith('https://app.kettu.sh/pair#')).toBe(true)
    expect(parseBrowserPairingLink(link)).toEqual(relayed)
  })

  it('refuse other pages, schemes and broken codes', () => {
    const code = encodePairing(payload)
    expect(parseBrowserPairingLink(`http://localhost:47821/#${code}`)).toBeNull()
    expect(parseBrowserPairingLink(`ftp://localhost/pair#${code}`)).toBeNull()
    expect(parseBrowserPairingLink('http://localhost:47821/pair#')).toBeNull()
    expect(parseBrowserPairingLink('http://localhost:47821/pair#abc')).toBeNull()
    expect(parseBrowserPairingLink('not a link')).toBeNull()
  })
})

describe('out-of-band pairing verification codes', () => {
  it('derives deterministic zero-padded 6-digit codes from 32-byte handshake hashes', async () => {
    // Test vectors: SHA-256(UTF8("kettu-link-pair-code/1") || handshakeHash),
    // first 4 bytes as uint32 big-endian modulo 1,000,000, zero-padded to 6 digits.
    expect(await pairingCode(new Uint8Array(32).fill(0x01))).toBe('275808')
    expect(await pairingCode(Uint8Array.from({ length: 32 }, (_, i) => i))).toBe('573037')
    expect(await pairingCode(new Uint8Array(32).fill(0x00))).toBe('497576')
    // Preserves leading zeros.
    expect(await pairingCode(new Uint8Array(32).fill(0x04))).toBe('098632')
  })

  it('rejects handshake hashes that are not 32 bytes', async () => {
    await expect(pairingCode(new Uint8Array(31))).rejects.toThrow(RangeError)
    await expect(pairingCode(new Uint8Array(33))).rejects.toThrow(RangeError)
  })

  it('validates optional 6-digit code and attempt nonce on confirm PairingState', () => {
    const device = {
      name: 'iPhone',
      model: 'iPhone 17',
      kind: 'ios',
      platform: 'ios',
      known: false,
    }
    expect(isPairingAttempt('abc123_-XYZ')).toBe(true)
    expect(isPairingAttempt('')).toBe(false)
    expect(isPairingAttempt('bad space')).toBe(false)
    expect(isPairingAttempt('a'.repeat(65))).toBe(false)
    expect(isPairingAttempt(42)).toBe(false)

    expect(isPairingState({ state: 'confirm', device })).toBe(true)
    expect(isPairingState({ state: 'confirm', device, code: '098632' })).toBe(true)
    expect(isPairingState({ state: 'confirm', device, code: '098632', attempt: 'att_1-A' })).toBe(
      true,
    )
    expect(isPairingState({ state: 'confirm', device, code: '12345' })).toBe(false)
    expect(isPairingState({ state: 'confirm', device, code: '1234567' })).toBe(false)
    expect(isPairingState({ state: 'confirm', device, code: 'abcdef' })).toBe(false)
    expect(isPairingState({ state: 'confirm', device, code: 123456 })).toBe(false)
    expect(isPairingState({ state: 'confirm', device, attempt: '' })).toBe(false)
    expect(isPairingState({ state: 'confirm', device, attempt: 'bad attempt' })).toBe(false)
    expect(isPairingState({ state: 'confirm', device, attempt: 123 })).toBe(false)
  })
})
