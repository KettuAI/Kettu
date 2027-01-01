import { describe, expect, it } from 'vitest'
import { SESSION_ORGANIZATION_FEATURE } from './remote/protocol'
import {
  hostAdvertisesSessionOrganization,
  parseSessionOrganization,
  supportsSettle,
} from './session-organization'

const base = { origin: 'user', parentId: null }

describe('parseSessionOrganization', () => {
  it('keeps a settled time and a revision on a top-level user session', () => {
    expect(parseSessionOrganization({ ...base, settledAt: 50, organizationRevision: 3 })).toEqual({
      settledAt: 50,
      organizationRevision: 3,
    })
    expect(parseSessionOrganization(base)).toEqual({})
  })

  it('drops a settled time that cannot hold, keeping the revision', () => {
    for (const item of [
      { ...base, parentId: 'p' },
      { ...base, origin: 'routine' },
      { ...base, archivedAt: 9 },
      { ...base, pinnedAt: 9 },
      { ...base, side: { of: 'p' } },
    ]) {
      expect(parseSessionOrganization({ ...item, settledAt: 50, organizationRevision: 2 })).toEqual(
        { organizationRevision: 2 },
      )
    }
  })

  it('drops malformed values', () => {
    for (const settledAt of [-1, Number.NaN, Infinity, '50', null]) {
      expect(parseSessionOrganization({ ...base, settledAt })).toEqual({})
    }
    for (const organizationRevision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3', null]) {
      expect(parseSessionOrganization({ ...base, organizationRevision })).toEqual({})
    }
  })

  it('reads times as the stored session list does, so a pin at 0 still counts', () => {
    expect(parseSessionOrganization({ ...base, settledAt: 0 })).toEqual({ settledAt: 0 })
    expect(parseSessionOrganization({ ...base, settledAt: 5, pinnedAt: 0 })).toEqual({})
    expect(parseSessionOrganization({ ...base, settledAt: 5, archivedAt: 0 })).toEqual({})
  })
})

describe('supportsSettle', () => {
  it('takes only open top-level sessions the user started', () => {
    const summary = { parentId: null, origin: 'user', archivedAt: null }
    expect(supportsSettle(summary)).toBe(true)
    expect(supportsSettle({ ...summary, parentId: 'p' })).toBe(false)
    expect(supportsSettle({ ...summary, origin: 'bot_work' })).toBe(false)
    expect(supportsSettle({ ...summary, archivedAt: 3 })).toBe(false)
    expect(supportsSettle({ ...summary, side: { of: 'p' } })).toBe(false)
  })
})

describe('hostAdvertisesSessionOrganization', () => {
  it('trusts the desktop host and asks network hosts for the feature', () => {
    expect(hostAdvertisesSessionOrganization({ isWeb: false, hostId: null })).toBe(true)
    expect(
      hostAdvertisesSessionOrganization({
        isWeb: true,
        hostId: null,
        webOnline: true,
        webFeatures: [SESSION_ORGANIZATION_FEATURE],
      }),
    ).toBe(true)
    expect(
      hostAdvertisesSessionOrganization({
        isWeb: true,
        hostId: null,
        webOnline: false,
        webFeatures: [SESSION_ORGANIZATION_FEATURE],
      }),
    ).toBe(false)
    expect(hostAdvertisesSessionOrganization({ isWeb: true, hostId: null, webOnline: true })).toBe(
      false,
    )
    const remoteHosts = [
      { id: 'new', online: true, features: [SESSION_ORGANIZATION_FEATURE] },
      { id: 'old', online: true, features: ['session-existing-worktree'] },
      { id: 'off', online: false, features: [SESSION_ORGANIZATION_FEATURE] },
    ]
    const ask = (hostId: string) =>
      hostAdvertisesSessionOrganization({ isWeb: false, hostId, remoteHosts })
    expect(ask('new')).toBe(true)
    expect(ask('old')).toBe(false)
    expect(ask('off')).toBe(false)
    expect(ask('missing')).toBe(false)
  })
})
