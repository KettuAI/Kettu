import { describe, expect, it } from 'vitest'
import {
  addHostWorkspace,
  createHostWorkspaceId,
  createHostWorkspacesUpdater,
  findHostWorkspace,
  isHostWorkspaceId,
  isWorkspaceFilter,
  MAX_HOST_WORKSPACE_NAME_CHARS,
  MAX_HOST_WORKSPACES,
  normalizeHostWorkspaceName,
  ONLINE_HOSTS_FILTER,
  parseWorkspaceFilter,
  reconcileActiveWorkspaceFilter,
  removeHostWorkspace,
  renameHostWorkspace,
  resolveChosenHostFilter,
  resolveShownHostIds,
  resolveWorkspaceMemberHostIds,
  resolveWorkspaceMemberNames,
  resolveWorkspaceMemberSummary,
  resolveWorkspaceNewSessionScope,
  sanitizeHostWorkspaces,
  THIS_COMPUTER_HOST_ID,
  toggleHostWorkspaceMember,
  validateHostWorkspaces,
  workspaceFilterOf,
  type HostWorkspace,
} from './host-workspaces'

const COMPANY: HostWorkspace = {
  id: 'company',
  name: 'Company',
  hostIds: [THIS_COMPUTER_HOST_ID, 'corp-srv', 'corp-gpu'],
}

const HOME: HostWorkspace = {
  id: 'home',
  name: 'Home',
  hostIds: [THIS_COMPUTER_HOST_ID, 'home-nas'],
}

const REMOTE_ONLY: HostWorkspace = {
  id: 'lab',
  name: 'Lab',
  hostIds: ['lab-offline', 'lab-online', 'lab-extra'],
}

describe('workspace filter encoding and parsing', () => {
  it('encodes and parses ws:<id> filters cleanly', () => {
    expect(workspaceFilterOf('company')).toBe('ws:company')
    expect(parseWorkspaceFilter('ws:company')).toBe('company')
    expect(isWorkspaceFilter('ws:company')).toBe(true)

    expect(parseWorkspaceFilter('ws:')).toBeNull()
    expect(isWorkspaceFilter('ws:')).toBe(false)
    expect(parseWorkspaceFilter(null)).toBeNull()
    expect(parseWorkspaceFilter(undefined)).toBeNull()
    expect(parseWorkspaceFilter(THIS_COMPUTER_HOST_ID)).toBeNull()
    expect(parseWorkspaceFilter(ONLINE_HOSTS_FILTER)).toBeNull()
    expect(parseWorkspaceFilter('host-1')).toBeNull()
  })

  it('generates valid workspace ids', () => {
    const id = createHostWorkspaceId()
    expect(isHostWorkspaceId(id)).toBe(true)
  })
})

describe('validation and sanitization', () => {
  it('normalizes whitespace and clamps long names on code-point boundaries', () => {
    expect(normalizeHostWorkspaceName('  Company\n\tOffice  ')).toBe('Company Office')
    expect(normalizeHostWorkspaceName('   ')).toBe('')
    const longName = 'A'.repeat(MAX_HOST_WORKSPACE_NAME_CHARS + 10)
    expect(normalizeHostWorkspaceName(longName)).toHaveLength(MAX_HOST_WORKSPACE_NAME_CHARS)
  })

  it('validates clean workspace patches and rejects malformed ones', () => {
    expect(validateHostWorkspaces([])).toBeNull()
    expect(validateHostWorkspaces([COMPANY, HOME])).toBeNull()

    expect(validateHostWorkspaces('not-array')).toMatch(/must be an array/)
    expect(validateHostWorkspaces([{ id: 'bad id!', name: 'X', hostIds: [] }])).toMatch(
      /valid workspace id/,
    )
    expect(validateHostWorkspaces([COMPANY, COMPANY])).toMatch(/must not repeat workspace id/)
    expect(validateHostWorkspaces([{ id: 'a', name: '  padded  ', hostIds: [] }])).toMatch(/name/)
    expect(validateHostWorkspaces([{ id: 'a', name: '', hostIds: [] }])).toMatch(/name/)
    expect(validateHostWorkspaces([{ id: 'a', name: 'Ok', hostIds: ['h1', 'h1'] }])).toMatch(
      /must not repeat/,
    )
    expect(validateHostWorkspaces([{ id: 'a', name: 'Ok', hostIds: ['h1'], extra: 1 }])).toMatch(
      /must be an object/,
    )
  })

  it('enforces max workspace count', () => {
    const tooMany = Array.from({ length: MAX_HOST_WORKSPACES + 1 }, (_, i) => ({
      id: `ws-${i}`,
      name: `WS ${i}`,
      hostIds: [THIS_COMPUTER_HOST_ID],
    }))
    expect(validateHostWorkspaces(tooMany)).toMatch(/at most/)
  })

  it('leniently sanitizes stored workspaces while dropping invalid entries and duplicates', () => {
    const sanitized = sanitizeHostWorkspaces([
      null,
      { id: 'bad id!', name: 'Bad', hostIds: [] },
      {
        id: 'company',
        name: '  Company \n Team ',
        hostIds: ['this-computer', 'corp-srv', 'corp-srv', ''],
      },
      { id: 'company', name: 'Duplicate id', hostIds: ['home-nas'] },
      { id: 'empty-name', name: '   ', hostIds: ['h1'] },
      { id: 'home', name: 'Home', hostIds: 'not-array' },
    ])
    expect(sanitized).toEqual([
      { id: 'company', name: 'Company Team', hostIds: ['this-computer', 'corp-srv'] },
      { id: 'home', name: 'Home', hostIds: [] },
    ])
  })
})

