import { describe, expect, it } from 'vitest'
import { mergePinnedSessionOrder, reorderPinnedProjectOrder } from './session-pin'
import {
  effectivePinPlace,
  isInPinnedSection,
  isNoOpPinChoice,
  isUnderHostPins,
  mergePinnedOrder,
  partitionSidebarPins,
  pinPlaceToWireScope,
  planMultiPinMenu,
  planPinMenu,
  seedPinnedBotIds,
  seedPinnedFolderKeys,
  seedPinnedOrder,
  seedPinnedRowIds,
  sortPinnedEntries,
  sortPinnedProjectsByMode,
} from './sidebar-pin-model'

describe('effectivePinPlace & wire scope conversion', () => {
  it('folds on-computer pins into Pinned when there is no host layer', () => {
    expect(effectivePinPlace(null, true)).toBeNull()
    expect(effectivePinPlace('project', true)).toBe('project')
    expect(effectivePinPlace('global', true)).toBe('host')
    expect(effectivePinPlace('sidebar', true)).toBe('sidebar')

    expect(effectivePinPlace('project', false)).toBe('project')
    expect(effectivePinPlace('global', false)).toBe('sidebar')
    expect(effectivePinPlace('sidebar', false)).toBe('sidebar')

    expect(isInPinnedSection('global', true)).toBe(false)
    expect(isUnderHostPins('global', true)).toBe(true)
    expect(isInPinnedSection('global', false)).toBe(true)
    expect(isUnderHostPins('global', false)).toBe(false)
  })

  it('treats choosing the already-effective place as a no-op so global pins stay on-computer', () => {
    expect(isNoOpPinChoice('global', 'sidebar', false)).toBe(true)
    expect(isNoOpPinChoice('global', 'sidebar', true)).toBe(false)
    expect(isNoOpPinChoice('global', 'host', true)).toBe(true)
    expect(isNoOpPinChoice('sidebar', 'sidebar', false)).toBe(true)
    expect(isNoOpPinChoice(null, 'sidebar', false)).toBe(false)
  })

  it('never emits new wire scopes for unsupported older hosts', () => {
    expect(pinPlaceToWireScope('sidebar', 'project', false)).toBeUndefined()
    expect(pinPlaceToWireScope('host', 'project', false)).toBeUndefined()
    expect(pinPlaceToWireScope('sidebar', 'task', false)).toBeUndefined()
    expect(pinPlaceToWireScope('host', 'task', false)).toBeUndefined()
    expect(pinPlaceToWireScope('host', 'session', false)).toBe('global')
    expect(pinPlaceToWireScope('project', 'session', false)).toBe('project')
    expect(pinPlaceToWireScope('sidebar', 'project', true)).toBe('sidebar')
    expect(pinPlaceToWireScope('sidebar', 'session', true)).toBe('sidebar')
    expect(pinPlaceToWireScope('sidebar', 'task', true)).toBe('sidebar')
  })
})

