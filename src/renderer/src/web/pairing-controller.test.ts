import { describe, expect, it, vi } from 'vitest'
import {
  browserPairingLink,
  DIRECT_PAIRING_VERSION,
  encodePairing,
  pairingLink,
  type PairingPayload,
} from '@shared/remote/pairing'
import {
  linkPairingCopyKeys,
  PairingController,
  shortCodeRedeemerFor,
  type PairingStateSnapshot,
} from './pairing-controller'

function makePayload(seed: number): PairingPayload {
  return {
    version: DIRECT_PAIRING_VERSION,
    hostKey: new Uint8Array(32).fill(seed),
    secret: new Uint8Array(32).fill(seed + 1),
    addresses: [{ host: '192.168.1.20', port: 7391 }],
  }
}

describe('web pairing copy keys and short-code cloud isolation', () => {
  it('selects link-only copy keys on self-hosted builds and short-code copy keys on hosted builds', () => {
    expect(linkPairingCopyKeys(false)).toEqual({
      toggle: 'pair.linkToggle',
      label: 'pair.linkLabel',
      placeholder: 'pair.linkPlaceholder',
      invalid: 'pair.notLink',
    })

    expect(linkPairingCopyKeys(true)).toEqual({
      toggle: 'pair.linkToggleHosted',
      label: 'pair.linkLabelHosted',
      placeholder: 'pair.linkPlaceholderHosted',
      invalid: 'pair.notLinkHosted',
    })
  })

  it('omits short-code redemption on non-hosted builds and rejects 8-character codes locally', () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('self-hosted web builds must not contact cloud account endpoints')
    })
    expect(shortCodeRedeemerFor(null, fetchMock)).toBeUndefined()
    expect(shortCodeRedeemerFor(undefined, fetchMock)).toBeUndefined()
    expect(shortCodeRedeemerFor('   ', fetchMock)).toBeUndefined()

    const payload = makePayload(10)
    const snapshots: PairingStateSnapshot[] = []
    const pairedPayloads: PairingPayload[] = []
    const selfHostedRedeemer = shortCodeRedeemerFor(null, fetchMock)
    const controller = new PairingController({
      initial: null,
      onPair: async (next) => {
        pairedPayloads.push(next)
        return true
      },
      ...(selfHostedRedeemer ? { redeemShortCode: selfHostedRedeemer } : {}),
      onChange: (next) => snapshots.push(next),
      location: null,
      target: null,
    })

    controller.start()
    controller.setLink('K7M9-P4X2')
    snapshots.length = 0
    controller.submitLink()

    // Rejected synchronously with no connecting flash, no pairing call, and zero cloud fetches.
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.invalid).toBe(true)
    expect(snapshots[0]?.progress).toBeNull()
    expect(pairedPayloads).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()

    // Full pairing URLs still work normally on self-hosted builds.
    const directUrl = browserPairingLink(payload.addresses[0]!, payload)!
    controller.setLink(directUrl)
    controller.submitLink()
    expect(pairedPayloads).toEqual([payload])

    const relayUrl = `https://relay.example.com/pair#${encodePairing(payload)}`
    controller.setLink(relayUrl)
    controller.submitLink()
    expect(pairedPayloads).toEqual([payload, payload])

    controller.dispose()
  })

  it('redeems 8-character short codes on hosted builds and maps not_found to void', async () => {
    const payload = makePayload(42)
    const redeemedUrl = pairingLink(payload)
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://account.test/api/v1/pairing-codes/redeem')
      const body = JSON.parse(String(init.body)) as { code: string }
      if (body.code === 'K7M9-P4X2') {
        return new Response(JSON.stringify({ link: redeemedUrl, expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(null, { status: 404 })
    })

    const pairedPayloads: PairingPayload[] = []
    const hostedRedeemer = shortCodeRedeemerFor('https://account.test/', fetchMock)
    expect(hostedRedeemer).toBeDefined()
    const controller = new PairingController({
      initial: null,
      onPair: async (next) => {
        pairedPayloads.push(next)
        return true
      },
      ...(hostedRedeemer ? { redeemShortCode: hostedRedeemer } : {}),
      onChange: () => {},
      location: null,
      target: null,
    })

    controller.start()
    controller.setLink('k7m9 p4x2')
    controller.submitLink()
    await vi.waitFor(() => {
      expect(pairedPayloads).toEqual([payload])
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    controller.setLink('R8N3-W5Q9')
    controller.submitLink()
    await vi.waitFor(() => {
      expect(controller.snapshot.progress).toEqual({ state: 'failed', reason: 'void' })
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(controller.snapshot.linkOpen).toBe(true)

    controller.dispose()
  })
})