describe('resolveShownHostIds and host-removal resilience', () => {
  const orderedAll: (string | null)[] = [
    'corp-gpu',
    null,
    'corp-srv',
    'home-nas',
    'lab-offline',
    'lab-online',
  ]
  const onlineRemoteIds = new Set(['corp-srv', 'home-nas', 'lab-online'])

  it('preserves all, online, and single-host filters', () => {
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds,
        filter: null,
        workspaces: [COMPANY, HOME],
      }),
    ).toEqual(orderedAll)
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds,
        filter: ONLINE_HOSTS_FILTER,
        workspaces: [COMPANY, HOME],
      }),
    ).toEqual([null, 'corp-srv', 'home-nas', 'lab-online'])
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds,
        filter: THIS_COMPUTER_HOST_ID,
        workspaces: [COMPANY, HOME],
      }),
    ).toEqual([null])
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds,
        filter: 'home-nas',
        workspaces: [COMPANY, HOME],
      }),
    ).toEqual(['home-nas'])
  })

  it('resolves workspace filters in hostOrder and keeps offline members included', () => {
    // corp-gpu is offline, yet remains part of Company in orderedAll order.
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds,
        filter: workspaceFilterOf('company'),
        workspaces: [COMPANY, HOME],
      }),
    ).toEqual(['corp-gpu', null, 'corp-srv'])

    // Even when every member in a workspace is offline, it stays isolated and does not mix in other workspaces.
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds: new Set(['home-nas']),
        filter: workspaceFilterOf('lab'),
        workspaces: [HOME, REMOTE_ONLY],
      }),
    ).toEqual(['lab-offline', 'lab-online'])
  })

  it('ignores unpaired remote hosts while preserving remaining members', () => {
    const partialOrder: (string | null)[] = [null, 'corp-srv', 'home-nas']
    expect(
      resolveShownHostIds({
        orderedAll: partialOrder,
        onlineRemoteIds,
        filter: workspaceFilterOf('company'),
        workspaces: [COMPANY, HOME],
      }),
    ).toEqual([null, 'corp-srv'])
  })

  it('falls back to all hosts when a workspace is deleted or all of its members were unpaired', () => {
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds,
        filter: workspaceFilterOf('deleted-ws'),
        workspaces: [COMPANY, HOME],
      }),
    ).toEqual(orderedAll)

    const orphaned: HostWorkspace = {
      id: 'orphaned',
      name: 'Old',
      hostIds: ['removed-1', 'removed-2'],
    }
    expect(
      resolveShownHostIds({
        orderedAll,
        onlineRemoteIds,
        filter: workspaceFilterOf('orphaned'),
        workspaces: [orphaned],
      }),
    ).toEqual(orderedAll)
  })
})

