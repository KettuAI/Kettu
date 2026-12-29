import { describe, expect, it } from 'vitest'
import {
  resolveHostScopeBar,
  resolveRemoteAccessSummary,
  waitingElsewhereCount,
} from './computer-switcher'

describe('waitingElsewhereCount', () => {
  const hosts = [
    { id: 'mini', away: false },
    { id: 'build', away: false },
    { id: 'pc', away: true },
  ]
  const counts: Record<string, number> = {
    '': 2,
    mini: 1,
    build: 3,
    pc: 4,
  }
  const waitingOf = (id: string | null) => counts[id ?? ''] ?? 0

  it('returns 0 when every computer is shown', () => {
    expect(waitingElsewhereCount(waitingOf, hosts, [null, 'mini', 'build', 'pc'])).toBe(0)
  })

  it('sums waiting work on other online computers when viewing one computer', () => {
    // Viewing self: mini (1) + build (3) count; offline pc (4) does not.
    expect(waitingElsewhereCount(waitingOf, hosts, [null])).toBe(4)
    // Viewing mini: self (2) + build (3) count; offline pc (4) does not.
    expect(waitingElsewhereCount(waitingOf, hosts, ['mini'])).toBe(5)
    // Viewing offline pc: self (2) + mini (1) + build (3) count.
    expect(waitingElsewhereCount(waitingOf, hosts, ['pc'])).toBe(6)
  })

  it('counts waiting work outside an active workspace, ignoring members inside it', () => {
    // Workspace contains self + mini; only online build (3) is outside.
    expect(waitingElsewhereCount(waitingOf, hosts, [null, 'mini'])).toBe(3)
    // Workspace contains self + mini + build; only offline pc is outside -> 0.
    expect(waitingElsewhereCount(waitingOf, hosts, [null, 'mini', 'build'])).toBe(0)
  })

  it('ignores an offline home host on web when counting elsewhere', () => {
    expect(waitingElsewhereCount(waitingOf, hosts, ['mini', 'build'], true)).toBe(0)
    expect(waitingElsewhereCount(waitingOf, hosts, ['mini', 'build'], false)).toBe(2)
  })

  it('returns 0 when there is only one computer', () => {
    expect(waitingElsewhereCount(waitingOf, [], [null])).toBe(0)
  })
})

describe('resolveHostScopeBar', () => {
  const base = {
    isMultiHost: true,
    isAllSelected: false,
    isOnlineSelected: false,
    selectedWorkspace: null,
    workspaceMemberCount: 0,
    selectedRemote: null,
    selfName: 'MacBook Pro',
    localPlatform: 'darwin' as const,
    onlineLabel: 'Online hosts (3)',
  }

  it('hides the scope bar with only one computer or when viewing all computers', () => {
    expect(resolveHostScopeBar({ ...base, isMultiHost: false })).toBeNull()
    expect(resolveHostScopeBar({ ...base, isAllSelected: true })).toBeNull()
  })

  it('shows this computer when narrowed to the local host', () => {
    expect(resolveHostScopeBar(base)).toEqual({
      kind: 'host',
      hostId: null,
      name: 'MacBook Pro',
      platform: 'darwin',
      away: false,
    })
  })

  it('shows the remote computer when narrowed to one remote host', () => {
    expect(
      resolveHostScopeBar({
        ...base,
        selectedRemote: { id: 'pc', name: 'Studio PC', platform: 'win32', away: true },
      }),
    ).toEqual({
      kind: 'host',
      hostId: 'pc',
      name: 'Studio PC',
      platform: 'win32',
      away: true,
    })
  })

  it('shows the workspace name and member count when narrowed to a workspace', () => {
    expect(
      resolveHostScopeBar({
        ...base,
        selectedWorkspace: { id: 'daily', name: 'Daily' },
        workspaceMemberCount: 2,
      }),
    ).toEqual({
      kind: 'workspace',
      id: 'daily',
      name: 'Daily',
      memberCount: 2,
    })
  })

  it('shows the online filter bar when narrowed to online hosts', () => {
    expect(resolveHostScopeBar({ ...base, isOnlineSelected: true })).toEqual({
      kind: 'online',
      name: 'Online hosts (3)',
    })
  })
})

describe('resolveRemoteAccessSummary', () => {
  it('handles loading, off, starting, failed, and idle on states', () => {
    expect(resolveRemoteAccessSummary(null)).toEqual({ kind: 'unknown' })
    expect(resolveRemoteAccessSummary({ state: 'off', devices: [], online: [] })).toEqual({
      kind: 'off',
    })
    expect(resolveRemoteAccessSummary({ state: 'starting', devices: [], online: [] })).toEqual({
      kind: 'starting',
    })
    expect(resolveRemoteAccessSummary({ state: 'failed', devices: [], online: [] })).toEqual({
      kind: 'failed',
    })
    expect(resolveRemoteAccessSummary({ state: 'on', devices: [], online: [] })).toEqual({
      kind: 'on',
    })
  })

  it('names a single online device or counts multiple online devices', () => {
    const devices = [
      {
        id: 'd1',
        name: 'iPhone',
        kind: 'ios',
        model: 'iPhone',
        platform: 'ios',
        addedAt: 1,
        lastConnectedAt: 1,
      },
      {
        id: 'd2',
        name: 'iPad',
        kind: 'ios',
        model: 'iPad',
        platform: 'ios',
        addedAt: 1,
        lastConnectedAt: 1,
      },
    ] as never
    expect(resolveRemoteAccessSummary({ state: 'on', devices, online: ['d1'] })).toEqual({
      kind: 'device-online',
      name: 'iPhone',
    })
    expect(resolveRemoteAccessSummary({ state: 'on', devices, online: ['d1', 'd2'] })).toEqual({
      kind: 'count-online',
      count: 2,
    })
    expect(resolveRemoteAccessSummary({ state: 'on', devices: [], online: ['missing'] })).toEqual({
      kind: 'count-online',
      count: 1,
    })
  })
})