describe('planPinMenu & planMultiPinMenu', () => {
  it('orders session places project -> host -> sidebar with tick hiding shortcut', () => {
    const unpinned = planPinMenu({
      kind: 'session',
      scope: null,
      hasHostLayer: true,
      hostSupportsSidebarPins: true,
    })
    expect(unpinned.mode).toBe('submenu')
    expect(unpinned.canUnpin).toBe(false)
    expect(unpinned.options.map((o) => [o.place, o.checked, o.shortcut])).toEqual([
      ['project', false, 'P'],
      ['host', false, undefined],
      ['sidebar', false, 'Shift+P'],
    ])

    const inSidebar = planPinMenu({
      kind: 'session',
      scope: 'sidebar',
      hasHostLayer: true,
      hostSupportsSidebarPins: true,
    })
    expect(inSidebar.canUnpin).toBe(true)
    expect(inSidebar.unpinShortcut).toBe('P')
    expect(inSidebar.options.map((o) => [o.place, o.checked, o.shortcut])).toEqual([
      ['project', false, undefined],
      ['host', false, undefined],
      ['sidebar', true, undefined],
    ])
  })

  it('shows single plain row for projects/Bots without host layer and for groups always', () => {
    const flatProject = planPinMenu({
      kind: 'project',
      scope: 'global',
      hasHostLayer: false,
      hostSupportsSidebarPins: true,
    })
    expect(flatProject.mode).toBe('single')
    expect(flatProject.single).toEqual({ pinned: true, place: 'sidebar', disabled: false })

    const hostBot = planPinMenu({
      kind: 'bot',
      scope: null,
      hasHostLayer: true,
      hostSupportsSidebarPins: true,
    })
    expect(hostBot.mode).toBe('submenu')
    expect(hostBot.options.map((o) => o.place)).toEqual(['host', 'sidebar'])

    const projectGroup = planPinMenu({
      kind: 'project-group',
      scope: null,
      hasHostLayer: true,
      hostSupportsSidebarPins: true,
    })
    expect(projectGroup.mode).toBe('single')
    expect(projectGroup.single).toEqual({ pinned: false, place: 'sidebar', disabled: false })
  })

  it('disables global pin with update_host reason on unsupported older hosts', () => {
    const oldSession = planPinMenu({
      kind: 'session',
      scope: null,
      hasHostLayer: true,
      hostSupportsSidebarPins: false,
    })
    expect(oldSession.options.find((o) => o.place === 'project')?.disabled).toBe(false)
    expect(oldSession.options.find((o) => o.place === 'host')?.disabled).toBe(false)
    expect(oldSession.options.find((o) => o.place === 'sidebar')).toMatchObject({
      disabled: true,
      reason: 'update_host',
    })
    expect(oldSession.options.find((o) => o.place === 'sidebar')?.shortcut).toBeUndefined()

    const oldBot = planPinMenu({
      kind: 'bot',
      scope: null,
      hasHostLayer: true,
      hostSupportsSidebarPins: false,
    })
    expect(oldBot.options.every((o) => o.disabled && o.reason === 'update_host')).toBe(true)

    // In Flat/single-host, an older host project or task still keeps its plain Pin toggle (without scope).
    const oldFlatProject = planPinMenu({
      kind: 'project',
      scope: null,
      hasHostLayer: false,
      hostSupportsSidebarPins: false,
    })
    expect(oldFlatProject.mode).toBe('single')
    expect(oldFlatProject.single?.disabled).toBe(false)

    // A session there keeps the place its computer knows, ticked when it is pinned on it.
    const oldFlatSession = planPinMenu({
      kind: 'session',
      scope: 'global',
      hasHostLayer: false,
      hostSupportsSidebarPins: false,
    })
    expect(oldFlatSession.options.map((o) => [o.place, o.checked, o.disabled])).toEqual([
      ['project', false, false],
      ['host', true, false],
      ['sidebar', false, true],
    ])
    expect(isNoOpPinChoice('global', 'host', false)).toBe(true)
    expect(isNoOpPinChoice('sidebar', 'host', false)).toBe(false)

    const oldFlatTask = planPinMenu({
      kind: 'task',
      scope: null,
      hasHostLayer: false,
      hostSupportsSidebarPins: false,
    })
    expect(oldFlatTask.mode).toBe('single')
    expect(oldFlatTask.single?.disabled).toBe(false)
  })

  it('intersects places for multi-select sessions', () => {
    const mixed = planMultiPinMenu([
      {
        kind: 'session',
        scope: 'sidebar',
        hasHostLayer: true,
        hostSupportsSidebarPins: true,
        canProjectPin: true,
      },
      {
        kind: 'session',
        scope: 'sidebar',
        hasHostLayer: true,
        hostSupportsSidebarPins: false,
        canProjectPin: false,
      },
    ])
    expect(mixed.mode).toBe('submenu')
    expect(mixed.options.map((o) => o.place)).toEqual(['host', 'sidebar'])
    expect(mixed.options.find((o) => o.place === 'sidebar')).toMatchObject({
      checked: true,
      disabled: true,
      reason: 'update_host',
    })
    expect(mixed.canUnpin).toBe(true)
  })
})