describe('resolveChosenHostFilter and workspace member helpers', () => {
  it('resolves valid workspaces and falls back to null when missing or empty', () => {
    const orphaned: HostWorkspace = { id: 'orphaned', name: 'Old', hostIds: ['gone-1'] }
    expect(resolveChosenHostFilter('ws:company', ['corp-srv'], [COMPANY, orphaned])).toBe(
      'ws:company',
    )
    expect(resolveChosenHostFilter('ws:orphaned', ['corp-srv'], [COMPANY, orphaned])).toBeNull()
    expect(resolveChosenHostFilter('ws:missing', ['corp-srv'], [COMPANY])).toBeNull()
    expect(resolveChosenHostFilter('online-hosts', ['corp-srv'], [COMPANY])).toBe('online-hosts')
  })

  it('resolves member ids and display names in paired host order', () => {
    expect(resolveWorkspaceMemberHostIds(COMPANY, ['corp-srv', 'home-nas'])).toEqual([
      null,
      'corp-srv',
    ])
    expect(
      resolveWorkspaceMemberNames(COMPANY, 'MacBook', [
        { id: 'corp-gpu', name: 'GPU Box' },
        { id: 'corp-srv', name: 'Corp Server' },
        { id: 'home-nas', name: 'Home NAS' },
      ]),
    ).toEqual(['MacBook', 'GPU Box', 'Corp Server'])
  })

  it('allows the same host in multiple workspaces', () => {
    expect(findHostWorkspace([COMPANY, HOME], 'ws:company')?.hostIds).toContain(
      THIS_COMPUTER_HOST_ID,
    )
    expect(findHostWorkspace([COMPANY, HOME], 'ws:home')?.hostIds).toContain(THIS_COMPUTER_HOST_ID)
  })
})

describe('resolveWorkspaceNewSessionScope', () => {
  const remotes = [
    { id: 'lab-offline', online: false, connecting: false },
    { id: 'lab-connecting', online: false, connecting: true },
    { id: 'lab-online', online: true, connecting: false },
    { id: 'corp-srv', online: true, connecting: false },
    { id: 'home-nas', online: true, connecting: false },
  ]

  it('defaults to this computer first when this computer is a workspace member', () => {
    const scope = resolveWorkspaceNewSessionScope(COMPANY, remotes)
    expect(scope?.includesThisComputer).toBe(true)
    expect(scope?.memberHostIds).toEqual([null, 'corp-srv'])
    expect(scope?.defaultHostId).toBeNull()
  })

  it('defaults to the first online remote member when this computer is not a member', () => {
    const scope = resolveWorkspaceNewSessionScope(REMOTE_ONLY, remotes)
    expect(scope?.includesThisComputer).toBe(false)
    expect(scope?.memberHostIds).toEqual(['lab-offline', 'lab-online'])
    expect(scope?.defaultHostId).toBe('lab-online')
  })

  it('prefers connecting over offline when no remote member is online', () => {
    const ws: HostWorkspace = {
      id: 'w',
      name: 'W',
      hostIds: ['lab-offline', 'lab-connecting'],
    }
    const scope = resolveWorkspaceNewSessionScope(ws, remotes)
    expect(scope?.defaultHostId).toBe('lab-connecting')
  })

  it('stays on the first offline member when all members are offline (never leaks outside workspace)', () => {
    const ws: HostWorkspace = {
      id: 'offline-only',
      name: 'Offline Corp',
      hostIds: ['corp-a', 'corp-b'],
    }
    const scope = resolveWorkspaceNewSessionScope(ws, [
      { id: 'corp-a', online: false },
      { id: 'corp-b', online: false },
      { id: 'home-online', online: true },
    ])
    expect(scope?.includesThisComputer).toBe(false)
    expect(scope?.memberHostIds).toEqual(['corp-a', 'corp-b'])
    expect(scope?.defaultHostId).toBe('corp-a')
  })

  it('returns null when no paired members remain in the workspace', () => {
    const ws: HostWorkspace = { id: 'gone', name: 'Gone', hostIds: ['removed'] }
    expect(resolveWorkspaceNewSessionScope(ws, remotes)).toBeNull()
  })
})

