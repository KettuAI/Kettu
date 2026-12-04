import { describe, expect, it } from 'vitest'
import type { PairGroup } from '@shared/remote/discovery'
import { nextShownDiscovery, type DiscoveryEntry } from './discovery-queue'

function makeEntry(
  hostId: string | null,
  requestId: number,
  options: { code?: string; group?: PairGroup } = {},
): DiscoveryEntry {
  return {
    key: `${hostId ?? 'local'}:${requestId}`,
    hostId,
    requestId,
    request: {
      state: 'confirm',
      device: {
        name: 'My iPhone',
        kind: 'ios',
        platform: 'iOS 26',
        model: 'iPhone 17 Pro',
        known: false,
      },
      code: options.code ?? '123456',
      startedAt: 1_000,
      expiresAt: 121_000,
      deviceConfirmed: false,
      transcript: {
        hash: `hash-${hostId ?? 'local'}-${requestId}`,
        hostNonce: `host-${requestId}`,
        deviceNonce: `device-${requestId}`,
      },
      ...(options.group ? { group: options.group } : {}),
    },
  }
}

describe('nextShownDiscovery', () => {
  it('returns null when no requests are pending', () => {
    expect(nextShownDiscovery([], new Map())).toBeNull()
  })

  it('returns a single remote host request as-is when ungrouped', () => {
    const entry = makeEntry('linux-1', 10)
    expect(nextShownDiscovery([entry], new Map([['linux-1', 'relay-1']]))).toEqual({
      entries: [entry],
      group: null,
    })
  })

  it('batches remote host requests belonging to the same PairGroup in group host order', () => {
    const group: PairGroup = { id: 'grp-1', hosts: ['relay-a', 'relay-b'] }
    const entryB = makeEntry('linux-b', 2, { group })
    const entryA = makeEntry('linux-a', 1, { group })
    const relayIds = new Map([
      ['linux-a', 'relay-a'],
      ['linux-b', 'relay-b'],
    ])

    expect(nextShownDiscovery([entryB, entryA], relayIds)).toEqual({
      entries: [entryA, entryB],
      group,
    })
  })

  it('falls back to the oldest individual request when only part of a PairGroup is paired here', () => {
    const group: PairGroup = { id: 'grp-partial', hosts: ['relay-a', 'relay-b'] }
    const entryA = makeEntry('linux-a', 1, { group })
    const relayIds = new Map([['linux-a', 'relay-a']])

    expect(nextShownDiscovery([entryA], relayIds)).toEqual({
      entries: [entryA],
      group: null,
    })
  })

  it('never batches local host requests with remote host group requests', () => {
    const group: PairGroup = { id: 'grp-local', hosts: ['relay-a', 'relay-b'] }
    const localEntry = makeEntry(null, 1, { group })
    const remoteEntry = makeEntry('linux-b', 2, { group })
    const relayIds = new Map([['linux-b', 'relay-b']])

    expect(nextShownDiscovery([localEntry, remoteEntry], relayIds)).toEqual({
      entries: [localEntry],
      group: null,
    })
  })
})