describe('order merging & sorting', () => {
  it('merges a reordered subset into the full cross-host order without dropping hidden hosts', () => {
    const merged = mergePinnedOrder(
      ['a', 'hidden-1', 'b', 'c', 'hidden-2'],
      ['a', 'b', 'c'],
      2,
      0,
      ['a', 'hidden-1', 'b', 'c', 'hidden-2'],
    )
    expect(merged).toEqual(['c', 'hidden-1', 'a', 'b', 'hidden-2'])
  })

  it('orders global pins before computer-pinned items folded into Pinned, respecting custom order', () => {
    const sorted = sortPinnedEntries(
      [
        { key: 'host-pin', pinnedAt: 10, foldedFromHost: true },
        { key: 'global-pin', pinnedAt: 20, foldedFromHost: false },
        { key: 'custom-first', pinnedAt: 30, foldedFromHost: true },
      ],
      ['custom-first'],
    )
    expect(sorted.map((x) => x.key)).toEqual(['custom-first', 'global-pin', 'host-pin'])
  })

  it('sorts pinned projects by custom, activity, and name modes', () => {
    const items = [
      { key: '/b', name: 'Beta', pinnedAt: 20, lastActivityAt: 100, activityRank: 0 },
      { key: '/a', name: 'Alpha', pinnedAt: 10, lastActivityAt: 50, activityRank: 2 },
      { key: '/c', name: 'Gamma', pinnedAt: 30, lastActivityAt: 300, activityRank: 0 },
    ]
    expect(sortPinnedProjectsByMode(items, 'custom').map((x) => x.key)).toEqual(['/a', '/b', '/c'])
    expect(sortPinnedProjectsByMode(items, 'activity').map((x) => x.key)).toEqual([
      '/a',
      '/c',
      '/b',
    ])
    expect(sortPinnedProjectsByMode(items, 'name', null, 'en').map((x) => x.key)).toEqual([
      '/a',
      '/b',
      '/c',
    ])
  })

  it('seeds undragged pinned sessions, projects, and Bots with sidebar pins before on-computer pins', () => {
    expect(
      seedPinnedOrder([
        { key: 'host-old', pinnedAt: 10, sidebarPinned: false },
        { key: 'side-2', pinnedAt: 30, sidebarPinned: true },
        { key: 'host-older', pinnedAt: 5, sidebarPinned: false },
        { key: 'side-1', pinnedAt: 20, sidebarPinned: true },
      ]),
    ).toEqual(['side-1', 'side-2', 'host-older', 'host-old'])

    // Dragging two globally pinned sessions in By computer must NOT promote hidden older
    // on-computer pins ahead of them when viewed later in Flat.
    const rowSeed = seedPinnedRowIds(
      [
        { id: 'host-s1', pinnedAt: 10, pinScope: 'global' },
        { id: 'side-s1', pinnedAt: 20, pinScope: 'sidebar' },
        { id: 'side-s2', pinnedAt: 30, pinScope: 'sidebar' },
      ],
      [{ id: 'host-t1', pinnedAt: 5 }],
    )
    expect(rowSeed).toEqual(['side-s1', 'side-s2', 'host-t1', 'host-s1'])
    expect(
      mergePinnedSessionOrder({
        sortMode: 'pin',
        customOrder: undefined,
        globalOrder: rowSeed,
        reordered: ['side-s2', 'side-s1'],
      }),
    ).toEqual(['side-s2', 'side-s1', 'host-t1', 'host-s1'])
    // Dragging two on-computer sessions under a host also keeps globally pinned sessions above them.
    expect(
      mergePinnedSessionOrder({
        sortMode: 'pin',
        customOrder: undefined,
        globalOrder: rowSeed,
        reordered: ['host-s1', 'host-t1'],
      }),
    ).toEqual(['side-s1', 'side-s2', 'host-s1', 'host-t1'])

    // Same invariant for pinned folders (projects & No project):
    const folderSeed = seedPinnedFolderKeys([
      { key: '/host-old', pinnedAt: 10 },
      { key: '/side-b', pinnedAt: 30, pinScope: 'sidebar' },
      { key: '/side-a', pinnedAt: 20, pinScope: 'sidebar' },
    ])
    expect(folderSeed).toEqual(['/side-a', '/side-b', '/host-old'])
    expect(reorderPinnedProjectOrder(undefined, ['/side-a', '/side-b'], 1, 0, folderSeed)).toEqual([
      '/side-b',
      '/side-a',
      '/host-old',
    ])

    // Same invariant for pinned Bots across local and remote hosts:
    const botSeed = seedPinnedBotIds({
      '': {
        pins: {
          'bot-host-old': { pinnedAt: 10 },
          'bot-side-a': { pinnedAt: 20, pinScope: 'sidebar' },
        },
      },
      h2: {
        pins: {
          'bot-host-h2': { pinnedAt: 5 },
          'bot-side-b': { pinnedAt: 30, pinScope: 'sidebar' },
        },
      },
    })
    expect(botSeed).toEqual([
      'bot-side-a',
      'kettu-host:h2:bot-side-b',
      'kettu-host:h2:bot-host-h2',
      'bot-host-old',
    ])
    expect(
      mergePinnedOrder(undefined, ['bot-side-a', 'kettu-host:h2:bot-side-b'], 1, 0, botSeed),
    ).toEqual([
      'kettu-host:h2:bot-side-b',
      'bot-side-a',
      'kettu-host:h2:bot-host-h2',
      'bot-host-old',
    ])
  })
})