describe('workspace CRUD and active filter reconciliation', () => {
  it('supports adding, renaming, toggling members, and deleting workspaces', () => {
    const added = addHostWorkspace([], {
      id: 'company',
      name: '  Company ',
      hostIds: [THIS_COMPUTER_HOST_ID, 'corp-srv', 'corp-srv'],
    })
    expect(added?.added).toEqual({
      id: 'company',
      name: 'Company',
      hostIds: [THIS_COMPUTER_HOST_ID, 'corp-srv'],
    })

    const renamed = renameHostWorkspace(added!.workspaces, 'company', '  Work Office ')
    expect(renamed?.[0]?.name).toBe('Work Office')
    expect(renameHostWorkspace(added!.workspaces, 'company', '   ')).toBeNull()

    const withGpu = toggleHostWorkspaceMember(renamed!, 'company', 'corp-gpu', true)
    expect(withGpu[0]?.hostIds).toEqual([THIS_COMPUTER_HOST_ID, 'corp-srv', 'corp-gpu'])

    const withoutSelf = toggleHostWorkspaceMember(withGpu, 'company', THIS_COMPUTER_HOST_ID, false)
    expect(withoutSelf[0]?.hostIds).toEqual(['corp-srv', 'corp-gpu'])

    const deleted = removeHostWorkspace(withoutSelf, 'company')
    expect(deleted).toEqual([])
  })

  it('keeps every change when changes overlap or one fails', async () => {
    let stored: HostWorkspace[] = [COMPANY, HOME]
    let failNext = false
    const update = createHostWorkspacesUpdater(
      () => stored,
      async (next) => {
        const fail = failNext
        failNext = false
        await Promise.resolve()
        if (fail) throw new Error('disk full')
        stored = next
      },
    )

    await Promise.all([
      update((latest) => toggleHostWorkspaceMember(latest, COMPANY.id, 'new-1', true)),
      update((latest) => toggleHostWorkspaceMember(latest, COMPANY.id, 'new-2', true)),
      update((latest) => renameHostWorkspace(latest, COMPANY.id, 'Office')),
      update((latest) => removeHostWorkspace(latest, HOME.id)),
      update(() => null),
    ])
    const expected = [
      { ...COMPANY, name: 'Office', hostIds: [...COMPANY.hostIds, 'new-1', 'new-2'] },
    ]
    expect(stored).toEqual(expected)

    failNext = true
    const failed = update(() => [])
    const after = update((latest) => renameHostWorkspace(latest, COMPANY.id, 'Work'))
    await expect(failed).rejects.toThrow('disk full')
    await after
    expect(stored).toEqual([{ ...expected[0], name: 'Work' }])
  })

  it('keeps persisted workspace selection across startup until settings load, then falls back if deleted', () => {
    // Before settings.json loads, keep ws:company intact so restart restores the user's choice.
    expect(reconcileActiveWorkspaceFilter('ws:company', [], false)).toBe('ws:company')
    // After settings load: keep when present, fall back to null (All hosts) when deleted.
    expect(reconcileActiveWorkspaceFilter('ws:company', [COMPANY], true)).toBe('ws:company')
    expect(reconcileActiveWorkspaceFilter('ws:company', [HOME], true)).toBeNull()
    // Non-workspace filters are never altered.
    expect(reconcileActiveWorkspaceFilter('online-hosts', [], true)).toBe('online-hosts')
    expect(reconcileActiveWorkspaceFilter('corp-srv', [], true)).toBe('corp-srv')
  })

  it('summarizes workspace members inline only when short and collapses larger lists to a count', () => {
    expect(resolveWorkspaceMemberSummary([], ', ')).toEqual({ kind: 'empty' })
    expect(resolveWorkspaceMemberSummary(['Studio Mac'], ', ')).toEqual({
      kind: 'names',
      text: 'Studio Mac',
    })
    expect(resolveWorkspaceMemberSummary(['Mac', 'Lab'], ', ')).toEqual({
      kind: 'names',
      text: 'Mac, Lab',
    })
    expect(resolveWorkspaceMemberSummary(['本机', '工位'], '、')).toEqual({
      kind: 'names',
      text: '本机、工位',
    })
    // Two long host names exceed the inline budget and collapse to a count.
    expect(resolveWorkspaceMemberSummary(['Studio Mac', 'Work MacBook Pro'], ', ')).toEqual({
      kind: 'count',
      count: 2,
    })
    // Three or more members always collapse to a count regardless of individual name length.
    expect(resolveWorkspaceMemberSummary(['A', 'B', 'C'], ', ')).toEqual({
      kind: 'count',
      count: 3,
    })
    expect(
      resolveWorkspaceMemberSummary(
        ['Studio Mac', 'Build Server Linux', 'Lab Workstation', 'Office Windows PC'],
        ', ',
      ),
    ).toEqual({
      kind: 'count',
      count: 4,
    })
  })
})