describe('partitionSidebarPins', () => {
  it('places each item in exactly one section, removes individually pinned members from groups, and excludes pinned items from section counts', () => {
    const base = {
      hosts: [null, 'h2'] as readonly (string | null)[],
      botGroups: [
        { id: 'bg-pinned', hostId: null, pinnedAt: 10 },
        { id: 'bg-normal', hostId: null },
      ],
      bots: [
        { id: 'b-in-pinned-grp', hostId: null, groupId: 'bg-pinned' },
        {
          id: 'b-escaped-global',
          hostId: null,
          groupId: 'bg-normal',
          pinnedAt: 20,
          pinScope: 'sidebar' as const,
        },
        { id: 'b-escaped-host', hostId: null, groupId: 'bg-normal', pinnedAt: 15 },
        { id: 'b-normal', hostId: null, groupId: 'bg-normal' },
        { id: 'b-h2-global', hostId: 'h2', pinnedAt: 30, pinScope: 'sidebar' as const },
      ],
      projectGroups: [
        { id: 'pg-pinned', hostId: null, pinnedAt: 10 },
        { id: 'pg-normal', hostId: null },
      ],
      projects: [
        { path: '/p-in-pinned-grp', hostId: null, groupId: 'pg-pinned' },
        { path: '/p-global', hostId: null, pinnedAt: 20, pinScope: 'sidebar' as const },
        { path: '/p-host', hostId: null, pinnedAt: 15 },
        { path: '/p-normal', hostId: null, groupId: 'pg-normal' },
        { path: '/scratch', hostId: null, scratch: true },
      ],
      rows: [
        { id: 's-global', hostId: null, pinnedAt: 50, pinScope: 'sidebar' as const },
        { id: 's-host', hostId: null, pinnedAt: 40, pinScope: 'global' as const },
        { id: 's-project', hostId: null, pinnedAt: 30, pinScope: 'project' as const },
        { id: 's-h2-global', hostId: 'h2', pinnedAt: 60, pinScope: 'sidebar' as const },
      ],
    }

    // By computer (two hosts shown):
    const byHost = partitionSidebarPins({ ...base, hasHostLayer: true })
    expect(byHost.pinned.botGroups.map((g) => g.id)).toEqual(['bg-pinned'])
    expect(byHost.pinned.bots.map((b) => b.id)).toEqual(['b-escaped-global', 'b-h2-global'])
    expect(byHost.pinned.projectGroups.map((g) => g.id)).toEqual(['pg-pinned'])
    expect(byHost.pinned.projects.map((p) => p.path)).toEqual(['/p-global'])
    expect(byHost.pinned.rows.map((r) => r.id)).toEqual(['s-global', 's-h2-global'])
    expect(byHost.pinned.count).toBe(7)
    // Remaining Bots = b-escaped-host + b-normal (excludes b-in-pinned-grp, b-escaped-global, b-h2-global).
    expect(byHost.remainingBotsCount).toBe(2)
    // Remaining Projects (non-scratch) = /p-host + /p-normal (excludes /p-in-pinned-grp and /p-global).
    expect(byHost.remainingProjectsCount).toBe(2)
    // Local host has computer-pinned Bot, project, and session under its heading:
    expect(byHost.byHost['']?.hostPinnedBots.map((b) => b.id)).toEqual(['b-escaped-host'])
    expect(byHost.byHost['']?.remainingBots.map((b) => b.id)).toEqual(['b-normal'])
    expect(byHost.byHost['']?.hostPinnedProjects.map((p) => p.path)).toEqual(['/p-host'])
    expect(byHost.byHost['']?.hostPinnedRows.map((r) => r.id)).toEqual(['s-host'])
    expect(byHost.byHost['']?.allInPinned).toBe(false)
    // h2 has everything in Pinned above -> allInPinned is true!
    expect(byHost.byHost['h2']?.allInPinned).toBe(true)

    // Flat (no host layer): on-computer pins fold into Pinned too!
    const flat = partitionSidebarPins({ ...base, hasHostLayer: false })
    expect(flat.pinned.bots.map((b) => b.id)).toEqual([
      'b-escaped-global',
      'b-escaped-host',
      'b-h2-global',
    ])
    expect(flat.pinned.projects.map((p) => p.path)).toEqual(['/p-global', '/p-host'])
    expect(flat.pinned.rows.map((r) => r.id)).toEqual(['s-global', 's-host', 's-h2-global'])
    expect(flat.remainingBotsCount).toBe(1) // only b-normal
    expect(flat.remainingProjectsCount).toBe(1) // only /p-normal
  })
})
